// Gemini composer input automation for the ISOLATED content-script world.
//
// Classic script: attaches `globalThis.GeminiAdviceEditor`. It assumes
// `globalThis.GeminiAdviceSelectors` is loaded first for the selector-driven
// helpers and degrades to null/typed errors when it is absent. It never
// imports another file and never writes innerHTML: when the insertion ladder
// cannot type the prompt, the caller routes to the MAIN-world Quill/Lexical
// hook instead.
//
// API (all synchronous, no timers):
//   readText(el) -> string
//     Block-aware serializer for a contenteditable (or a textarea/input):
//     paragraphs/div/br/li become newlines, hidden helpers are skipped, and
//     the result is normalized for comparison (NBSP -> space, CRLF -> LF,
//     zero-width characters removed, trailing blank lines trimmed).
//   normalizeText(value) -> string
//     The exact normalization readText applies; use it on expected text.
//   verifyReadback(el, expected) -> {ok, readback, expected}
//   insertPrompt(el, text, {allowOverwrite = false})
//     -> {ok, method, readback, expected, error?}
//     Refuses a non-empty draft by default. Focuses, selects all, then tries
//     execCommand("insertText"), synthetic beforeinput/input, and synthetic
//     paste once each, verifying readback after every attempt. On failure it
//     reports `selection_failed` (no reliable range), `main_world_required`
//     (nothing changed) or `readback_mismatch` (the editor changed but not to
//     the expected text). `method` is "execCommand" | "inputEvent" | "paste"
//     | "already_present" | "none".
//   findEditor(doc, selectors?) -> Element | null
//   findSendControl(doc, selectors?) -> Element | null
//   clickSend(sendEl) -> boolean
//     Exactly one click; never retried.
//   readAttachmentChip(chipOrRoot, selectors?)
//     -> {element, label, text, filename, removable} | null
//     Reads the given chip element, or finds the first chip under a document
//     or shadow root through the attachment selector ladder.
//   submitPrompt({doc, text, selectors?, allowOverwrite?})
//     -> {ok, editor, sendControl, method, readback, expected, error?}
//     Locates the editor, inserts the prompt, and reports a send control
//     that is already present. It never clicks send.
//   sendPromptOnce({doc, text, selectors?, allowOverwrite?})
//     -> {clicked, ok, error?, sendControl?, method?, readback?}
//     submitPrompt followed by exactly one clickSend; no retry, no timer.
//
// Selector contract: GeminiAdviceSelectors is a plain object of selector
// ladders. A ladder is a CSS string, an array (tried in order), a function
// `(doc) => string | Element | ladder`, or an object carrying `selector`,
// `css`, `query`, `ladder`, `selectors`, `primary` or `fallback`. Keys are
// matched case/punctuation-insensitively against these aliases, directly or
// inside a nested group such as `selectors.composer`:
//   editor:     editor, composer, promptInput, input
//   send:       send, sendButton, sendControl, submit
//   attachment: attachmentChip, attachment, attachments, fileChip, uploadChip

