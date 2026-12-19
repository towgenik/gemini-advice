/*
 * Gemini /app attachment handling.
 *
 * Classic content script for both the ISOLATED and MAIN worlds: no imports,
 * no exports, and no chrome/browser API access. It attaches
 * `globalThis.GeminiAdviceAttachments` for sibling content scripts.
 *
 * Live proof (plan gate 63): in the MAIN page world, `new File([...])` and
 * `new DataTransfer()` succeeded, and assigning the resulting FileList to
 * `images-files-uploader input[type=file]` made Gemini show a composer chip
 * and answer from the uploaded file (`QAT42`). The ISOLATED world shares the
 * DOM but not the page's JavaScript realm, so the input's `files` setter can
 * reject a FileList built there. When that happens `attachFiles()` returns
 * `main_world_required`: the caller routes the same request to the MAIN-world
 * hook (postMessage with the document nonce) instead of surfacing a failure.
 * `attachment_unsupported` means no attached hidden file input exists (or the
 * page is not Gemini), so routing to MAIN would not help either.
 *
 * Privacy: bytes come from the caller (bridge/base64), never from disk, and
 * only a sanitized basename reaches the page. `makeFileRecord()` rejects path
 * separators and control characters, so a File name can never carry a
 * directory. Nothing here reads cookies, account identity, or local paths.
 *
 * No timers: changes are observed with MutationObserver only, and the caller
 * owns the timeout (`observeAttachmentState`).
 *
 * API (see the frozen object at the bottom of the IIFE):
 *   LIMITS / ERRORS / SELECTORS
 *   base64ToBytes(value) -> Uint8Array | null      strict standard base64
 *   bytesToBase64(bytes) -> string | null
 *   sanitizeFilename(value) -> string
 *   normalizeMime(value) -> string                 lower-case type/subtype
 *   makeFileRecord({name, mime, bytes}) -> {ok, record?, error?}
 *   validateFileRecords(records) -> {ok, records?, totalBytes?, error?}
 *   selectFileInput(doc) -> HTMLInputElement | null
 *   readAttachmentChips(doc, {includeElements}?) -> [{label, text, filename, removable, element?}]
 *   readAttachmentState(doc, {includeElements}?) -> {input, hasInput, chips, chipCount}
 *   observeAttachmentState(doc, callback, options?) -> {supported, disconnect}
 *   attachFiles(doc, fileRecords, {targetInput}?) -> {ok, input, filesAttached, chips, error?}
 *   attachFilesFromBase64(doc, [{name, mime, dataBase64}], opts?) -> same shape
 */
