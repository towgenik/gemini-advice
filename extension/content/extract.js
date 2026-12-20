// Gemini answer extraction: cloned DOM -> Markdown, citations, media metadata.
//
// Classic content script. No module syntax, timers, or network access.
// Sets globalThis.GeminiAdviceExtract.
//
// Public API:
//   extractAnswer(responseHost, opts?) -> {
//     markdown, text, citations, media, thoughtsExcluded, truncated
//   }
//   toPlainText(markdown) -> string
//   normalizeWhitespace(value) -> string
//
// opts:
//   maxBytes          cap the returned markdown (UTF-8 bytes; default 256 KiB,
//                     non-positive or Infinity disables the cap, non-numeric
//                     falls back to the default)
//   maxCitations      cap citations at 10 or fewer (default 10)
//   includeMedia      false to skip media metadata (default true)
//   includeMediaHandles
//                     true to return `mediaHandles` (live DOM handles for the
//                     media entries: {url, kind, element, control}); the default
//                     return shape is unchanged
//   includeSourcesPanel
//                     also read browse-item/sources-carousel anchors
//   sourcesPanel      Element (or selector) for the sources panel to read
//   sourcesHost       Element (or selector) searched by includeSourcesPanel
//   selectors         per-key selector overrides, same shape as GeminiAdviceSelectors