(function () {
  "use strict";

  const BLOCK_TAGS = new Set([
    "address", "article", "aside", "blockquote", "body", "caption", "dd",
    "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure",
    "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup",
    "hr", "legend", "li", "main", "nav", "ol", "option", "p", "pre", "section",
    "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
  ]);
  const SKIP_TAGS = new Set([
    "head", "link", "meta", "noscript", "script", "style", "template", "title",
  ]);
  const SELECTOR_OBJECT_KEYS = [
    "selector", "css", "query", "ladder", "selectors", "primary", "fallback", "value",
  ];
  const EDITOR_ALIASES = ["editor", "composer", "promptInput", "input", "composerInput"];
  const SEND_ALIASES = ["send", "sendButton", "sendControl", "submit", "submitButton"];
  const ATTACHMENT_ALIASES = [
    "attachmentChip", "attachment", "attachments", "fileChip", "uploadChip", "attachmentChips",
  ];
  const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "email", "tel", ""]);

  // ---------------------------------------------------------------------
  // Readback
  // ---------------------------------------------------------------------

  function normalizeText(value) {
    let text = typeof value === "string" ? value : value == null ? "" : String(value);
    text = text
      .replace(/\r\n?/g, "\n")
      .replace(/\u00a0/g, " ")
      .replace(/[\u200b\ufeff]/g, "");
    return text.replace(/(?:[ \t]*\n)+[ \t]*$/, "");
  }

  function readText(el) {
    if (!el) return "";
    const tag = el.localName;
    if ((tag === "textarea" || tag === "input") && typeof el.value === "string") {
      return normalizeText(el.value);
    }

    const out = [];
    walkNode(el, out);
    return normalizeText(out.join(""));
  }

  function walkNode(node, out) {
    if (!node) return;
    const type = node.nodeType;

    if (type === 3) {
      const data = node.data || "";
      const parent = node.parentElement;
      const inPre = !!(parent && typeof parent.closest === "function" && parent.closest("pre"));
      // Ignore pretty-printing whitespace between blocks, but keep real
      // whitespace inside inline text and every newline inside <pre>.
      if (!inPre && /^\s+$/.test(data) && data.indexOf("\n") !== -1) return;
      out.push(data);
      return;
    }

    if (type !== 1 && type !== 9 && type !== 11) return;

    if (type === 1) {
      if (isHidden(node)) return;
      const tag = node.localName ? node.localName.toLowerCase() : "";
      if (SKIP_TAGS.has(tag)) return;
      if (tag === "br") {
        out.push("\n");
        return;
      }

      const block = BLOCK_TAGS.has(tag);
      if (block) ensureNewline(out);
      for (let child = node.firstChild; child; child = child.nextSibling) walkNode(child, out);
      if (block) ensureNewline(out);
      return;
    }

    for (let child = node.firstChild; child; child = child.nextSibling) walkNode(child, out);
  }

  function ensureNewline(out) {
    for (let index = out.length - 1; index >= 0; index -= 1) {
      if (out[index].length === 0) continue;
      if (!out[index].endsWith("\n")) out.push("\n");
      return;
    }
  }

  function isHidden(el) {
    if (!isElement(el)) return false;
    if (el.hidden) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.getAttribute("data-hidden") === "true") return true;
    const style = el.getAttribute("style");
    if (style && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style)) return true;
    const className = typeof el.className === "string" ? el.className : "";
    return /(?:^|\s)(?:sr-only|visually-hidden|ql-hidden)(?:\s|$)/.test(className);
  }

  function verifyReadback(el, expected) {
    const readback = readText(el);
    const normalized = normalizeText(expected);
    return { ok: readback === normalized, readback, expected: normalized };
  }

  // ---------------------------------------------------------------------
  // Insertion
  // ---------------------------------------------------------------------

  function insertPrompt(el, text, options) {
    const opts = options || {};
    const allowOverwrite = opts.allowOverwrite === true;
    const expected = normalizeText(text);

    if (!el) return insertionFailure("editor_missing", "", expected);
    const existing = readText(el);
    if (expected.length === 0) return insertionFailure("empty_prompt", existing, expected);

    if (existing.length > 0) {
      if (existing === expected) {
        return { ok: true, method: "already_present", readback: existing, expected };
      }
      if (!allowOverwrite) return insertionFailure("editor_not_empty", existing, expected);
    }

    focusElement(el);
    if (!selectAllContents(el)) return insertionFailure("selection_failed", existing, expected);

    const attempts = [
      ["execCommand", () => tryExecCommand(el, text)],
      ["inputEvent", () => tryInputEvent(el, text)],
      ["paste", () => tryPaste(el, text)],
    ];

    let lastReadback = existing;
    let changed = false;
    let reselect = false;
    for (const [method, run] of attempts) {
      // Give every mechanism the full draft range, even if an earlier one
      // left partial text behind. Never type without a reliable selection.
      if (reselect && !selectAllContents(el)) break;
      reselect = true;
      try {
        run();
      } catch {
        // A browser refusing one mechanism must not stop the rest of the ladder.
      }
      const readback = readText(el);
      if (readback === expected) return { ok: true, method, readback, expected };
      if (readback !== lastReadback) changed = true;
      lastReadback = readback;
    }

    return insertionFailure(changed ? "readback_mismatch" : "main_world_required", lastReadback, expected);
  }

  function insertionFailure(error, readback, expected) {
    return { ok: false, method: "none", readback, expected, error };
  }

  function focusElement(el) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      try {
        el.focus();
      } catch {
        // Non-focusable wrapper; selection and readback still decide the result.
      }
    }
  }

  function selectAllContents(el) {
    const doc = el.ownerDocument;
    if (!doc) return false;
    const tag = el.localName;

    if ((tag === "textarea" || tag === "input") && typeof el.select === "function") {
      try {
        el.select();
        return true;
      } catch {
        return false;
      }
    }

    const selection = getSelectionFor(el);
    if (!selection) return false;
    try {
      const range = doc.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch {
      return false;
    }
  }

  function getSelectionFor(node) {
    const doc = node.ownerDocument || (node.nodeType === 9 ? node : null);
    if (!doc) return null;
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : doc;
    if (root && root !== doc && typeof root.getSelection === "function") {
      try {
        return root.getSelection();
      } catch {
        // Fall through to the document selection.
      }
    }
    if (typeof doc.getSelection === "function") return doc.getSelection();
    const view = doc.defaultView;
    return view && typeof view.getSelection === "function" ? view.getSelection() : null;
  }

  function tryExecCommand(el, text) {
    const doc = el.ownerDocument;
    if (!doc || typeof doc.execCommand !== "function") return false;
    try {
      return doc.execCommand("insertText", false, text) === true;
    } catch {
      return false;
    }
  }

  function tryInputEvent(el, text) {
    const doc = el.ownerDocument;
    const view = doc ? doc.defaultView : null;
    const InputEventCtor = (view && view.InputEvent) || globalThis.InputEvent;
    if (!InputEventCtor) return false;

    const beforeinput = createInputEvent(InputEventCtor, "beforeinput", text, "insertText");
    const input = createInputEvent(InputEventCtor, "input", text, "insertText");
    if (!beforeinput || !input) return false;

    const allowed = el.dispatchEvent(beforeinput);
    if (allowed) el.dispatchEvent(input);
    return true;
  }

  function createInputEvent(Ctor, type, text, inputType, dataTransfer) {
    const init = {
      bubbles: true,
      cancelable: type === "beforeinput",
      composed: true,
      inputType,
      data: text,
    };
    if (dataTransfer) init.dataTransfer = dataTransfer;
    try {
      return new Ctor(type, init);
    } catch {
      try {
        return new Event(type, { bubbles: true, cancelable: init.cancelable, composed: true });
      } catch {
        return null;
      }
    }
  }

  function tryPaste(el, text) {
    const doc = el.ownerDocument;
    const view = doc ? doc.defaultView : null;
    const DataTransferCtor = (view && view.DataTransfer) || globalThis.DataTransfer;
    const ClipboardEventCtor = (view && view.ClipboardEvent) || globalThis.ClipboardEvent;
    if (!DataTransferCtor || !ClipboardEventCtor) return false;

    let dataTransfer;
    try {
      dataTransfer = new DataTransferCtor();
      dataTransfer.setData("text/plain", text);
    } catch {
      return false;
    }

    let event;
    try {
      event = new ClipboardEventCtor("paste", {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dataTransfer,
      });
    } catch {
      try {
        event = new Event("paste", { bubbles: true, cancelable: true, composed: true });
      } catch {
        return false;
      }
    }

    if (!event.clipboardData) {
      try {
        Object.defineProperty(event, "clipboardData", { value: dataTransfer, configurable: true });
      } catch {
        // Without clipboardData the paste carries no text; readback rejects it.
      }
    }

    try {
      el.dispatchEvent(event);
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------
  // Selector-driven lookup
  // ---------------------------------------------------------------------

  function findEditor(doc, selectors) {
    const root = resolveRoot(doc);
    const ladder = getLadder(currentSelectors(selectors), EDITOR_ALIASES);
    if (!root || ladder == null) return null;

    for (const candidate of queryLadderDeep(root, ladder)) {
      if (!isVisible(candidate)) continue;
      const target = editableTarget(candidate);
      if (target) return target;
    }
    return null;
  }

  function findSendControl(doc, selectors) {
    const root = resolveRoot(doc);
    const ladder = getLadder(currentSelectors(selectors), SEND_ALIASES);
    if (!root || ladder == null) return null;

    const candidates = queryLadderDeep(root, ladder).filter(isVisible);
    return candidates.find((el) => !isDisabled(el)) || candidates[0] || null;
  }

  function clickSend(sendEl) {
    if (!isElement(sendEl) || !sendEl.isConnected || isDisabled(sendEl)) return false;
    try {
      sendEl.click();
      return true;
    } catch {
      return false;
    }
  }

  function readAttachmentChip(chipOrRoot, selectors) {
    const root = resolveRoot(chipOrRoot);
    if (!root) return null;

    let chip = null;
    if (isElement(chipOrRoot)) {
      chip = chipOrRoot;
    } else {
      const ladder = getLadder(currentSelectors(selectors), ATTACHMENT_ALIASES);
      if (ladder == null) return null;
      chip = queryLadderDeep(root, ladder).find(isVisible) || null;
    }
    return chip ? describeChip(chip) : null;
  }

  function describeChip(chip) {
    const text = collapseWhitespace(chip.textContent || "");
    const label = (chip.getAttribute("aria-label") || chip.getAttribute("title") || text).trim();
    const filename =
      chip.getAttribute("data-filename") ||
      chip.getAttribute("data-file-name") ||
      chip.getAttribute("download") ||
      null;
    const removeControl = chip.querySelector(
      "button[aria-label*='remove' i], button[aria-label*='delete' i], button[aria-label*='close' i], [data-test-id*='remove' i], [data-test-id*='delete' i]",
    );
    return { element: chip, label, text, filename, removable: !!removeControl };
  }

  function collapseWhitespace(value) {
    return String(value).replace(/\s+/g, " ").trim();
  }

  function currentSelectors(selectors) {
    return selectors === undefined ? globalThis.GeminiAdviceSelectors : selectors;
  }

  function resolveRoot(target) {
    if (!target) return typeof document !== "undefined" ? document : null;
    if (target.nodeType === 9 || target.nodeType === 11 || isElement(target)) return target;
    return null;
  }

  function getLadder(selectors, aliases) {
    if (!selectors || typeof selectors !== "object") return null;
    const wanted = new Set(aliases.map(normalizeKey));

    const visit = (group, depth) => {
      if (!group || typeof group !== "object" || depth > 3) return undefined;

      for (const key of Object.keys(group)) {
        if (!wanted.has(normalizeKey(key))) continue;
        const value = group[key];
        if (isContainerObject(value)) {
          const nested = visit(value, depth + 1);
          if (nested !== undefined) return nested;
        }
        return value;
      }

      for (const key of Object.keys(group)) {
        const value = group[key];
        if (isContainerObject(value)) {
          const found = visit(value, depth + 1);
          if (found !== undefined) return found;
        }
      }
      return undefined;
    };

    const found = visit(selectors, 0);
    return found === undefined ? null : found;
  }

  function isContainerObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || isElement(value)) return false;
    return !SELECTOR_OBJECT_KEYS.some((key) => key in value);
  }

  function normalizeKey(key) {
    return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function queryLadder(root, ladder) {
    const results = [];
    const seen = new Set();

    const add = (el) => {
      if (!isElement(el) || seen.has(el)) return;
      seen.add(el);
      results.push(el);
    };

    const visit = (value, depth) => {
      if (value == null || depth > 5) return;

      if (typeof value === "string") {
        let matches;
        try {
          matches = root.querySelectorAll(value);
        } catch {
          return;
        }
        for (let index = 0; index < matches.length; index += 1) add(matches[index]);
        return;
      }

      if (isElement(value)) {
        add(value);
        return;
      }

      if (Array.isArray(value)) {
        for (const entry of value) visit(entry, depth + 1);
        return;
      }

      if (typeof value === "function") {
        try {
          visit(value(root), depth + 1);
        } catch {
          // A selector probe that throws is simply not a match.
        }
        return;
      }

      if (typeof value === "object") {
        for (const key of SELECTOR_OBJECT_KEYS) {
          if (key in value) visit(value[key], depth + 1);
        }
      }
    };

    visit(ladder, 0);
    return results;
  }

  // Light DOM first; only walk open shadow roots when nothing matched there.
  function queryLadderDeep(root, ladder) {
    const light = queryLadder(root, ladder);
    if (light.length > 0) return light;

    const results = [];
    const seen = new Set();
    const visit = (scope, depth) => {
      if (!scope || depth > 5) return;
      let elements;
      try {
        elements = scope.querySelectorAll("*");
      } catch {
        return;
      }
      for (const el of elements) {
        if (!el.shadowRoot) continue;
        for (const match of queryLadder(el.shadowRoot, ladder)) {
          if (!seen.has(match)) {
            seen.add(match);
            results.push(match);
          }
        }
        visit(el.shadowRoot, depth + 1);
      }
    };
    visit(root, 0);
    return results;
  }

  function editableTarget(el) {
    if (isEditableElement(el)) return el;
    const nested = el.querySelectorAll(
      "[contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only'], textarea, input",
    );
    for (const candidate of nested) {
      if (isEditableElement(candidate) && isVisible(candidate)) return candidate;
    }
    return null;
  }

  function isEditableElement(el) {
    if (!isElement(el)) return false;
    if (isContentEditable(el)) return true;
    if (el.localName === "textarea") return true;
    if (el.localName === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return TEXT_INPUT_TYPES.has(type);
    }
    return false;
  }

  function isContentEditable(el) {
    if (!isElement(el)) return false;
    if (el.isContentEditable === true) return true;
    const attribute = el.getAttribute("contenteditable");
    return attribute === "" || attribute === "true" || attribute === "plaintext-only";
  }

  function isVisible(el) {
    if (!isElement(el) || !el.isConnected) return false;
    let node = el;
    while (node && node.nodeType === 1) {
      if (isHidden(node)) return false;
      const parent = node.parentElement;
      if (parent) {
        node = parent;
        continue;
      }
      const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
      node = root && root.host ? root.host : null;
    }
    return true;
  }

  function isDisabled(el) {
    if (!isElement(el)) return true;
    if (el.disabled === true) return true;
    return el.getAttribute("aria-disabled") === "true";
  }

  function isElement(node) {
    return !!node && node.nodeType === 1 && typeof node.querySelectorAll === "function";
  }

  // ---------------------------------------------------------------------
  // Convenience flows (never retry, never timer)
  // ---------------------------------------------------------------------

  function submitPrompt(options) {
    const opts = options || {};
    const doc = resolveRoot(opts.doc);
    const expected = normalizeText(opts.text);
    const selectors = currentSelectors(opts.selectors);

    if (!doc) return submitFailure("document_missing", expected);
    if (selectors == null) return submitFailure("selectors_missing", expected);

    const editor = findEditor(doc, selectors);
    if (!editor) return submitFailure("editor_not_found", expected);

    const insertion = insertPrompt(editor, opts.text, {
      allowOverwrite: opts.allowOverwrite === true,
    });
    const sendControl = findSendControl(doc, selectors);
    const result = {
      ok: insertion.ok,
      editor,
      sendControl,
      method: insertion.method,
      readback: insertion.readback,
      expected: insertion.expected,
    };
    if (insertion.error) result.error = insertion.error;
    return result;
  }

  function submitFailure(error, expected) {
    return {
      ok: false,
      editor: null,
      sendControl: null,
      method: "none",
      readback: "",
      expected,
      error,
    };
  }

  function sendPromptOnce(options) {
    const submitted = submitPrompt(options);
    if (!submitted.ok) {
      return { clicked: false, ok: false, error: submitted.error || "insert_failed" };
    }
    if (!submitted.sendControl) {
      return { clicked: false, ok: false, error: "send_control_not_found" };
    }
    if (!clickSend(submitted.sendControl)) {
      return { clicked: false, ok: false, error: "send_control_disabled" };
    }
    return {
      clicked: true,
      ok: true,
      sendControl: submitted.sendControl,
      method: submitted.method,
      readback: submitted.readback,
    };
  }

  globalThis.GeminiAdviceEditor = {
    readText,
    normalizeText,
    verifyReadback,
    insertPrompt,
    findEditor,
    findSendControl,
    clickSend,
    readAttachmentChip,
    submitPrompt,
    sendPromptOnce,
  };
})();