(function (global) {
  'use strict';

  const VERSION = 1;

  // ---------------------------------------------------------------------------
  // Limits and error codes
  // ---------------------------------------------------------------------------

  // Gemini's uploader accepts much more, but the bridge should never ferry an
  // unbounded amount of bytes into a tab. MAX_TOTAL_BYTES is the collection cap
  // (10 x 100 MiB would be 1 GiB in memory); records may share byte views, so
  // the total is counted per record, not per distinct buffer.
  const LIMITS = Object.freeze({
    MAX_FILES: 10,
    MAX_FILE_BYTES: 100 * 1024 * 1024,
    MAX_TOTAL_BYTES: 200 * 1024 * 1024,
    MAX_FILENAME_CHARS: 200,
    MAX_CHIPS: 100,
    MAX_SHADOW_DEPTH: 12,
    MAX_DOM_NODES: 50000
  });

  // Fixed strings: raw page text never becomes an error code.
  const ERRORS = Object.freeze({
    UNSUPPORTED: 'attachment_unsupported',
    MAIN_WORLD: 'main_world_required',
    INVALID_ATTACHMENT: 'invalid_attachment',
    INVALID_FILENAME: 'invalid_filename',
    INVALID_MIME: 'invalid_mime',
    UNSUPPORTED_TYPE: 'unsupported_type',
    INVALID_BASE64: 'invalid_base64',
    TOO_MANY_FILES: 'too_many_files',
    FILE_TOO_LARGE: 'file_too_large',
    TOTAL_TOO_LARGE: 'total_too_large',
    REJECTED: 'attachment_rejected'
  });

  // ---------------------------------------------------------------------------
  // Selectors
  // ---------------------------------------------------------------------------

  // Live /app inventory: three hidden file inputs; the uploader one accepted
  // the programmatic file. `input.hidden-file-input` is the React frontend's
  // equivalent. The generic fallback is tried last.
  const FILE_INPUT_SELECTORS = Object.freeze([
    'images-files-uploader input[type=file]',
    'input.hidden-file-input[type=file]',
    'input[type=file]'
  ]);

  // Composer chip after an upload (live: "File uploaded"), plus sent-turn
  // previews and the generic class names both frontends have used.
  const ATTACHMENT_CHIP_SELECTORS = Object.freeze([
    'uploaded-file-chip',
    'images-files-uploader uploaded-file-chip',
    '[data-test-id="file-preview"]',
    '[data-test-id="attachment"]',
    'user-query-file-preview',
    '.attachment-chip',
    '.file-chip',
    '.file-preview',
    'file-chip',
    '[class*="attachment-chip"]',
    '[class*="file-chip"]'
  ]);

  const REMOVE_CONTROL_SELECTOR = [
    'button[aria-label*="remove" i]',
    'button[aria-label*="delete" i]',
    'button[aria-label*="close" i]',
    'button[aria-label*="cancel" i]',
    '[role="button"][aria-label*="remove" i]',
    '[data-test-id*="remove" i]',
    '[data-test-id*="delete" i]'
  ].join(', ');

  const SELECTORS = Object.freeze({
    fileInputs: FILE_INPUT_SELECTORS,
    attachmentChips: ATTACHMENT_CHIP_SELECTORS,
    attachmentRemoveControls: REMOVE_CONTROL_SELECTOR
  });

  // ---------------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------------

  function isElement(node) {
    return !!node && typeof node === 'object' && node.nodeType === 1 && typeof node.querySelectorAll === 'function';
  }

  function resolveDoc(value) {
    if (value && typeof value.querySelectorAll === 'function') return value;
    if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') return document;
    return null;
  }

  function getAttribute(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    try {
      return el.getAttribute(name);
    } catch (_) {
      return null;
    }
  }

  function normalizeText(value, maxChars) {
    let text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (typeof maxChars === 'number' && maxChars > 0 && text.length > maxChars) text = text.slice(0, maxChars);
    return text;
  }

  function firstNonEmpty(values) {
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  }

  // An element is usable when it is connected to the document (light DOM or an
  // open shadow root). Hidden file inputs are deliberately display:none, so
  // this never tests CSS visibility for inputs.
  function isAttached(el, doc) {
    if (!isElement(el)) return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    const seen = new Set();
    let node = el;
    while (node && !seen.has(node)) {
      seen.add(node);
      if (node === doc) return true;
      if (node.host) {
        node = node.host;
        continue;
      }
      node = node.parentNode || null;
    }
    return false;
  }

  // Visibility is only used for chips. In a real browser a hidden chip has no
  // client rects; environments without layout (tests) are treated as visible.
  function isVisible(el) {
    if (!isElement(el)) return false;
    try {
      if (el.hidden) return false;
      if (getAttribute(el, 'aria-hidden') === 'true') return false;
    } catch (_) {
      // Fall through: a hostile getter must not break attachment reading.
    }
    try {
      if (typeof el.getClientRects === 'function') {
        const rects = el.getClientRects();
        if (rects && typeof rects.length === 'number') return rects.length > 0;
      }
    } catch (_) {
      // No layout information: assume visible.
    }
    return true;
  }

  function queryAllSafe(root, selector) {
    const out = [];
    if (!root || typeof root.querySelectorAll !== 'function' || typeof selector !== 'string' || !selector) return out;
    let nodes;
    try {
      nodes = root.querySelectorAll(selector);
    } catch (_) {
      return out;
    }
    for (let i = 0; i < nodes.length; i++) out.push(nodes[i]);
    return out;
  }

  function queryFirstSafe(root, selector) {
    if (!root || typeof root.querySelector !== 'function' || typeof selector !== 'string' || !selector) return null;
    try {
      return root.querySelector(selector);
    } catch (_) {
      return null;
    }
  }

  function dedupeNodes(nodes) {
    const seen = new Set();
    const unique = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node && !seen.has(node)) {
        seen.add(node);
        unique.push(node);
      }
    }
    // Keep the innermost match: a broad container selector must not shadow the
    // actual chip it contains, so drop a node when it contains another match.
    return unique.filter(function (node) {
      for (let i = 0; i < unique.length; i++) {
        const other = unique[i];
        if (other === node) continue;
        try {
          if (typeof node.contains === 'function' && node.contains(other)) return false;
        } catch (_) {
          // Ignore a hostile contains().
        }
      }
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // Deep DOM lookup (light DOM + open shadow roots)
  // ---------------------------------------------------------------------------

  // One breadth-first scan returns the document plus every open shadow root,
  // in document order. Ladders then query each root instead of rescanning the
  // tree for shadow hosts once per selector.
  function collectRootsDeep(root, options) {
    const roots = [];
    if (!root || typeof root.querySelectorAll !== 'function') return roots;
    const limits = options && typeof options === 'object' ? options : {};
    const maxNodes = typeof limits.maxNodes === 'number' ? limits.maxNodes : LIMITS.MAX_DOM_NODES;
    const maxDepth = typeof limits.maxDepth === 'number' ? limits.maxDepth : LIMITS.MAX_SHADOW_DEPTH;
    const queue = [{ scope: root, depth: 0 }];
    const visited = new Set();

    while (queue.length && roots.length < maxNodes) {
      const entry = queue.shift();
      const scope = entry.scope;
      if (!scope || visited.has(scope)) continue;
      visited.add(scope);
      roots.push(scope);
      if (entry.depth >= maxDepth) continue;
      const all = queryAllSafe(scope, '*');
      for (let i = 0; i < all.length; i++) {
        const element = all[i];
        const shadow = element && element.shadowRoot;
        if (shadow && !visited.has(shadow)) queue.push({ scope: shadow, depth: entry.depth + 1 });
      }
    }
    return roots;
  }

  // Selector-major order: every root is tried for the first selector before
  // the second selector is tried anywhere, preserving the ladder priority.
  function queryLadderInRoots(roots, ladder, maxNodes) {
    const out = [];
    const cap = typeof maxNodes === 'number' ? maxNodes : LIMITS.MAX_DOM_NODES;
    if (!Array.isArray(roots) || !Array.isArray(ladder)) return out;
    for (let i = 0; i < ladder.length; i++) {
      for (let j = 0; j < roots.length; j++) {
        const matches = queryAllSafe(roots[j], ladder[i]);
        for (let k = 0; k < matches.length; k++) {
          out.push(matches[k]);
          if (out.length >= cap) return out;
        }
      }
    }
    return out;
  }

  // Shadow-root discovery is bounded by the same node budget as the root
  // scan above. `options.budget` is an optional shared `{remaining}` counter so
  // one mutation batch (many added nodes) cannot rescan the whole document once
  // per node; the stack can never outgrow the budget either.
  function collectShadowRoots(node, maxDepth, options) {
    const roots = [];
    if (!node) return roots;
    const limits = options && typeof options === 'object' ? options : {};
    let localBudget =
      typeof limits.maxNodes === 'number' && limits.maxNodes >= 0 ? limits.maxNodes : LIMITS.MAX_DOM_NODES;
    const shared = limits.budget && typeof limits.budget === 'object' ? limits.budget : null;
    const take = function () {
      if (shared) {
        if (!(shared.remaining > 0)) return false;
        shared.remaining -= 1;
        return true;
      }
      if (localBudget <= 0) return false;
      localBudget -= 1;
      return true;
    };
    const stack = [{ scope: node, depth: 0 }];
    const visited = new Set();
    while (stack.length) {
      const entry = stack.pop();
      const scope = entry.scope;
      if (!scope || visited.has(scope)) continue;
      if (!take()) break;
      visited.add(scope);
      if (scope.nodeType === 1 && scope.shadowRoot && entry.depth < maxDepth) {
        roots.push(scope.shadowRoot);
        stack.push({ scope: scope.shadowRoot, depth: entry.depth + 1 });
      }
      if (typeof scope.querySelectorAll !== 'function') continue;
      const all = queryAllSafe(scope, '*');
      for (let i = 0; i < all.length; i++) {
        if (!take()) return roots;
        const element = all[i];
        if (element && element.shadowRoot && entry.depth < maxDepth) {
          stack.push({ scope: element, depth: entry.depth + 1 });
        }
      }
    }
    return roots;
  }

  // Sibling selectors.js is optional: when it is loaded first, merge its
  // published ladders instead of duplicating them here.
  function sharedSelectorList(key) {
    const selectors = global.GeminiAdviceSelectors;
    if (!selectors || typeof selectors !== 'object') return [];
    const table = selectors.SELECTORS && typeof selectors.SELECTORS === 'object' ? selectors.SELECTORS : null;
    const value = table ? table[key] : null;
    if (Array.isArray(value)) return value.filter(function (item) { return typeof item === 'string' && item.length > 0; });
    if (typeof value === 'string' && value) return [value];
    return [];
  }

  function mergedLadder(own, sharedKey) {
    const ladder = own.slice();
    const shared = sharedSelectorList(sharedKey);
    for (let i = 0; i < shared.length; i++) {
      if (ladder.indexOf(shared[i]) === -1) ladder.push(shared[i]);
    }
    return ladder;
  }

  // ---------------------------------------------------------------------------
  // Bytes and base64
  // ---------------------------------------------------------------------------

  const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const BASE64_LOOKUP = (function () {
    const table = new Int16Array(128);
    for (let i = 0; i < table.length; i++) table[i] = -1;
    for (let i = 0; i < BASE64_ALPHABET.length; i++) table[BASE64_ALPHABET.charCodeAt(i)] = i;
    return table;
  })();

  function objectTag(value) {
    return Object.prototype.toString.call(value);
  }

  // Accept Uint8Array, ArrayBuffer, any ArrayBuffer view, or a plain byte
  // array. Uses brand checks (not instanceof) so values from another realm
  // still work, as they do when a MAIN-world hook hands bytes back.
  function toBytes(value) {
    if (!value) return null;
    const tag = objectTag(value);
    if (tag === '[object Uint8Array]') return value;
    if (tag === '[object ArrayBuffer]') return new Uint8Array(value);
    if (typeof ArrayBuffer !== 'undefined' && typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (Array.isArray(value)) {
      const out = new Uint8Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const byte = value[i];
        if (typeof byte !== 'number' || !isFinite(byte) || byte < 0 || byte > 255 || Math.floor(byte) !== byte) return null;
        out[i] = byte;
      }
      return out;
    }
    return null;
  }

  // Strict standard base64 (RFC 4648). Accepts padded or unpadded input but
  // rejects whitespace, URL-safe characters, '=' in the middle, impossible
  // lengths, and non-canonical trailing bits. Returns null on any violation.
  function base64ToBytes(value) {
    if (typeof value !== 'string') return null;
    if (value.length === 0) return new Uint8Array(0);

    let end = value.length;
    let pad = 0;
    while (end > 0 && value.charCodeAt(end - 1) === 61) {
      pad++;
      end--;
      if (pad > 2) return null;
    }
    if (pad > 0 && value.length % 4 !== 0) return null;
    if (end % 4 === 1) return null;
    if (pad === 1 && end % 4 !== 3) return null;
    if (pad === 2 && end % 4 !== 2) return null;

    const outLength = Math.floor((end * 6) / 8);
    const out = new Uint8Array(outLength);
    let buffer = 0;
    let bits = 0;
    let outIndex = 0;

    for (let i = 0; i < end; i++) {
      const code = value.charCodeAt(i);
      const sextet = code < 128 ? BASE64_LOOKUP[code] : -1;
      if (sextet < 0) return null;
      buffer = ((buffer << 6) | sextet) & 0xffffff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[outIndex++] = (buffer >> bits) & 0xff;
      }
    }
    if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null;
    return outIndex === outLength ? out : out.subarray(0, outIndex);
  }

  function bytesToBase64(bytes) {
    const data = toBytes(bytes);
    if (!data) return null;
    if (data.length === 0) return '';

    const parts = [];
    const CHUNK_BYTES = 3 * 4096; // multiple of 3: only the last chunk has a tail
    for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
      const end = Math.min(offset + CHUNK_BYTES, data.length);
      let chunk = '';
      let i = offset;
      for (; i + 2 < end; i += 3) {
        const value = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        chunk += BASE64_ALPHABET[(value >> 18) & 63] +
          BASE64_ALPHABET[(value >> 12) & 63] +
          BASE64_ALPHABET[(value >> 6) & 63] +
          BASE64_ALPHABET[value & 63];
      }
      if (end === data.length) {
        const remaining = data.length - i;
        if (remaining === 1) {
          const value = data[i] << 16;
          chunk += BASE64_ALPHABET[(value >> 18) & 63] + BASE64_ALPHABET[(value >> 12) & 63] + '==';
        } else if (remaining === 2) {
          const value = (data[i] << 16) | (data[i + 1] << 8);
          chunk += BASE64_ALPHABET[(value >> 18) & 63] +
            BASE64_ALPHABET[(value >> 12) & 63] +
            BASE64_ALPHABET[(value >> 6) & 63] +
            '=';
        }
      }
      parts.push(chunk);
    }
    return parts.join('');
  }

  // ---------------------------------------------------------------------------
  // Filenames, MIME types and file records
  // ---------------------------------------------------------------------------

  // C0/C1 controls, bidi overrides, zero-width joiners/marks, BOM.
  const UNSAFE_FILENAME_CHARS = /[\/\\\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
  const FILENAME_CLEANUP = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
  const SUPPORTED_MIME_TOP_LEVEL = Object.freeze(['text', 'image', 'audio', 'video', 'application']);

  function sanitizeFilename(value) {
    let name = typeof value === 'string' ? value : value == null ? '' : String(value);
    name = name.replace(/\\/g, '/');
    const slash = name.lastIndexOf('/');
    if (slash !== -1) name = name.slice(slash + 1);
    name = name.replace(FILENAME_CLEANUP, '');
    name = name.replace(/[<>:"|?*]/g, '_');
    name = name.replace(/\s+/g, ' ').trim();
    name = name.replace(/[. ]+$/, '');
    if (!name || name === '.' || name === '..') name = 'attachment';
    if (name.length > LIMITS.MAX_FILENAME_CHARS) {
      const dot = name.lastIndexOf('.');
      if (dot > 0 && name.length - dot <= 16) {
        const extension = name.slice(dot);
        name = name.slice(0, LIMITS.MAX_FILENAME_CHARS - extension.length) + extension;
      } else {
        name = name.slice(0, LIMITS.MAX_FILENAME_CHARS);
      }
    }
    return name;
  }

  function normalizeMime(value) {
    if (typeof value !== 'string') return '';
    let mime = value.trim().toLowerCase();
    const semicolon = mime.indexOf(';');
    if (semicolon !== -1) mime = mime.slice(0, semicolon).trim();
    if (!mime || !MIME_PATTERN.test(mime)) return '';
    return mime;
  }

  function isSupportedMime(mime) {
    const slash = mime.indexOf('/');
    if (slash <= 0) return false;
    return SUPPORTED_MIME_TOP_LEVEL.indexOf(mime.slice(0, slash)) !== -1;
  }

  // Validates and normalizes one attachment. Names are taken as basenames:
  // path separators and control characters are rejected, never silently
  // reinterpreted. Callers with a path-ish name can run sanitizeFilename()
  // first. `mime` defaults to application/octet-stream only when absent.
  function makeFileRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: ERRORS.INVALID_ATTACHMENT };
    }
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (
      !name ||
      name.length > LIMITS.MAX_FILENAME_CHARS ||
      name === '.' ||
      name === '..' ||
      UNSAFE_FILENAME_CHARS.test(name)
    ) {
      return { ok: false, error: ERRORS.INVALID_FILENAME };
    }
    const rawMime = value.mime;
    const mime = rawMime == null || rawMime === '' ? 'application/octet-stream' : normalizeMime(rawMime);
    if (!mime) return { ok: false, error: ERRORS.INVALID_MIME };
    if (!isSupportedMime(mime)) return { ok: false, error: ERRORS.UNSUPPORTED_TYPE };
    const bytes = toBytes(value.bytes);
    if (!bytes) return { ok: false, error: ERRORS.INVALID_ATTACHMENT };
    if (bytes.length > LIMITS.MAX_FILE_BYTES) return { ok: false, error: ERRORS.FILE_TOO_LARGE };
    return { ok: true, record: { name: name, mime: mime, bytes: bytes, size: bytes.length } };
  }

  function validateFileRecords(records) {
    if (!Array.isArray(records) || records.length === 0) return { ok: false, error: ERRORS.INVALID_ATTACHMENT };
    if (records.length > LIMITS.MAX_FILES) return { ok: false, error: ERRORS.TOO_MANY_FILES };
    const normalized = [];
    let totalBytes = 0;
    for (let i = 0; i < records.length; i++) {
      const made = makeFileRecord(records[i]);
      if (!made.ok) return made;
      totalBytes += made.record.size;
      if (totalBytes > LIMITS.MAX_TOTAL_BYTES) return { ok: false, error: ERRORS.TOTAL_TOO_LARGE };
      normalized.push(made.record);
    }
    return { ok: true, records: normalized, totalBytes: totalBytes };
  }

  // ---------------------------------------------------------------------------
  // File input and chip discovery
  // ---------------------------------------------------------------------------

  function isUsableInput(el, doc) {
    if (!isElement(el)) return false;
    let type = '';
    try {
      type = String(el.type || getAttribute(el, 'type') || '').toLowerCase();
    } catch (_) {
      type = '';
    }
    if (type !== 'file') return false;
    try {
      if (el.disabled) return false;
    } catch (_) {
      // A hostile getter must not make the input unusable.
    }
    return isAttached(el, doc);
  }

  function fileInputLadder() {
    const ladder = mergedLadder(FILE_INPUT_SELECTORS, 'fileInputs');
    // The generic fallback stays last even after merging sibling selectors.
    const generic = 'input[type=file]';
    const index = ladder.indexOf(generic);
    if (index !== -1 && index !== ladder.length - 1) {
      ladder.splice(index, 1);
      ladder.push(generic);
    }
    return ladder;
  }

  function selectFileInputFromRoots(doc, roots) {
    const ladder = fileInputLadder();
    const candidates = queryLadderInRoots(roots, ladder, LIMITS.MAX_DOM_NODES);
    for (let i = 0; i < candidates.length; i++) {
      if (isUsableInput(candidates[i], doc)) return candidates[i];
    }
    return null;
  }

  function selectFileInput(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    return selectFileInputFromRoots(d, collectRootsDeep(d));
  }

  function attachmentChipLadder() {
    return mergedLadder(ATTACHMENT_CHIP_SELECTORS, 'filePreviews');
  }

  function describeChip(element, includeElement) {
    if (!isElement(element)) return null;
    const text = normalizeText(element.textContent, 300);
    const ariaLabel = normalizeText(getAttribute(element, 'aria-label'), 200);
    const title = normalizeText(getAttribute(element, 'title'), 200);
    const label = ariaLabel || title || text;
    const filename = firstNonEmpty([
      getAttribute(element, 'data-filename'),
      getAttribute(element, 'data-file-name'),
      getAttribute(element, 'filename'),
      getAttribute(element, 'download')
    ]);
    const removable = !!queryFirstSafe(element, REMOVE_CONTROL_SELECTOR);
    if (!label && !text && !filename) return null;
    const chip = {
      label: label,
      text: text,
      filename: filename ? normalizeText(filename, 200) : null,
      removable: removable
    };
    // DOM nodes cannot cross runtime messaging or structured clone, so callers
    // that forward chips can ask for plain data with {includeElements:false}.
    if (includeElement !== false) chip.element = element;
    return chip;
  }

  function readAttachmentChipsFromRoots(roots, includeElements) {
    const ladder = attachmentChipLadder();
    const found = queryLadderInRoots(roots, ladder, LIMITS.MAX_DOM_NODES);
    const unique = dedupeNodes(found);
    const chips = [];
    for (let i = 0; i < unique.length && chips.length < LIMITS.MAX_CHIPS; i++) {
      if (!isVisible(unique[i])) continue;
      const chip = describeChip(unique[i], includeElements);
      if (chip) chips.push(chip);
    }
    return chips;
  }

  function readAttachmentChips(doc, options) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const opts = options && typeof options === 'object' ? options : {};
    return readAttachmentChipsFromRoots(collectRootsDeep(d), opts.includeElements !== false);
  }

  function readAttachmentState(doc, options) {
    const d = resolveDoc(doc);
    if (!d) return { input: null, hasInput: false, chips: [], chipCount: 0 };
    const opts = options && typeof options === 'object' ? options : {};
    const roots = collectRootsDeep(d);
    const input = selectFileInputFromRoots(d, roots);
    const chips = readAttachmentChipsFromRoots(roots, opts.includeElements !== false);
    return { input: input, hasInput: !!input, chips: chips, chipCount: chips.length };
  }

  // ---------------------------------------------------------------------------
  // MutationObserver-backed state observation (no polling, no timers)
  // ---------------------------------------------------------------------------

  function getConstructor(doc, name) {
    const fromGlobal = global ? global[name] : undefined;
    if (typeof fromGlobal === 'function') return fromGlobal;
    const view = doc && doc.defaultView ? doc.defaultView : null;
    if (view && typeof view[name] === 'function') return view[name];
    return null;
  }

  // Calls `callback(state, mutations)` for every MutationObserver batch.
  // Shadow roots are observed too: existing ones at start, and new ones as
  // their hosts are added. The caller decides when to stop (disconnect) and
  // owns the timeout; this function never sleeps or polls.
  function observeAttachmentState(doc, callback, options) {
    const d = resolveDoc(doc);
    const ObserverCtor = getConstructor(d, 'MutationObserver');
    if (!d || typeof callback !== 'function' || !ObserverCtor) {
      return { supported: false, disconnect: function () {} };
    }
    const opts = options && typeof options === 'object' ? options : {};
    const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : LIMITS.MAX_SHADOW_DEPTH;
    const attributeFilter = Array.isArray(opts.attributeFilter)
      ? opts.attributeFilter.filter(function (name) { return typeof name === 'string' && name; })
      : ['class', 'data-test-id', 'aria-label', 'hidden', 'style', 'disabled'];

    const observedRoots = new Set();
    const observers = [];
    let active = true;

    function observeRoot(root) {
      if (!active || !root || observedRoots.has(root)) return;
      observedRoots.add(root);
      const observer = new ObserverCtor(function (mutations) {
        if (!active) return;
        if (mutations && mutations.length) {
          // One node budget for the whole batch, not one per added node.
          const budget = { remaining: LIMITS.MAX_DOM_NODES };
          for (let i = 0; i < mutations.length && budget.remaining > 0; i++) {
            const mutation = mutations[i];
            if (!mutation || mutation.type !== 'childList' || !mutation.addedNodes) continue;
            for (let j = 0; j < mutation.addedNodes.length && budget.remaining > 0; j++) {
              const roots = collectShadowRoots(mutation.addedNodes[j], maxDepth, { budget: budget });
              for (let k = 0; k < roots.length; k++) observeRoot(roots[k]);
            }
          }
        }
        callback(readAttachmentState(d), mutations);
      });
      try {
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: attributeFilter
        });
      } catch (_) {
        observedRoots.delete(root);
        return;
      }
      observers.push(observer);
    }

    const target = d.documentElement || d;
    observeRoot(target);
    const existingRoots = collectShadowRoots(target, maxDepth);
    for (let i = 0; i < existingRoots.length; i++) observeRoot(existingRoots[i]);

    return {
      supported: true,
      disconnect: function () {
        if (!active) return;
        active = false;
        for (let i = 0; i < observers.length; i++) {
          try {
            observers[i].disconnect();
          } catch (_) {
            // Disconnect is best effort.
          }
        }
        observers.length = 0;
        observedRoots.clear();
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Attaching files
  // ---------------------------------------------------------------------------

  function attachResult(doc, extra) {
    const result = {
      ok: false,
      input: null,
      filesAttached: 0,
      chips: readAttachmentChips(doc)
    };
    if (!extra || typeof extra !== 'object') return result;
    if (extra.ok === true) result.ok = true;
    if (extra.input !== undefined) result.input = extra.input;
    if (typeof extra.filesAttached === 'number') result.filesAttached = extra.filesAttached;
    if (typeof extra.error === 'string') result.error = extra.error;
    if (Array.isArray(extra.chips)) result.chips = extra.chips;
    return result;
  }

  function createEvent(doc, type) {
    const EventCtor = getConstructor(doc, 'Event');
    if (EventCtor) {
      try {
        return new EventCtor(type, { bubbles: true, composed: true });
      } catch (_) {
        // Fall through to createEvent.
      }
    }
    if (doc && typeof doc.createEvent === 'function') {
      try {
        const event = doc.createEvent('Event');
        event.initEvent(type, true, true);
        return event;
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function dispatchAttachmentEvents(doc, input) {
    const types = ['input', 'change'];
    for (let i = 0; i < types.length; i++) {
      const event = createEvent(doc, types[i]);
      if (!event) continue;
      try {
        input.dispatchEvent(event);
      } catch (_) {
        // A listener throwing is reported by the browser, not here.
      }
    }
  }

  function constructFileList(doc, records) {
    const FileCtor = getConstructor(doc, 'File');
    const DataTransferCtor = getConstructor(doc, 'DataTransfer');
    if (!FileCtor || !DataTransferCtor) return { ok: false, error: ERRORS.MAIN_WORLD };
    try {
      const transfer = new DataTransferCtor();
      const items = transfer.items;
      if (!items || typeof items.add !== 'function') return { ok: false, error: ERRORS.MAIN_WORLD };
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        const file = new FileCtor([record.bytes], record.name, { type: record.mime });
        items.add(file);
      }
      const files = transfer.files;
      if (!files || typeof files.length !== 'number' || files.length !== records.length) {
        return { ok: false, error: ERRORS.MAIN_WORLD };
      }
      return { ok: true, files: files, transfer: transfer };
    } catch (_) {
      return { ok: false, error: ERRORS.MAIN_WORLD };
    }
  }

  function assignFiles(input, files) {
    try {
      input.files = files;
    } catch (_) {
      // Cross-realm FileList: the page input rejects the isolated-world setter.
      return { ok: false, count: 0, error: ERRORS.MAIN_WORLD };
    }
    let count = 0;
    try {
      count = input.files && typeof input.files.length === 'number' ? input.files.length : 0;
    } catch (_) {
      count = 0;
    }
    if (count !== files.length) return { ok: false, count: count, error: ERRORS.REJECTED };
    return { ok: true, count: count };
  }

  // Adds already-materialized bytes to Gemini's hidden file input. It never
  // clicks the "Upload files" menu, so no OS file dialog can open: the page
  // only sees synthetic input/change events on its own input element.
  function attachFiles(doc, fileRecords, options) {
    const d = resolveDoc(doc);
    const opts = options && typeof options === 'object' ? options : {};
    const prepared = validateFileRecords(fileRecords);
    if (!prepared.ok) return attachResult(d, { error: prepared.error });

    const input = opts.targetInput || selectFileInput(d);
    if (!isUsableInput(input, d)) return attachResult(d, { error: ERRORS.UNSUPPORTED });

    const built = constructFileList(d, prepared.records);
    if (!built.ok) return attachResult(d, { input: input, error: built.error });

    const assigned = assignFiles(input, built.files);
    if (!assigned.ok) {
      return attachResult(d, { input: input, filesAttached: assigned.count, error: assigned.error });
    }

    dispatchAttachmentEvents(d, input);
    return attachResult(d, { ok: true, input: input, filesAttached: assigned.count });
  }

  // Decodes strict base64 records and forwards them to attachFiles. A record
  // is {name, mime, dataBase64}; invalid base64 is reported before any bytes
  // are materialized, and oversized input is rejected from its encoded length.
  function attachFilesFromBase64(doc, base64Records, options) {
    const d = resolveDoc(doc);
    if (!Array.isArray(base64Records) || base64Records.length === 0) {
      return attachResult(d, { error: ERRORS.INVALID_ATTACHMENT });
    }
    if (base64Records.length > LIMITS.MAX_FILES) {
      return attachResult(d, { error: ERRORS.TOO_MANY_FILES });
    }
    const maxEncodedChars = Math.ceil(LIMITS.MAX_FILE_BYTES / 3) * 4 + 4;
    const records = [];
    let totalBytes = 0;
    for (let i = 0; i < base64Records.length; i++) {
      const item = base64Records[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return attachResult(d, { error: ERRORS.INVALID_ATTACHMENT });
      }
      if (typeof item.dataBase64 !== 'string') {
        return attachResult(d, { error: ERRORS.INVALID_BASE64 });
      }
      const encoded = item.dataBase64;
      if (encoded.length > maxEncodedChars) {
        return attachResult(d, { error: ERRORS.FILE_TOO_LARGE });
      }
      // Reject the collection cap from the encoded length before allocating.
      let padding = 0;
      if (encoded.endsWith('==')) padding = 2;
      else if (encoded.endsWith('=')) padding = 1;
      const estimatedBytes = Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
      if (totalBytes + estimatedBytes > LIMITS.MAX_TOTAL_BYTES) {
        return attachResult(d, { error: ERRORS.TOTAL_TOO_LARGE });
      }
      const bytes = base64ToBytes(encoded);
      if (!bytes) return attachResult(d, { error: ERRORS.INVALID_BASE64 });
      totalBytes += bytes.length;
      if (totalBytes > LIMITS.MAX_TOTAL_BYTES) {
        return attachResult(d, { error: ERRORS.TOTAL_TOO_LARGE });
      }
      records.push({ name: item.name, mime: item.mime, bytes: bytes });
    }
    return attachFiles(d, records, options);
  }

  // ---------------------------------------------------------------------------
  // Public surface
  // ---------------------------------------------------------------------------

  const api = Object.freeze({
    VERSION: VERSION,
    LIMITS: LIMITS,
    ERRORS: ERRORS,
    SELECTORS: SELECTORS,
    base64ToBytes: base64ToBytes,
    bytesToBase64: bytesToBase64,
    sanitizeFilename: sanitizeFilename,
    normalizeMime: normalizeMime,
    makeFileRecord: makeFileRecord,
    validateFileRecords: validateFileRecords,
    selectFileInput: selectFileInput,
    readAttachmentChips: readAttachmentChips,
    readAttachmentState: readAttachmentState,
    observeAttachmentState: observeAttachmentState,
    attachFiles: attachFiles,
    attachFilesFromBase64: attachFilesFromBase64
  });

  global.GeminiAdviceAttachments = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