(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Selector contract
  //
  // Every entry is a ladder of CSS selectors. globalThis.GeminiAdviceSelectors
  // (when the shared selectors content script is loaded) takes precedence for a
  // key; the internal ladder below is the fail-open fallback. Every query is
  // wrapped so an invalid selector can never break extraction.
  // ---------------------------------------------------------------------------

  const FALLBACK_SELECTORS = Object.freeze({
    turn: [
      "model-response",
      "[data-test-id=\"model-response\"]",
      ".model-response",
      "response-container",
    ],
    answerBody: [
      ".markdown-main-panel",
      ".model-response-text",
      "message-content",
      ".response-content",
      "[data-test-id=\"model-response\"] .markdown",
      ".response-text",
    ],
    draft: [
      "response-draft",
      ".response-draft",
      ".model-response-draft",
      "[data-test-id=\"draft\"]",
      ".draft-response",
      ".response-container.draft",
    ],
    activeDraft: [
      ".selected",
      ".active",
      "[aria-selected=\"true\"]",
      "[data-selected=\"true\"]",
    ],
    thoughts: [
      "model-thoughts",
      ".thoughts-container",
      "thinking-panel",
      ".thinking-panel",
      ".model-thoughts",
      ".thoughts",
      ".thinking-content",
      "[data-test-id=\"thoughts\"]",
    ],
    footer: [
      "footer",
      ".response-footer",
      "message-actions",
      ".message-actions",
      ".action-toolbar",
      ".response-actions",
      "[data-test-id=\"message-actions\"]",
      "[data-test-id=\"response-footer\"]",
    ],
    codeHeader: [
      ".code-block-header",
      "[class*=\"code-block-header\"]",
      "[class*=\"code-header\"]",
      ".code-block-button",
      ".code-block-label",
      "[class*=\"code-block-label\"]",
      ".code-label",
      ".code-block-title",
      "[class*=\"language-label\"]",
      "[data-test-id=\"code-block-header\"]",
    ],
    sourceChip: [
      "source-inline-chip",
      ".source-inline-chip",
      "sources-carousel-inline button",
      "source-inline-chip button",
    ],
    footnote: [
      "sup[data-turn-source-index]",
      "source-footnote sup",
      "source-footnote",
    ],
    sourcesPanel: [
      "a[data-test-id=\"browse-web-item-link\"]",
      "a[data-test-id=\"browse-chip-link\"]",
      "[data-test-id=\"browse-web-item-link\"]",
      "[data-test-id=\"browse-chip-link\"]",
      "browse-item",
      "sources-carousel",
      ".sources-carousel",
      "[data-test-id=\"sources-panel\"]",
      ".sources-list",
    ],
    tableContent: [".table-content"],
    tableFooter: [".table-footer", "tfoot"],
    mediaImage: [
      "single-image.generated-image.large.luminous-layout img",
      "single-image img",
      "generated-image img",
      "img.image.loaded",
      ".generated-image img",
      "figure img",
    ],
    mediaVideo: ["video"],
    mediaAudio: ["audio"],
    mediaContainer: [
      "single-image",
      "generated-image",
      ".generated-image",
      "figure",
      ".media-container",
      ".image-container",
      "video-container",
      ".video-container",
      "audio-container",
      ".audio-container",
    ],
    mediaMenuButton: [
      "button.mdc-icon-button[aria-label=\"More options\"]",
      "button[aria-label=\"More options\"]",
      "button[aria-haspopup=\"menu\"][aria-label*=\"More\" i]",
      "button[aria-label=\"Show more options\"]",
      "button[aria-haspopup=\"menu\"]",
      "button[aria-label*=\"More\" i]",
      "[data-test-id*=\"more-options\"]",
      "[data-test-id*=\"overflow\"]",
      "mat-icon[fonticon=\"more_vert\"]",
    ],
    suggestion: [
      "suggestions",
      ".suggestions",
      "suggestion-button",
      ".suggestion-button",
      "[data-test-id=\"suggestions\"]",
      ".suggestion-chips",
    ],
    srOnly: [
      ".cdk-visually-hidden",
      ".sr-only",
      ".visually-hidden",
      ".screen-reader-only",
      "[class*=\"visually-hidden\"]",
      "[class*=\"screen-reader\"]",
    ],
    matIcon: ["mat-icon", ".material-icons", ".google-symbols"],
    downloadButton: [
      "button[data-test-id=\"download-generated-image-button\"]",
      "button[aria-label=\"Download full size image\"]",
      "button[aria-label*=\"Download\" i]",
      "[data-test-id=\"download-generated-image-button\"]",
    ],
  });

  const SELECTOR_KEYS = Object.keys(FALLBACK_SELECTORS);

  // Names used by the shared selectors script (extension/content/selectors.js,
  // exposed as GeminiAdviceSelectors.SELECTORS). Aliases are additive.
  const SELECTOR_ALIASES = Object.freeze({
    turn: ["assistantResponse"],
    answerBody: ["assistantBody"],
    draft: ["draft", "drafts", "responseDraft"],
    activeDraft: ["activeDraft", "selectedDraft"],
    thoughts: ["thoughts"],
    footer: ["assistantFooter", "assistantToolbar"],
    codeHeader: ["codeHeader", "codeBlockHeader"],
    sourceChip: ["citationChips"],
    footnote: ["citationChips"],
    sourcesPanel: ["sourcesPanel", "sourcesCarousel"],
    tableContent: ["tableContent"],
    tableFooter: ["tableFooter"],
    mediaImage: ["generatedImage"],
    mediaVideo: ["video", "mediaVideo"],
    mediaAudio: ["audio", "mediaAudio"],
    mediaContainer: ["mediaContainer"],
    mediaMenuButton: ["mediaMenuButton"],
    suggestion: ["suggestions"],
    srOnly: ["srOnly", "screenReaderOnly"],
    matIcon: ["matIcon", "icons"],
    downloadButton: ["downloadImageButton"],
  });

  const BLOCK_CONTAINERS = new Set([
    "address", "article", "aside", "details", "dialog", "div", "dl",
    "fieldset", "figure", "form", "header", "hgroup", "main", "nav",
    "section",
  ]);

  const MAX_CITATIONS = 10;
  const MAX_TITLE_LENGTH = 200;

  // Work caps: an answer subtree can be arbitrarily large, and every
  // collection below walks live DOM before the envelope ever sees it, so each
  // list is bounded here rather than only downstream.
  const DEFAULT_MAX_BYTES = 256 * 1024;
  const MAX_MEDIA = 20;
  const MAX_MEDIA_LABEL_LENGTH = 200;
  const MAX_MEDIA_URL_LENGTH = 4096;
  const MAX_CITATION_NODES = 200;
  const MAX_PANEL_ANCHORS = 200;

  // ---------------------------------------------------------------------------
  // Small generic helpers
  // ---------------------------------------------------------------------------

  function localName(node) {
    if (!node || node.nodeType !== 1) return "";
    return String(node.localName || node.tagName || "").toLowerCase();
  }

  function normalizeWhitespace(value) {
    return String(value == null ? "" : value)
      .replace(/\r\n?/g, "\n")
      .replace(/\u00a0/g, " ")
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function dedupeStrings(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
      if (typeof value !== "string" || !value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  function dedupeElements(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  function intAttr(element, name) {
    const value = parseInt((element.getAttribute && element.getAttribute(name)) || "", 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function naturalDimension(element, axis) {
    const value = axis === "width" ? element.naturalWidth : element.naturalHeight;
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  // Read human text without ever touching KaTeX's visual rendering.
  function safeText(node) {
    let out = "";
    const walk = (current) => {
      if (!current) return;
      if (current.nodeType === 3) {
        out += current.nodeValue || "";
        return;
      }
      if (current.nodeType !== 1) return;
      const tag = localName(current);
      if (tag === "script" || tag === "style" || tag === "mat-icon") return;
      const classes = current.classList;
      if (classes && (classes.contains("katex") || classes.contains("katex-html") || classes.contains("katex-mathml"))) return;
      if (classes && (classes.contains("material-icons") || classes.contains("google-symbols"))) return;
      for (let child = current.firstChild; child; child = child.nextSibling) walk(child);
    };
    walk(node);
    return out;
  }

  // ---------------------------------------------------------------------------
  // URL handling
  // ---------------------------------------------------------------------------

  function sanitizeUrl(raw, options) {
    if (!raw || typeof raw !== "string") return "";
    let value = raw.trim();
    if (!value) return "";
    if (value.startsWith("//")) value = "https:" + value;

    // Follow at most a few redirect wrappers so a self-referential URL cannot
    // loop forever.
    for (let depth = 0; depth < 4; depth += 1) {
      if (!/^https?:\/\//i.test(value)) return "";
      let url;
      try {
        url = new URL(value);
      } catch (_) {
        return "";
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";

      // Unwrap Google's /url?q= redirect form without any network access.
      if (/(?:^|\.)google\.[a-z.]+$/i.test(url.hostname) && /^\/url\/?$/i.test(url.pathname)) {
        const target = url.searchParams.get("q") || url.searchParams.get("url") || url.searchParams.get("u");
        if (target) {
          value = target;
          continue;
        }
      }

      // Grounding redirect blobs expire and cannot be resolved offline. Keep
      // a direct target if the blob carries one; otherwise drop the URL.
      if (/grounding-api-redirect/i.test(url.hostname + url.pathname) || /(?:^|\.)vertexaisearch\.cloud\.google\.com$/i.test(url.hostname)) {
        const target = url.searchParams.get("q") || url.searchParams.get("url") || url.searchParams.get("u") || url.searchParams.get("target");
        if (target) {
          value = target;
          continue;
        }
        return "";
      }

      const tracking = [];
      for (const key of url.searchParams.keys()) {
        if (/^utm_/i.test(key) || /^(?:ved|ei|sa|usg|source|sxsrf|gws_rd|rlz|oq)$/i.test(key)) tracking.push(key);
      }
      for (const key of tracking) url.searchParams.delete(key);

      if (url.hash && !/^#:~:text=/.test(url.hash) && /(?:redirect|ved|utm)/i.test(url.hash)) url.hash = "";
      return url.href;
    }
    return "";
  }

  function citationDomain(url) {
    try {
      return new URL(url).hostname.replace(/^www\./i, "");
    } catch (_) {
      return "";
    }
  }

  function normalizeMediaUrl(raw) {
    const value = String(raw == null ? "" : raw).trim();
    if (!value) return "";
    if (/^(?:https?:|blob:)/i.test(value)) return value;
    return "";
  }

  // ---------------------------------------------------------------------------
  // jslog source decoding (fail-open)
  // ---------------------------------------------------------------------------

  function decodeBase64(value) {
    let input = String(value || "").replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    if (!input) return null;
    while (input.length % 4) input += "=";
    try {
      if (typeof atob === "function") {
        const binary = atob(input);
        if (typeof TextDecoder === "function") {
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        }
        return binary;
      }
      if (typeof Buffer !== "undefined") return Buffer.from(input, "base64").toString("utf8");
    } catch (_) {
      // fail open
    }
    return null;
  }

  function tryJson(text) {
    if (typeof text !== "string" || !text.trim()) return null;
    const trimmed = text.trim();
    const candidates = [trimmed];
    const bracket = trimmed.search(/[\[{]/);
    if (bracket > 0) candidates.push(trimmed.slice(bracket));
    for (const candidate of candidates) {
      try {
        return JSON.parse(candidate);
      } catch (_) {
        // try the next shape
      }
    }
    return null;
  }

  function collectJslogSource(data) {
    const urls = [];
    const titles = [];
    const walk = (value) => {
      if (typeof value === "string") {
        const text = value.trim();
        if (/^https?:\/\//i.test(text)) urls.push(text);
        else if (
          text.length >= 2 &&
          text.length <= 120 &&
          !/^[\d.:_\-/]+$/.test(text) &&
          !/MetadataKey/.test(text) &&
          !/^(?:true|false|null)$/i.test(text)
        ) {
          titles.push(text);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (value && typeof value === "object") {
        if (typeof value.url === "string") urls.push(value.url);
        for (const key of Object.keys(value)) walk(value[key]);
      }
    };
    walk(data);
    if (!urls.length) return null;
    return { url: urls[0], title: titles[0] || "" };
  }

  function decodeJslogSource(raw) {
    if (!raw) return null;
    let payload = String(raw).trim();
    if (!payload) return null;
    const keyMatch = payload.match(/BardVeMetadataKey\s*:\s*([\s\S]*)$/);
    if (keyMatch) payload = keyMatch[1].trim();
    payload = payload.replace(/^['"]|['"]$/g, "");

    const attempts = [payload];
    if (/%[0-9A-Fa-f]{2}/.test(payload)) {
      try {
        attempts.push(decodeURIComponent(payload));
      } catch (_) {
        // keep the raw payload
      }
    }
    const base64Run = payload.match(/[A-Za-z0-9+/_-]{16,}={0,2}/);
    if (base64Run) {
      const decoded = decodeBase64(base64Run[0]);
      if (decoded) {
        attempts.push(decoded);
        const index = decoded.indexOf("BardVeMetadataKey:");
        if (index >= 0) attempts.push(decoded.slice(index + "BardVeMetadataKey:".length));
      }
    }

    for (const attempt of attempts) {
      const parsed = tryJson(attempt);
      if (parsed != null) {
        const source = collectJslogSource(parsed);
        if (source) return source;
      }
    }

    for (const attempt of attempts) {
      const directUrl = attempt.match(/https?:\/\/[^"'\s\\\]]+/);
      if (directUrl) return { url: directUrl[0], title: "" };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Selector resolution and safe DOM queries
  // ---------------------------------------------------------------------------

  function collectSelectorValue(value, out) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) out.push(trimmed);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectSelectorValue(item, out);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const key of ["selector", "selectors", "primary", "value", "fallbacks", "alternates", "candidates", "ladder"]) {
      if (Object.prototype.hasOwnProperty.call(value, key)) collectSelectorValue(value[key], out);
    }
  }

  function selectorFor(key, overrides) {
    const external = globalThis.GeminiAdviceSelectors;
    const sources = [
      overrides,
      external && external.SELECTORS,
      external,
      external && external.selectors,
      external && external.response,
      external && external.answer,
      external && external.extract,
    ];
    const names = [key, ...(SELECTOR_ALIASES[key] || [])];
    const out = [];
    for (const source of sources) {
      if (!source || typeof source !== "object") continue;
      for (const name of names) {
        const value = source[name];
        if (value == null) continue;
        collectSelectorValue(value, out);
      }
      if (out.length) break; // first source with an answer wins
    }
    // The internal ladder is always the final backstop, never the first guess.
    const fallback = FALLBACK_SELECTORS[key] || [];
    return dedupeStrings([...out, ...fallback]);
  }

  function resolveSelectors(overrides) {
    const resolved = {};
    for (const key of SELECTOR_KEYS) resolved[key] = selectorFor(key, overrides);
    return resolved;
  }

  function sortDocumentOrder(nodes) {
    if (nodes.length < 2) return nodes;
    return nodes.slice().sort((a, b) => {
      if (a === b) return 0;
      if (typeof a.compareDocumentPosition !== "function") return 0;
      const position = a.compareDocumentPosition(b);
      if (position & 4) return -1; // DOCUMENT_POSITION_FOLLOWING
      if (position & 2) return 1; // DOCUMENT_POSITION_PRECEDING
      return 0;
    });
  }

  function safeQueryAll(root, selectors) {
    const out = [];
    if (!root || typeof root.querySelectorAll !== "function" || !selectors || !selectors.length) return out;
    const seen = new Set();
    for (const selector of selectors) {
      let nodes;
      try {
        nodes = root.querySelectorAll(selector);
      } catch (_) {
        continue; // invalid or unsupported selector: fail open
      }
      for (const node of Array.from(nodes)) {
        if (seen.has(node)) continue;
        seen.add(node);
        out.push(node);
      }
    }
    return sortDocumentOrder(out);
  }

  function matchesAny(element, selectors) {
    if (!element || element.nodeType !== 1 || !selectors) return false;
    for (const selector of selectors) {
      try {
        if (element.matches(selector)) return true;
      } catch (_) {
        // fail open
      }
    }
    return false;
  }

  function closestAny(element, selectors, stopAt) {
    let node = element;
    while (node && node !== stopAt) {
      if (node.nodeType === 1 && matchesAny(node, selectors)) return node;
      node = node.parentNode;
    }
    return null;
  }

  function hasExcludedAncestor(element, root, selectors) {
    let node = element.parentNode;
    while (node) {
      if (node.nodeType === 1 && matchesAny(node, selectors)) return true;
      if (node === root) break;
      node = node.parentNode;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Visibility and active-draft selection
  // ---------------------------------------------------------------------------

  function isHiddenElement(element) {
    if (!element || element.nodeType !== 1) return false;
    if (element.hidden) return true;
    if (element.getAttribute("aria-hidden") === "true") return true;
    const style = element.getAttribute("style") || "";
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style)) return true;
    const classes = element.getAttribute("class") || "";
    if (/(?:^|\s)(?:hidden|is-hidden|d-none)(?:\s|$)/.test(classes)) return true;
    try {
      const view = element.ownerDocument && element.ownerDocument.defaultView;
      if (view && typeof view.getComputedStyle === "function") {
        const computed = view.getComputedStyle(element);
        if (computed && (computed.display === "none" || computed.visibility === "hidden")) return true;
      }
    } catch (_) {
      // detached or fake DOM: rely on attributes
    }
    return false;
  }

  function isHiddenDeep(element, stopAt) {
    let node = element;
    while (node && node !== stopAt) {
      if (node.nodeType === 1 && isHiddenElement(node)) return true;
      node = node.parentNode;
    }
    return false;
  }

  function isInlineHidden(element) {
    if (element.hidden) return true;
    const style = element.getAttribute("style") || "";
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style)) return true;
    const classes = element.getAttribute("class") || "";
    return /(?:^|\s)(?:hidden|is-hidden|d-none)(?:\s|$)/.test(classes);
  }

  function hasVisibleContent(element) {
    if (safeText(element).trim()) return true;
    if (!element.querySelector) return false;
    return Boolean(element.querySelector("img, video, audio, math, .katex, canvas, iframe"));
  }

  function pickActiveElement(candidates, activeSelectors, stopAt) {
    const list = dedupeElements(candidates);
    if (!list.length) return null;
    const visible = list.filter((element) => !isHiddenDeep(element, stopAt));
    const pool = visible.length ? visible : list;
    const explicit = pool.filter(
      (element) => matchesAny(element, activeSelectors) || closestAny(element, activeSelectors, stopAt)
    );
    if (explicit.length) return explicit[explicit.length - 1];
    const withContent = pool.filter((element) => hasVisibleContent(element));
    const finalPool = withContent.length ? withContent : pool;
    return finalPool[finalPool.length - 1] || null;
  }

  function uniqueTopmost(elements) {
    const list = dedupeElements(elements);
    return list.filter((element) => !list.some((other) => other !== element && other.contains(element)));
  }

  function deriveDraftContainers(nodes) {
    if (nodes.length < 2) return [];
    let common = nodes[0].parentElement;
    while (common && !nodes.every((node) => common.contains(node))) common = common.parentElement;
    if (!common) return [];
    const containers = [];
    for (const node of nodes) {
      let current = node;
      while (current && current.parentElement !== common) current = current.parentElement;
      if (current && containers.indexOf(current) === -1) containers.push(current);
    }
    return containers.length > 1 ? containers : [];
  }

  function isDeepResearchReportHost(host) {
    if (!host) return false;
    const tag = localName(host);
    if (tag === "deep-research-immersive-panel" || tag === "immersive-panel") return true;
    if (matchesAny(host, ["deep-research-immersive-panel", ".deep-research-immersive-panel", "[data-test-id=\"deep-research-report\"]"])) {
      return true;
    }
    return false;
  }

  function resolveAnswerRoot(host, selectors) {
    // Live Deep Research report: the report body lives in
    // `.presented-response-container` inside `deep-research-immersive-panel`.
    // Selecting that container avoids the panel's toolbar labels and the
    // "Show thinking" scratchpad tail.
    if (isDeepResearchReportHost(host)) {
      const containers = safeQueryAll(host, [
        ".presented-response-container",
        "[data-test-id=\"scroll-container\"] .presented-response-container",
        "presented-response-container",
      ]).filter(
        (element) => element !== host && !isHiddenDeep(element, host) && hasVisibleContent(element)
      );
      if (containers.length) return containers[containers.length - 1];
    }
    const drafts = safeQueryAll(host, selectors.draft).filter(
      (element) =>
        element !== host &&
        !isHiddenDeep(element, host) &&
        !closestAny(element, selectors.thoughts, host) &&
        (safeQueryAll(element, selectors.answerBody).length > 0 ||
          Boolean(element.querySelector("p, pre, ul, ol, table, .katex, img, video, audio")))
    );
    if (drafts.length) {
      return pickActiveElement(drafts, selectors.activeDraft, host) || drafts[drafts.length - 1];
    }

    const bodies = uniqueTopmost(
      safeQueryAll(host, selectors.answerBody).filter(
        (element) =>
          element !== host &&
          !isHiddenDeep(element, host) &&
          !closestAny(element, selectors.thoughts, host)
      )
    );
    if (bodies.length <= 1) return host;

    // Multiple answer bodies are only treated as drafts when the DOM says so
    // (a draft selector or an explicit active marker). Otherwise they are
    // ordinary multi-part answer panels and must all be serialized.
    const containers = deriveDraftContainers(bodies);
    if (containers.length > 1) {
      const looksLikeDrafts = containers.some(
        (element) => matchesAny(element, selectors.draft) || closestAny(element, selectors.draft, host)
      );
      const hasActiveMarker = containers.some(
        (element) => matchesAny(element, selectors.activeDraft) || closestAny(element, selectors.activeDraft, host)
      );
      if (looksLikeDrafts || hasActiveMarker) {
        return pickActiveElement(containers, selectors.activeDraft, host) || containers[containers.length - 1];
      }
      return host;
    }
    return host;
  }

  // ---------------------------------------------------------------------------
  // Citation collection
  // ---------------------------------------------------------------------------

  function readCitationNode(node) {
    const footnoteScope = node.closest ? node.closest("source-footnote") : null;
    const scope = footnoteScope || node;

    let anchor = null;
    if (scope.matches && scope.matches("a[href]")) anchor = scope;
    if (!anchor && scope.querySelector) anchor = scope.querySelector("a[href]");
    if (!anchor && node.closest) anchor = node.closest("a[href]");

    let rawUrl = "";
    let title = "";
    if (anchor) {
      rawUrl = anchor.getAttribute("href") || "";
      title = normalizeWhitespace(safeText(anchor));
    }
    if (!rawUrl && node.getAttribute) {
      rawUrl =
        node.getAttribute("href") ||
        node.getAttribute("data-url") ||
        node.getAttribute("data-source-url") ||
        "";
    }
    if (!title && node.getAttribute) title = normalizeWhitespace(node.getAttribute("aria-label") || "");
    if (!title) title = normalizeWhitespace(safeText(scope));

    let url = sanitizeUrl(rawUrl);
    if (!url) {
      const carriers = [node, scope, ...safeQueryAll(scope, ["[jslog]"])];
      if (node.closest) {
        const button = node.closest("button[jslog]");
        if (button) carriers.push(button);
      }
      for (const carrier of dedupeElements(carriers)) {
        const jslog = carrier.getAttribute && carrier.getAttribute("jslog");
        if (!jslog) continue;
        const decoded = decodeJslogSource(jslog);
        if (decoded && decoded.url) {
          url = decoded.url;
          if (!title) title = decoded.title || "";
          break;
        }
      }
    }

    return { url, title };
  }

  function pickCitationLeaves(nodes) {
    const unique = dedupeElements(nodes);
    return unique.filter((node) => {
      for (const other of unique) {
        if (other === node || !other.contains(node)) continue;
        const descendants = unique.filter(
          (candidate) => candidate !== other && other.contains(candidate)
        ).length;
        if (descendants === 1) return false; // ancestor represents this single citation
      }
      for (const other of unique) {
        if (other === node || !node.contains(other)) continue;
        const descendants = unique.filter(
          (candidate) => candidate !== node && node.contains(candidate)
        ).length;
        if (descendants > 1) return false; // multi-source ancestor: keep the leaves
      }
      return true;
    });
  }

  function rawSourceIndex(node) {
    const holder =
      node.matches && node.matches("[data-turn-source-index]")
        ? node
        : node.querySelector && node.querySelector("[data-turn-source-index]");
    if (!holder) return null;
    const value = parseInt(holder.getAttribute("data-turn-source-index"), 10);
    return Number.isFinite(value) ? value : null;
  }

  function collectCitationNodes(root, selectors, addCitation, markerMap) {
    const candidates = safeQueryAll(root, dedupeStrings([...selectors.footnote, ...selectors.sourceChip]))
      .filter((element) => !hasExcludedAncestor(element, root, [...selectors.thoughts, ...selectors.suggestion]))
      .slice(0, MAX_CITATION_NODES);

    // Two passes: URL-bearing nodes establish the citations (and the
    // turn-source-index mapping), then bare footnote numbers reuse them.
    const withUrl = [];
    const withoutUrl = [];
    for (const node of pickCitationLeaves(candidates)) {
      const source = readCitationNode(node);
      const rawIndex = rawSourceIndex(node);
      if (source.url && sanitizeUrl(source.url)) withUrl.push({ node, source, rawIndex });
      else withoutUrl.push({ node, rawIndex });
    }

    const bySourceIndex = new Map();
    for (const entry of withUrl) {
      const item = addCitation(entry.source.url, entry.source.title);
      markerMap.set(entry.node, item ? `[s${item.index}]` : "");
      if (item && entry.rawIndex != null && !bySourceIndex.has(entry.rawIndex)) {
        bySourceIndex.set(entry.rawIndex, item);
      }
    }
    for (const entry of withoutUrl) {
      const item = entry.rawIndex != null ? bySourceIndex.get(entry.rawIndex) : null;
      markerMap.set(entry.node, item ? `[s${item.index}]` : "");
    }
  }

  function replaceCitationMarkers(markerMap, documentRef) {
    for (const [node, marker] of markerMap) {
      if (!node || !node.parentNode) continue;
      const replacement = documentRef.createTextNode(marker || "");
      node.parentNode.replaceChild(replacement, node);
    }
  }

  function collectAnchorCitations(root, addCitation) {
    for (const anchor of safeQueryAll(root, ["a[href]"])) {
      if (
        anchor.closest &&
        anchor.closest("pre, code, source-footnote, source-inline-chip, sources-carousel-inline")
      ) {
        continue;
      }
      addCitation(anchor.getAttribute("href") || "", normalizeWhitespace(safeText(anchor)));
    }
  }

  function hostHasSourcesPanel(host, selectors) {
    if (!host || typeof host.querySelector !== "function") return false;
    for (const selector of selectors.sourcesPanel) {
      try {
        if (host.querySelector(selector)) return true;
      } catch (_) {
        // fail open
      }
    }
    return false;
  }

  function collectPanelCitations(options, selectors, addCitation, responseHost) {
    const explicit = options.sourcesPanel || options.sourcesHost || null;
    if (!explicit && !options.includeSourcesPanel) return;

    let host = explicit;
    if (typeof host === "string") {
      if (typeof document === "undefined") return;
      try {
        host = document.querySelector(host);
      } catch (_) {
        host = null;
      }
    }
    if (!host) {
      if (!options.includeSourcesPanel) return;
      // Scope to the response host when it carries the sources panel; the
      // whole document is only the fallback, never the first choice.
      if (hostHasSourcesPanel(responseHost, selectors)) host = responseHost;
      else if (typeof document !== "undefined") host = document;
      else return;
    }
    if (!host || typeof host.querySelectorAll !== "function") return;

    const anchors = [];
    for (const panelSelector of selectors.sourcesPanel) {
      if (anchors.length >= MAX_PANEL_ANCHORS) break;
      let panels;
      try {
        panels = host.querySelectorAll(panelSelector);
      } catch (_) {
        continue;
      }
      for (const panel of Array.from(panels)) {
        if (anchors.length >= MAX_PANEL_ANCHORS) break;
        if (panel.matches && panel.matches("a[href]")) anchors.push(panel);
        try {
          for (const anchor of Array.from(panel.querySelectorAll("a[href]"))) {
            if (anchors.length >= MAX_PANEL_ANCHORS) break;
            anchors.push(anchor);
          }
        } catch (_) {
          // fail open
        }
      }
    }
    for (const anchor of dedupeElements(anchors)) {
      addCitation(anchor.getAttribute("href") || "", normalizeWhitespace(safeText(anchor)));
    }
  }

  // ---------------------------------------------------------------------------
  // Media metadata (never bytes, never network)
  // ---------------------------------------------------------------------------

  function pickImageUrl(image) {
    const candidates = [];
    for (const value of [
      image.currentSrc,
      image.getAttribute("src"),
      image.getAttribute("data-src"),
      image.getAttribute("data-full-src"),
      image.getAttribute("data-original"),
      image.getAttribute("data-lazy-src"),
    ]) {
      if (value) candidates.push(String(value).trim());
    }
    for (const attribute of ["srcset", "data-srcset"]) {
      const srcset = image.getAttribute(attribute);
      if (!srcset) continue;
      for (const part of srcset.split(",")) {
        const url = part.trim().split(/\s+/)[0];
        if (url) candidates.push(url);
      }
    }
    const https = candidates.find((url) => /^https?:/i.test(url));
    if (https) return https; // prefer the stable full-size URL over a preview blob
    const blob = candidates.find((url) => /^blob:/i.test(url));
    return blob || "";
  }

  function isDecorativeImage(image, width, height) {
    const classes = (image.getAttribute("class") || "").toLowerCase();
    if (/(?:^|\s)(?:icon|avatar|logo|emoji|favicon)(?:\s|$)/.test(classes)) return true;
    if (image.closest && image.closest("mat-icon, .icon, .avatar, .logo, [class*=\"favicon\"]")) return true;
    if (/^data:image\/svg/i.test(image.getAttribute("src") || "")) return true;
    if (!image.getAttribute("alt") && width && height && width <= 32 && height <= 32) return true;
    return false;
  }

  // A direct download button must carry a strict download label (or the known
  // generated-image test id): "Download app"/"Download Gemini" in the same
  // container must never be paired with generated media. Disabled and hidden
  // controls are skipped in favor of the next rung.
  function isUsableMediaControl(element, selector, kind) {
    if (!element || element.nodeType !== 1) return false;
    if (element.disabled === true) return false;
    if (element.getAttribute && element.getAttribute("aria-disabled") === "true") return false;
    if (isHiddenDeep(element, null)) return false;
    if (kind === "menu") return true;
    if (/download-generated-image-button/i.test(String(selector || ""))) return true;
    const aria = normalizeWhitespace(element.getAttribute ? element.getAttribute("aria-label") || "" : "");
    const text = normalizeWhitespace(safeText(element));
    const label = aria || text;
    if (!label) return false;
    return /^download(?:\s+(?:full\s+size\s+)?(?:image|video|audio))?$/i.test(label);
  }

  // A download/menu control for one media element. The media's own container
  // is searched first; the answer root only when it holds exactly one media
  // element, so image 1 can never be paired with image 2's button.
  function findMediaControl(element, root, selectors, mediaCount) {
    // Walk every ancestor media container (live: div.image-container then
    // single-image.generated-image) so the near-image More options control is
    // found even when it sits outside the inner image wrapper, before falling
    // back to the answer root / bottom toolbar menu.
    const scopes = [];
    let ancestor = element;
    while (ancestor && ancestor !== root) {
      if (ancestor.nodeType === 1 && matchesAny(ancestor, selectors.mediaContainer)) {
        if (scopes.indexOf(ancestor) === -1) scopes.push(ancestor);
      }
      ancestor = ancestor.parentNode;
    }
    if (root && matchesAny(root, selectors.mediaContainer) && scopes.indexOf(root) === -1) scopes.push(root);
    if (mediaCount <= 1 && root && scopes.indexOf(root) === -1) scopes.push(root);
    const resolveControl = (found) => {
      if (!found) return null;
      if (typeof found.closest === "function") {
        try {
          const button = found.closest('button, [role="button"]');
          if (button) return button;
        } catch (_) {
          // A hostile selector engine: use the found element.
        }
      }
      return found;
    };
    for (const scope of scopes) {
      if (!scope || typeof scope.querySelector !== "function") continue;
      for (const selector of selectors.downloadButton) {
        for (const raw of safeQueryAll(scope, [selector])) {
          const found = resolveControl(raw);
          if (found && isUsableMediaControl(found, selector, "button")) {
            return { element: found, kind: "button", selector };
          }
        }
      }
      const menuSelectors = selectors.mediaMenuButton || [];
      for (const selector of menuSelectors) {
        for (const raw of safeQueryAll(scope, [selector])) {
          const found = resolveControl(raw);
          if (found && isUsableMediaControl(found, selector, "menu")) {
            return { element: found, kind: "menu", selector };
          }
        }
      }
    }
    return null;
  }

  function imageEntry(image) {
    const url = pickImageUrl(image);
    if (!url || /^data:/i.test(url)) return null;
    if (!/^(?:https?:|blob:)/i.test(url)) return null;

    const width = naturalDimension(image, "width") || intAttr(image, "width");
    const height = naturalDimension(image, "height") || intAttr(image, "height");
    if (isDecorativeImage(image, width, height)) return null;
    if (width && height && width <= 32 && height <= 32) return null;

    return {
      kind: "image",
      url,
      alt: normalizeWhitespace(image.getAttribute("alt") || ""),
      width,
      height,
    };
  }

  function pickPlaybackUrl(element) {
    const candidates = [element.currentSrc, element.getAttribute("src")];
    for (const source of safeQueryAll(element, ["source[src]"])) candidates.push(source.getAttribute("src"));
    for (const value of candidates) {
      const url = normalizeMediaUrl(value);
      if (url) return url;
    }
    return "";
  }

  function playbackEntry(element, kind) {
    const url = pickPlaybackUrl(element);
    if (!url) return null;
    const width = kind === "video" ? element.videoWidth || intAttr(element, "width") : intAttr(element, "width");
    const height = kind === "video" ? element.videoHeight || intAttr(element, "height") : intAttr(element, "height");
    return {
      kind,
      url,
      alt: normalizeWhitespace(element.getAttribute("title") || element.getAttribute("aria-label") || ""),
      width,
      height,
    };
  }

  function collectMedia(root, options, selectors) {
    const items = [];
    const handles = [];
    const includeHandles = options.includeMediaHandles === true;
    if (options.includeMedia === false) return { items, handles };

    const accepted = [];
    const seen = new Set();
    const add = (entry, element) => {
      if (!entry || !entry.url || items.length >= MAX_MEDIA) return;
      const url = String(entry.url);
      if (url.length > MAX_MEDIA_URL_LENGTH) return;
      const key = entry.kind + "\u0000" + url;
      if (seen.has(key)) return;
      seen.add(key);
      const item = {
        ...entry,
        url,
        alt: String(entry.alt || "").slice(0, MAX_MEDIA_LABEL_LENGTH),
      };
      items.push(item);
      accepted.push({ item, element });
    };
    const excluded = (element) => {
      let node = element;
      while (node) {
        if (node.nodeType === 1 && matchesAny(node, selectors.thoughts)) return true;
        if (node === root) break;
        node = node.parentNode;
      }
      return false;
    };

    // One image scan, not two: the media ladders only ever match img elements.
    for (const image of safeQueryAll(root, dedupeStrings(["img", ...selectors.mediaImage]))) {
      if (items.length >= MAX_MEDIA) break;
      if (excluded(image)) continue;
      add(imageEntry(image), image);
    }
    for (const video of safeQueryAll(root, selectors.mediaVideo)) {
      if (items.length >= MAX_MEDIA) break;
      if (excluded(video)) continue;
      add(playbackEntry(video, "video"), video);
    }
    for (const audio of safeQueryAll(root, selectors.mediaAudio)) {
      if (items.length >= MAX_MEDIA) break;
      if (excluded(audio)) continue;
      add(playbackEntry(audio, "audio"), audio);
    }

    // Controls are resolved after the full list is known (the count decides
    // whether the answer root may be searched). Handles carry live elements and
    // are only built on request; they never enter the returned result.
    for (const record of accepted) {
      const control = findMediaControl(record.element, root, selectors, accepted.length);
      if (control && control.kind === "button") record.item.downloadSelector = control.selector;
      if (includeHandles) {
        handles.push({
          url: record.item.url,
          kind: record.item.kind,
          element: record.element,
          control,
        });
      }
    }
    return { items, handles };
  }

  // ---------------------------------------------------------------------------
  // Clone cleanup
  // ---------------------------------------------------------------------------

  function removeAll(root, selectors) {
    for (const element of safeQueryAll(root, selectors)) {
      if (element === root || !element.parentNode) continue;
      try {
        if (root.contains && !root.contains(element)) continue;
      } catch (_) {
        // keep going
      }
      element.parentNode.removeChild(element);
    }
  }

  // A broad [class*="code-header"] selector can match a wrapper that holds the
  // code itself. Never remove an element that contains the actual pre block.
  function removeCodeHeaders(root, selectors) {
    for (const element of safeQueryAll(root, selectors)) {
      if (element === root || !element.parentNode) continue;
      if (element.querySelector && element.querySelector("pre")) continue;
      element.parentNode.removeChild(element);
    }
  }

  function normalizeLanguage(value) {
    return String(value || "")
      .trim()
      .replace(/^language-/i, "")
      .replace(/[`\s]/g, "")
      .slice(0, 40);
  }

  function detectCodeLanguage(pre, code) {
    for (const element of [code, pre]) {
      if (!element || !element.getAttribute) continue;
      for (const attribute of ["data-code-language", "data-language", "lang"]) {
        const value = element.getAttribute(attribute);
        if (value) return normalizeLanguage(value);
      }
      const classes = element.getAttribute("class") || "";
      const classMatch = classes.match(/(?:^|\s)(?:language|lang)-([A-Za-z0-9_+#.-]+)/);
      if (classMatch) return normalizeLanguage(classMatch[1]);
    }

    // Scope the label lookup to this code block's own wrapper, never to a
    // shared answer container that holds several code blocks.
    let wrapper =
      (pre.closest && pre.closest(".code-block, code-block, .code-container, .code-block-container, [data-test-id*=\"code-block\"]")) ||
      pre.parentElement;
    if (wrapper && wrapper !== pre && wrapper.querySelectorAll && wrapper.querySelectorAll("pre").length > 1) {
      wrapper = pre.parentElement; // shared container: fall back to the immediate parent
    }
    if (wrapper) {
      const label = wrapper.querySelector(
        ".code-block-label, [class*=\"code-block-label\"], .code-label, .code-block-title, [class*=\"language-label\"]"
      );
      if (label) {
        const text = normalizeWhitespace(safeText(label));
        if (text) return normalizeLanguage(text.split(/\s+/)[0]);
      }
    }
    return "";
  }

  function annotateCodeLanguages(root) {
    for (const pre of safeQueryAll(root, ["pre"])) {
      if (pre.getAttribute("data-code-language")) continue;
      const language = detectCodeLanguage(pre, pre.querySelector("code") || pre);
      if (language) pre.setAttribute("data-code-language", language);
    }
  }

  function collectMarkers(node) {
    const markers = [];
    const walk = (current) => {
      if (!current) return;
      if (current.nodeType === 3) {
        const found = (current.nodeValue || "").match(/\[s\d+\]/g);
        if (found) markers.push(...found);
        return;
      }
      if (current.nodeType !== 1) return;
      for (let child = current.firstChild; child; child = child.nextSibling) walk(child);
    };
    walk(node);
    return markers;
  }

  // Source UI is replaced by its "[sN]" markers rather than deleted, so an
  // inline marker survives at the chip's position in the answer.
  function stripSourceUi(root, documentRef) {
    const sourceSelectors = [
      "source-footnote",
      "source-inline-chip",
      "sources-carousel-inline",
      "sources-carousel",
    ];
    for (const container of safeQueryAll(root, sourceSelectors)) {
      if (!container.parentNode) continue;
      if (root.contains && !root.contains(container)) continue;
      const markers = collectMarkers(container);
      container.parentNode.replaceChild(documentRef.createTextNode(markers.join("")), container);
    }
  }

  // If a marker ended up inside UI that is about to be deleted, move the marker
  // in front of that UI first.
  function hoistMarkers(root, selectors, documentRef) {
    const elements = uniqueTopmost(safeQueryAll(root, selectors));
    for (const element of elements) {
      if (!element.parentNode) continue;
      if (root.contains && !root.contains(element)) continue;
      const markers = collectMarkers(element);
      if (!markers.length) continue;
      element.parentNode.insertBefore(documentRef.createTextNode(markers.join("")), element);
    }
  }

  function cleanClone(root, selectors, documentRef) {
    annotateCodeLanguages(root);

    removeAll(root, selectors.thoughts);
    removeAll(root, selectors.footer);
    removeAll(root, selectors.suggestion);
    // Processing UI (Deep Research / media status cards) is not report prose.
    removeAll(root, [
      "gem-processing-card",
      ".processing-card",
      "[data-test-id*=\"processing-card\"]",
    ]);
    removeCodeHeaders(root, selectors.codeHeader);
    removeAll(root, selectors.tableFooter);

    const removableUi = dedupeStrings([
      ...selectors.srOnly,
      ...selectors.matIcon,
      "button",
      "[role=\"button\"]",
      "input",
      "textarea",
      "select",
      "script",
      "style",
      "noscript",
      "template",
      "svg",
    ]);
    hoistMarkers(root, removableUi, documentRef);
    removeAll(root, removableUi);
    stripSourceUi(root, documentRef);

    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element === root) continue;
      if (root.contains && !root.contains(element)) continue;
      if (!isInlineHidden(element)) continue;
      // Keep any citation marker that lived inside the hidden UI.
      const markers = collectMarkers(element);
      element.parentNode.replaceChild(documentRef.createTextNode(markers.join("")), element);
    }
  }

  // ---------------------------------------------------------------------------
  // Markdown serializer
  // ---------------------------------------------------------------------------

  function serializeMarkdown(root, selectors) {
    const context = { selectors };
    return cleanupMarkdown(serializeChildren(root, context, { listIndent: 0 }));
  }

  function serializeChildren(node, context, state) {
    let out = "";
    for (let child = node.firstChild; child; child = child.nextSibling) {
      out += serializeNode(child, context, state);
    }
    return out;
  }

  function serializeNode(node, context, state) {
    if (!node) return "";
    if (node.nodeType === 3) {
      if (state.inCode) return node.nodeValue || "";
      return (node.nodeValue || "").replace(/\u00a0/g, " ").replace(/[\t\r\n ]+/g, " ");
    }
    if (node.nodeType === 1) return serializeElement(node, context, state);
    if (node.nodeType === 11) return serializeChildren(node, context, state);
    return "";
  }

  function blockWrap(content) {
    const trimmed = String(content || "").replace(/^\n+|\n+$/g, "");
    return trimmed ? `\n\n${trimmed}\n\n` : "";
  }

  function serializeMath(element) {
    const tag = localName(element);
    if (tag === "annotation") {
      const encoding = element.getAttribute("encoding") || "";
      return /tex/i.test(encoding) ? element.textContent || "" : "";
    }

    const classes = element.classList;
    const looksKatex = Boolean(
      classes &&
        (classes.contains("katex") ||
          classes.contains("katex-display") ||
          classes.contains("katex-mathml") ||
          classes.contains("katex-html"))
    );
    const dataMath = element.getAttribute ? element.getAttribute("data-math") : null;
    const isMathTag = tag === "math";
    if (!looksKatex && dataMath == null && !isMathTag) return null;

    // Never read KaTeX's visual HTML; the TeX lives in the MathML annotation.
    if (classes && classes.contains("katex-html")) return "";

    let tex = dataMath;
    if (tex == null && element.querySelector) {
      // annotation[encoding="application/x-tex"] is the canonical TeX source;
      // accept encoding case/spelling variants.
      for (const annotation of Array.from(element.querySelectorAll("annotation"))) {
        if (!/tex/i.test(annotation.getAttribute("encoding") || "")) continue;
        tex = annotation.textContent;
        break;
      }
    }
    if (tex == null && element.querySelector) {
      const holder = element.querySelector("[data-math]");
      if (holder) tex = holder.getAttribute("data-math");
    }
    if (tex == null) return looksKatex ? "" : null;

    tex = String(tex).replace(/\u00a0/g, " ").trim();
    if (!tex) return "";

    const display = Boolean(
      (classes && (classes.contains("katex-display") || (element.closest && element.closest(".katex-display")))) ||
        (element.getAttribute &&
          (element.getAttribute("data-math-display") === "true" || element.getAttribute("display") === "block"))
    );
    return display ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
  }

  function serializeInlineCode(value) {
    const raw = String(value == null ? "" : value).replace(/\n/g, " ");
    if (!raw) return "";
    const runs = raw.match(/`+/g) || [];
    const fenceLength = Math.max(1, ...runs.map((run) => run.length + 1));
    const fence = "`".repeat(fenceLength);
    const pad = /^`|`$/.test(raw) ? " " : "";
    return fence + pad + raw + pad + fence;
  }

  function serializePre(element) {
    const code = element.querySelector("code") || element;
    let text = code.textContent || "";
    text = text.replace(/\r\n?/g, "\n").replace(/^\n/, "").replace(/\n$/, "");
    const language = detectCodeLanguage(element, code);
    const runs = text.match(/`{3,}/g) || [];
    const fenceLength = Math.max(3, ...runs.map((run) => run.length + 1));
    const fence = "`".repeat(fenceLength);
    const info = language ? language.replace(/[`\s]/g, "") : "";
    return `\n\n${fence}${info}\n${text}\n${fence}\n\n`;
  }

  function serializeList(list, context, state) {
    const ordered = localName(list) === "ol";
    let counter = parseInt(list.getAttribute("start") || "1", 10);
    if (!Number.isFinite(counter)) counter = 1;

    const baseIndent = state.listIndent || 0;
    const lines = [];

    for (let child = list.firstElementChild; child; child = child.nextElementSibling) {
      if (localName(child) !== "li") continue;
      const marker = ordered ? `${counter++}. ` : "- ";
      const pad = " ".repeat(baseIndent);
      const itemIndent = baseIndent + marker.length;

      let content = "";
      const nested = [];
      for (let node = child.firstChild; node; node = node.nextSibling) {
        const tag = localName(node);
        if (tag === "ul" || tag === "ol") nested.push(node);
        else content += serializeNode(node, context, { ...state, inListItem: true });
      }

      content = content.replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "").replace(/[ \t]+$/gm, "");
      const contentLines = content ? content.split("\n") : [""];
      lines.push(pad + marker + (contentLines.shift() || "").trimStart());
      for (const line of contentLines) {
        if (!line.trim()) {
          lines.push("");
          continue;
        }
        // Keep the line's own leading whitespace: it may be code indentation.
        lines.push(" ".repeat(itemIndent) + line);
      }

      for (const sublist of nested) {
        const subMarkdown = serializeList(sublist, context, { ...state, listIndent: itemIndent })
          .replace(/^\n+|\n+$/g, "");
        if (subMarkdown) lines.push(...subMarkdown.split("\n"));
      }
    }

    if (!lines.length) return "";
    return `\n\n${lines.join("\n")}\n\n`;
  }

  function serializeTableCell(cell, context, state) {
    let markdown = serializeChildren(cell, context, { ...state, inTable: true });
    markdown = markdown
      .replace(/\r?\n+/g, "<br>")
      .replace(/\|/g, "\\|")
      .replace(/(?:<br>)+/g, "<br>")
      .trim();
    return markdown;
  }

  function cellAlignment(cell) {
    if (!cell || !cell.getAttribute) return "";
    const align = (cell.getAttribute("align") || "").toLowerCase();
    if (align === "left" || align === "right" || align === "center") return align;
    const style = cell.getAttribute("style") || "";
    const match = /text-align\s*:\s*(left|right|center)/i.exec(style);
    return match ? match[1].toLowerCase() : "";
  }

  function serializeTable(element, context, state) {
    let table = element;
    if (localName(element) !== "table") {
      table = element.querySelector("table");
      if (!table) return serializeChildren(element, context, state);
    }

    const rows = [];
    const alignments = [];
    const rowElements = table.rows
      ? Array.from(table.rows)
      : Array.from(table.querySelectorAll("tr")).filter((row) => row.closest("table") === table);
    for (const row of rowElements) {
      if (row.closest("tfoot")) continue;
      if (row.closest(".table-footer, [data-test-id=\"table-footer\"]")) continue;
      const cells = Array.from(row.children).filter((cell) => /^(th|td)$/i.test(localName(cell)));
      if (!cells.length) continue;
      rows.push(cells.map((cell) => serializeTableCell(cell, context, state)));
      if (!alignments.length) alignments.push(...cells.map(cellAlignment));
    }

    if (!rows.length) return "";
    const width = Math.max(...rows.map((row) => row.length));
    const padRow = (row) => {
      const copy = row.slice();
      while (copy.length < width) copy.push("");
      return copy;
    };

    const header = padRow(rows[0]);
    const separator = [];
    for (let i = 0; i < width; i += 1) {
      const align = alignments[i] || "";
      separator.push(align === "center" ? ":---:" : align === "right" ? "---:" : align === "left" ? ":---" : "---");
    }

    const lines = [`| ${header.join(" | ")} |`, `| ${separator.join(" | ")} |`];
    for (const row of rows.slice(1)) lines.push(`| ${padRow(row).join(" | ")} |`);
    return `\n\n${lines.join("\n")}\n\n`;
  }

  function serializeAnchor(element, context, state) {
    const href = element.getAttribute("href") || "";
    const content = serializeChildren(element, context, state).trim();
    const url = sanitizeUrl(href);
    if (!url) return content;
    if (!content) return url;
    const text = content.replace(/\]/g, "\\]");
    const target = /[\s()<>]/.test(url) ? `<${url.replace(/>/g, "%3E")}>` : url;
    return `[${text}](${target})`;
  }

  function serializeImage(element) {
    const src = pickImageUrl(element);
    if (!src || /^data:/i.test(src)) return "";
    const width = naturalDimension(element, "width") || intAttr(element, "width");
    const height = naturalDimension(element, "height") || intAttr(element, "height");
    if (isDecorativeImage(element, width, height)) return "";
    const alt = (element.getAttribute("alt") || "").replace(/[\[\]]/g, " ");
    return `![${alt}](${src})`;
  }

  function serializeElement(element, context, state) {
    const tag = localName(element);
    const selectors = context.selectors;

    // Math first: never descend into KaTeX's rendered HTML.
    const math = serializeMath(element);
    if (math !== null) return math;

    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return "";
    if (tag === "button" || tag === "input" || tag === "textarea" || tag === "select" || tag === "option") return "";
    if (tag === "mat-icon" || tag === "svg") return "";
    if (
      matchesAny(element, selectors.thoughts) ||
      matchesAny(element, selectors.footer) ||
      matchesAny(element, selectors.suggestion) ||
      matchesAny(element, selectors.srOnly) ||
      matchesAny(element, selectors.matIcon) ||
      matchesAny(element, selectors.codeHeader)
    ) {
      return "";
    }
    if (element.getAttribute && element.getAttribute("role") === "button") return "";

    if (tag === "pre") return serializePre(element);
    if (tag === "code") {
      if (state.inCode) return element.textContent || "";
      return serializeInlineCode(element.textContent || "");
    }

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const content = serializeChildren(element, context, state).replace(/\s+/g, " ").trim();
      return content ? `\n\n${"#".repeat(level)} ${content}\n\n` : "";
    }
    if (tag === "p") return blockWrap(serializeChildren(element, context, state));
    if (tag === "ul" || tag === "ol") return serializeList(element, context, state);
    if (tag === "blockquote") {
      const content = serializeChildren(element, context, state).replace(/^\n+|\n+$/g, "");
      if (!content) return "";
      const quoted = content
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    }
    if (tag === "table" || matchesAny(element, selectors.tableContent)) {
      return serializeTable(element, context, state);
    }
    if (tag === "hr") return "\n\n---\n\n";
    if (tag === "br") return "\n";
    if (tag === "a") return serializeAnchor(element, context, state);
    if (tag === "img") return serializeImage(element);
    if (tag === "video" || tag === "audio") {
      const url = pickPlaybackUrl(element);
      return url ? `\n\n[${tag}](${url})\n\n` : "";
    }
    if (tag === "figcaption") {
      const content = serializeChildren(element, context, state).trim();
      return content ? `\n\n*${content}*\n\n` : "";
    }
    if (tag === "summary") {
      const content = serializeChildren(element, context, state).trim();
      return content ? `**${content}**\n\n` : "";
    }
    if (tag === "dt") {
      const content = serializeChildren(element, context, state).trim();
      return content ? `**${content}**\n` : "";
    }
    if (tag === "dd") {
      const content = serializeChildren(element, context, state).trim();
      return content ? `: ${content}\n` : "";
    }
    if (tag === "iframe" || tag === "canvas") return "";

    const content = serializeChildren(element, context, state);
    if (BLOCK_CONTAINERS.has(tag)) return blockWrap(content);
    return content;
  }

  function openingFence(line) {
    const match = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) return "";
    const fence = match[2];
    if (fence[0] === "`" && match[3].indexOf("`") !== -1) return "";
    return fence;
  }

  function isClosingFence(line, fence) {
    const trimmed = line.trim();
    if (trimmed.length < fence.length) return false;
    for (const character of trimmed) {
      if (character !== fence[0]) return false;
    }
    return true;
  }

  function cleanupMarkdown(markdown) {
    const lines = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let fence = "";
    for (const raw of lines) {
      const line = raw.replace(/[ \t]+$/g, "");
      if (fence) {
        out.push(raw);
        if (isClosingFence(line, fence)) fence = "";
        continue;
      }
      const opener = openingFence(line);
      if (opener) {
        fence = opener;
        out.push(line);
        continue;
      }
      if (!line.trim()) {
        if (out.length && out[out.length - 1] !== "") out.push("");
        continue;
      }
      out.push(line);
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    while (out.length && out[0] === "") out.shift();
    return out.join("\n");
  }

  // ---------------------------------------------------------------------------
  // Plain text and byte caps
  // ---------------------------------------------------------------------------

  function toPlainText(markdown) {
    const source = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
    const codeBlocks = [];
    let text = source.replace(
      /(^|\n)(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\2[ \t]*(?=\n|$)/g,
      (match, lead, fence, body) => {
        const token = "\u0000CODE" + codeBlocks.length + "\u0000";
        codeBlocks.push(body);
        return lead + token;
      }
    );

    text = text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/^#{1,6}[ \t]+/gm, "")
      .replace(/^[ \t]*>[ \t]?/gm, "")
      .replace(/^[ \t]*([-*+]|\d+[.)])[ \t]+/gm, "")
      .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/(\*|_)([^*_\n]+)\1/g, "$2")
      .replace(/`+([^`]+)`+/g, "$1")
      .replace(/^\s*([-*_])(?:\s*\1){2,}\s*$/gm, "")
      .replace(/\|/g, " ")
      .replace(/[ \t]+$/gm, "")
      .replace(/^[ \t]+/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    // Restore code after the prose cleanup so code indentation stays intact.
    return text.replace(/\u0000CODE(\d+)\u0000/g, (match, index) => codeBlocks[Number(index)] || "");
  }

  function manualUtf8Length(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
        } else {
          bytes += 3;
        }
      } else bytes += 3;
    }
    return bytes;
  }

  function utf8ByteLength(value) {
    const text = String(value == null ? "" : value);
    if (typeof TextEncoder === "function") {
      try {
        return new TextEncoder().encode(text).length;
      } catch (_) {
        // fall through
      }
    }
    if (typeof Blob === "function") {
      try {
        return new Blob([text]).size;
      } catch (_) {
        // fall through
      }
    }
    return manualUtf8Length(text);
  }

  function truncateToBytes(value, maxBytes) {
    const source = String(value == null ? "" : value);
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return { text: source, truncated: false };
    if (utf8ByteLength(source) <= maxBytes) return { text: source, truncated: false };

    let bytes = 0;
    let index = 0;
    while (index < source.length) {
      const code = source.charCodeAt(index);
      let size = 3;
      let step = 1;
      if (code < 0x80) size = 1;
      else if (code < 0x800) size = 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < source.length) {
        const next = source.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          size = 4;
          step = 2;
        }
      }
      if (bytes + size > maxBytes) break;
      bytes += size;
      index += step;
    }
    return { text: source.slice(0, index).trimEnd(), truncated: true };
  }

  // Omitted or non-numeric maxBytes falls back to the default cap; an explicit
  // non-positive (or Infinity) value is the documented opt-out.
  function resolveMaxBytes(value) {
    if (value == null) return DEFAULT_MAX_BYTES;
    const bytes = Number(value);
    return Number.isNaN(bytes) ? DEFAULT_MAX_BYTES : bytes;
  }

  // ---------------------------------------------------------------------------
  // Public entry point
  // ---------------------------------------------------------------------------

  function clampCitations(value) {
    const count = Number(value);
    if (!Number.isFinite(count)) return MAX_CITATIONS;
    return Math.max(0, Math.min(MAX_CITATIONS, Math.floor(count)));
  }

  function clampTitle(value) {
    const title = normalizeWhitespace(value || "");
    return title.length > MAX_TITLE_LENGTH ? title.slice(0, MAX_TITLE_LENGTH).trimEnd() : title;
  }

  function emptyResult() {
    return {
      markdown: "",
      text: "",
      citations: [],
      media: [],
      thoughtsExcluded: true,
      truncated: false,
    };
  }

  // Cleaned report/answer text through the same clone cleanup used by
  // extractAnswer (drops thoughts/scratchpads, toolbars, processing UI and
  // hidden/source UI) so length and fingerprint track real prose only.
  function cleanedText(responseHost, opts = {}) {
    const options = opts && typeof opts === "object" ? opts : {};
    if (!responseHost || typeof responseHost.querySelectorAll !== "function") return "";
    const selectors = resolveSelectors(options.selectors);
    const root = resolveAnswerRoot(responseHost, selectors);
    let clone;
    try {
      clone = root.cloneNode(true);
    } catch (_) {
      clone = null;
    }
    if (!clone || clone === root) return "";
    const documentRef =
      (clone.ownerDocument) || (root.ownerDocument) || (typeof document !== "undefined" ? document : null);
    if (!documentRef || typeof documentRef.createTextNode !== "function") return "";
    cleanClone(clone, selectors, documentRef);
    return normalizeWhitespace(safeText(clone));
  }

  function extractAnswer(responseHost, opts = {}) {
    const options = opts && typeof opts === "object" ? opts : {};
    if (!responseHost || typeof responseHost.querySelectorAll !== "function") return emptyResult();

    const selectors = resolveSelectors(options.selectors);
    const root = resolveAnswerRoot(responseHost, selectors);

    let clone;
    try {
      clone = root.cloneNode(true);
    } catch (_) {
      clone = null;
    }
    if (!clone || clone === root) return emptyResult();

    const documentRef =
      (clone.ownerDocument) || (root.ownerDocument) || (typeof document !== "undefined" ? document : null);
    if (!documentRef || typeof documentRef.createTextNode !== "function") return emptyResult();

    const citations = [];
    const byUrl = new Map();
    const maxCitations = clampCitations(options.maxCitations);

    const addCitation = (rawUrl, rawTitle) => {
      const url = sanitizeUrl(rawUrl, options);
      if (!url) return null;
      const existing = byUrl.get(url);
      if (existing) return existing;
      if (citations.length >= maxCitations) return null;
      const domain = citationDomain(url);
      const title = clampTitle(rawTitle) || domain || url;
      const item = { title, url, domain, index: citations.length + 1 };
      citations.push(item);
      byUrl.set(url, item);
      return item;
    };

    const markerMap = new Map();
    collectCitationNodes(clone, selectors, addCitation, markerMap);
    replaceCitationMarkers(markerMap, documentRef);

    cleanClone(clone, selectors, documentRef);

    collectAnchorCitations(clone, addCitation);
    collectPanelCitations(options, selectors, addCitation, responseHost);

    const markdown = serializeMarkdown(clone, selectors);
    const collected = collectMedia(root, options, selectors);
    const capped = truncateToBytes(markdown, resolveMaxBytes(options.maxBytes));

    const result = {
      markdown: capped.text,
      text: toPlainText(capped.text),
      citations,
      media: collected.items,
      thoughtsExcluded: true,
      truncated: capped.truncated,
    };
    if (options.includeMediaHandles === true) result.mediaHandles = collected.handles;
    return result;
  }

  globalThis.GeminiAdviceExtract = Object.freeze({
    extractAnswer,
    cleanedText,
    toPlainText,
    normalizeWhitespace,
  });
})();
