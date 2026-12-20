/*
 * Gemini /app runtime selectors and DOM helpers.
 *
 * Classic content-script IIFE: no imports, no exports. Loads before the driver
 * scripts and exposes `globalThis.GeminiAdviceSelectors`.
 *
 * Covers the two live frontends documented in
 * plans/0001-gemini-advice-extension.md:
 * - Angular: model-response / user-query / message-content / rich-textarea + Quill
 * - React:   [data-chat-scrollport] article / section[data-test-id] / Lexical
 * plus a generic contenteditable fallback.
 *
 * Everything is defensive: a missing document, a missing element, an invalid
 * selector or an environment without layout must never throw. Account identity
 * is never read; account/login controls are checked for presence only.
 */
(function () {
  'use strict';

  const VERSION = 1;

  // ---------------------------------------------------------------------------
  // Generic DOM helpers
  // ---------------------------------------------------------------------------

  function isElement(node) {
    return !!node && typeof node === 'object' && node.nodeType === 1 && typeof node.querySelectorAll === 'function';
  }

  function resolveDoc(doc) {
    if (doc && typeof doc.querySelectorAll === 'function') return doc;
    if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') return document;
    return null;
  }

  function queryAll(root, selectors) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const selector = list[i];
      if (typeof selector !== 'string' || selector.length === 0) continue;
      let nodes;
      try {
        nodes = root.querySelectorAll(selector);
      } catch (_) {
        continue;
      }
      if (!nodes) continue;
      for (let j = 0; j < nodes.length; j++) {
        const node = nodes[j];
        if (node && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
    }
    return out;
  }

  function queryFirst(root, selectors) {
    if (!root || typeof root.querySelector !== 'function') return null;
    const list = Array.isArray(selectors) ? selectors : [selectors];
    for (let i = 0; i < list.length; i++) {
      const selector = list[i];
      if (typeof selector !== 'string' || selector.length === 0) continue;
      try {
        const node = root.querySelector(selector);
        if (node) return node;
      } catch (_) {
        // Invalid selector for this engine: try the next fallback.
      }
    }
    return null;
  }

  function dedupe(nodes) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
    }
    return out;
  }

  function sortDocumentOrder(nodes) {
    return nodes.slice().sort(function (a, b) {
      if (a === b) return 0;
      if (!a || !b || typeof a.compareDocumentPosition !== 'function') return 0;
      const position = a.compareDocumentPosition(b);
      if (position & 4) return -1; // DOCUMENT_POSITION_FOLLOWING
      if (position & 2) return 1; // DOCUMENT_POSITION_PRECEDING
      return 0;
    });
  }

  function matchesSelector(el, selector) {
    if (!isElement(el) || typeof selector !== 'string' || !selector) return false;
    try {
      return typeof el.matches === 'function' && el.matches(selector);
    } catch (_) {
      return false;
    }
  }

  function closestSafe(el, selector) {
    if (!isElement(el) || typeof el.closest !== 'function') return null;
    try {
      return el.closest(selector);
    } catch (_) {
      return null;
    }
  }

  function classListContains(el, name) {
    if (!isElement(el)) return false;
    if (el.classList && typeof el.classList.contains === 'function') return el.classList.contains(name);
    const className = typeof el.className === 'string' ? el.className : '';
    return (' ' + className + ' ').indexOf(' ' + name + ' ') !== -1;
  }

  function normalizeText(value, maxLength) {
    let text = value == null ? '' : String(value);
    text = text.replace(/\s+/g, ' ').trim();
    if (typeof maxLength === 'number' && maxLength >= 0 && text.length > maxLength) text = text.slice(0, maxLength);
    return text;
  }

  function readText(el, maxLength) {
    if (!el) return '';
    try {
      return normalizeText(el.textContent, maxLength);
    } catch (_) {
      return '';
    }
  }

  function attrOf(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    try {
      return el.getAttribute(name);
    } catch (_) {
      return null;
    }
  }

  // Inline style lookup for DOM implementations without getComputedStyle
  // (unit-test fakes). Returns the last declaration of `property`, or null.
  function inlineStyleValue(el, property) {
    if (!isElement(el) || typeof el.getAttribute !== 'function') return null;
    let style = '';
    try {
      style = el.getAttribute('style') || '';
    } catch (_) {
      return null;
    }
    if (!style) return null;
    const declarations = String(style).split(';');
    let value = null;
    for (let i = 0; i < declarations.length; i++) {
      const declaration = declarations[i];
      const colon = declaration.indexOf(':');
      if (colon === -1) continue;
      const name = declaration.slice(0, colon).trim().toLowerCase();
      if (name !== property) continue;
      value = declaration.slice(colon + 1).replace(/\s*!\s*important\s*$/i, '').trim().toLowerCase();
    }
    return value;
  }

  function attributeHides(el) {
    if (!isElement(el)) return false;
    try {
      if (el.hidden === true) return true;
      if (typeof el.hasAttribute === 'function') {
        if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return true;
        if (el.getAttribute('aria-hidden') === 'true') return true;
      }
    } catch (_) {
      // Attribute reads are best effort.
    }
    return false;
  }

  // The element plus every ancestor, crossing shadow roots through their
  // hosts. Stops at the document; cycle-safe.
  function ancestorChain(el) {
    const chain = [];
    const seen = new Set();
    let node = el;
    while (node && node.nodeType === 1 && !seen.has(node)) {
      seen.add(node);
      chain.push(node);
      const parent = node.parentElement;
      if (parent) {
        node = parent;
        continue;
      }
      let root = null;
      try {
        root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      } catch (_) {
        root = null;
      }
      node = root && root.host ? root.host : null;
    }
    return chain;
  }

  /*
   * Visibility without trusting layout alone.
   *
   * Hiding is checked on the element and on every ancestor (crossing shadow
   * roots through their hosts), because a stop button or spinner kept in the
   * DOM under a hidden toolbar must not count as visible:
   * - hidden / inert / aria-hidden="true" attributes,
   * - computed display:none, content-visibility:hidden and opacity:0,
   * - inherited visibility:hidden (resolved on the element itself),
   * - inline styles when the environment has no computed styles.
   *
   * Layout rectangles are positive evidence when they exist. When the
   * environment can both compute styles and measure layout, the absence of
   * any rectangle is negative evidence. A DOM implementation with no layout
   * (a unit-test fake) is never treated as invisible just because it cannot
   * measure, but ancestor hiding still applies.
   */
  function isVisible(el) {
    if (!isElement(el)) return false;
    try {
      if (el.isConnected === false) return false;
      const chain = ancestorChain(el);
      for (let i = 0; i < chain.length; i++) {
        if (attributeHides(chain[i])) return false;
      }
      const doc = el.ownerDocument || null;
      const win = doc && doc.defaultView;
      const hasComputedStyle = !!(win && typeof win.getComputedStyle === 'function');
      if (hasComputedStyle) {
        for (let i = 0; i < chain.length; i++) {
          const node = chain[i];
          let style = null;
          try {
            style = win.getComputedStyle(node);
          } catch (_) {
            style = null;
          }
          if (!style) continue;
          if (style.display === 'none') return false;
          if (style.contentVisibility === 'hidden') return false;
          if (style.opacity === '0') return false;
          // Computed visibility already resolves inheritance and overrides,
          // so only the element's own value matters.
          if (i === 0 && (style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
        }
      } else {
        // No computed styles: inline styles are the only style evidence.
        // The nearest visibility declaration wins, mirroring inheritance.
        let visibility = null;
        for (let i = 0; i < chain.length; i++) {
          const node = chain[i];
          if (inlineStyleValue(node, 'display') === 'none') return false;
          if (visibility === null) {
            const declared = inlineStyleValue(node, 'visibility');
            if (declared !== null) visibility = declared;
          }
        }
        if (visibility === 'hidden' || visibility === 'collapse') return false;
      }
      if (typeof el.checkVisibility === 'function') {
        try {
          if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } catch (_) {
          // Older signature: ignore and keep the manual checks.
        }
      }
      // Positive layout evidence.
      if (typeof el.getClientRects === 'function') {
        const rects = el.getClientRects();
        if (rects && rects.length > 0) return true;
      }
      if (el.offsetParent) return true;
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) return true;
      }
      // No positive evidence. Only conclude "hidden" when the environment
      // can actually lay out (styles and a measurement API); display:contents
      // has no box of its own but still renders its children.
      const canMeasureLayout =
        typeof el.getClientRects === 'function' || typeof el.getBoundingClientRect === 'function';
      if (hasComputedStyle && canMeasureLayout) {
        let ownStyle = null;
        try {
          ownStyle = win.getComputedStyle(el);
        } catch (_) {
          ownStyle = null;
        }
        if (!ownStyle || ownStyle.display !== 'contents') return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function visibleFirst(nodes) {
    const visible = [];
    const rest = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (isVisible(node)) visible.push(node);
      else rest.push(node);
    }
    return visible.concat(rest);
  }

  function firstVisible(nodes) {
    for (let i = 0; i < nodes.length; i++) {
      if (isVisible(nodes[i])) return nodes[i];
    }
    return null;
  }

  function preferVisible(nodes) {
    const visible = nodes.filter(isVisible);
    return visible.length ? visible : nodes;
  }

  function queryFirstVisible(root, selectors) {
    const matches = queryAll(root, selectors);
    for (let i = 0; i < matches.length; i++) {
      if (isVisible(matches[i])) return matches[i];
    }
    return null;
  }

  function freezeList(list) {
    return Object.freeze(list.slice());
  }

  // ---------------------------------------------------------------------------
  // Selector ladders
  // ---------------------------------------------------------------------------

  const USER_QUERY_SELECTORS = freezeList([
    'user-query',
    'section[data-test-id="user-query"]',
    '[data-test-id="user-query"]',
    '.user-query-container'
  ]);

  const ASSISTANT_RESPONSE_SELECTORS = freezeList([
    'model-response',
    'section[data-test-id="model-response"]',
    '[data-test-id="model-response"]',
    '.model-response'
  ]);

  const REACT_TURN_ARTICLE_SELECTORS = freezeList([
    '[data-chat-scrollport] article'
  ]);

  const CONVERSATION_ROOT_SELECTORS = freezeList([
    '[data-chat-scrollport]',
    '[data-chat-scrollport] article',
    'chat-window',
    '#chat-history',
    '.chat-history',
    '.conversation-container',
    'infinite-scroller',
    'main',
    '[role="main"]',
    'body'
  ]);

  const EDITOR_QUILL_SELECTORS = freezeList([
    'rich-textarea .ql-editor',
    '.ql-editor[contenteditable="true"]',
    '.ql-editor',
    'rich-textarea [contenteditable="true"]'
  ]);

  const EDITOR_LEXICAL_SELECTORS = freezeList([
    '[data-test-id="prompt-input"][data-lexical-editor="true"]',
    '[data-lexical-editor="true"][contenteditable="true"]',
    '[data-test-id="prompt-input"] [contenteditable="true"]',
    '[data-test-id="prompt-input"]'
  ]);

  const EDITOR_GENERIC_SELECTORS = freezeList([
    '[role="textbox"][contenteditable]',
    '[role="textbox"][contenteditable="true"]',
    '[contenteditable="true"][aria-label*="prompt" i]',
    'rich-textarea [contenteditable]',
    '[contenteditable="true"]',
    '[contenteditable=""]'
  ]);

  const SEND_CONTROL_SELECTORS = freezeList([
    'button[aria-label="Send message"]',
    'button[aria-label*="Send"]',
    'button[aria-label*="Send" i]',
    '.send-button.submit',
    'button.send-button',
    '[data-test-id="send-button"]'
  ]);

  const SEND_ICON_SELECTORS = freezeList([
    'mat-icon[fonticon="send"]',
    'mat-icon[data-mat-icon-name="send"]'
  ]);

  const STOP_BUTTON_SELECTORS = freezeList([
    'button[aria-label="Stop response"]',
    'button[aria-label*="Stop" i]',
    '.send-button.stop',
    '[data-test-id="stop-button"]'
  ]);

  const STOP_ICON_SELECTORS = freezeList([
    'mat-icon[fonticon="stop"]',
    'mat-icon[data-mat-icon-name="stop"]'
  ]);

  const ASSISTANT_BODY_SELECTORS = freezeList([
    'message-content',
    '.message-content',
    '.markdown-main-panel',
    '.markdown',
    '[data-test-id="message-content"]',
    '.response-content',
    '.model-response-text'
  ]);

  // Explicit response footer first: it carries the authoritative `.complete`
  // state. Fallback action/toolbar containers are only used when no explicit
  // footer exists in this turn, so a hidden/animating footer is never replaced
  // by a visible sibling `message-actions` (live P5 finding).
  const ASSISTANT_EXPLICIT_FOOTER_SELECTORS = freezeList([
    '.response-footer',
    'response-footer',
    '[data-test-id="response-footer"]'
  ]);

  const ASSISTANT_FOOTER_FALLBACK_SELECTORS = freezeList([
    'message-actions',
    '.message-actions',
    '[data-test-id="message-actions"]',
    '.response-actions',
    '.action-bar',
    '.buttons-container'
  ]);

  const ASSISTANT_FOOTER_SELECTORS = freezeList(
    ASSISTANT_EXPLICIT_FOOTER_SELECTORS.concat(ASSISTANT_FOOTER_FALLBACK_SELECTORS)
  );

  const ASSISTANT_TOOLBAR_SELECTORS = freezeList([
    'message-actions',
    '.message-actions',
    '[data-test-id="message-actions"]',
    '.response-actions',
    '.action-bar',
    '[role="toolbar"]',
    '.response-footer .buttons',
    '.toolbar'
  ]);

  const THOUGHTS_SELECTORS = freezeList([
    'model-thoughts',
    '.thoughts-container',
    '.model-thoughts',
    'thinking-panel',
    '.thinking-panel',
    '[data-test-id="thoughts"]',
    '[data-test-id="model-thoughts"]'
  ]);

  const CITATION_CHIP_SELECTORS = freezeList([
    'sources-carousel-inline source-inline-chip',
    'source-inline-chip',
    'source-footnote sup[data-turn-source-index]',
    '.citation-chip',
    '[data-test-id="citation-chip"]',
    'citation-chip'
  ]);

  const GENERATED_IMAGE_SELECTORS = freezeList([
    'single-image.generated-image.large.luminous-layout img',
    'single-image.generated-image img',
    '.generated-image img',
    '[data-test-id="generated-image"] img',
    'img.generated-image',
    'img[src^="blob:"]'
  ]);

  const FILE_INPUT_SELECTOR = 'images-files-uploader input[type=file], input.hidden-file-input[type=file]';

  const FILE_INPUT_SELECTORS = freezeList([
    FILE_INPUT_SELECTOR,
    'images-files-uploader input[type=file]',
    'input.hidden-file-input[type=file]'
  ]);

  const FILE_PREVIEW_SELECTORS = freezeList([
    'user-query-file-preview',
    '[data-test-id="file-preview"]',
    '[data-test-id="attachment"]',
    '.file-preview',
    '.attachment-chip',
    '.file-chip',
    'uploaded-file-chip',
    '[class*="attachment"]'
  ]);

  // Legacy direct download buttons remain supported (older surface/mock).
  // The live Create-image UI has no direct button: Download lives in the
  // near-image "More options" menu and/or the bottom "Show more options" menu.
  const DOWNLOAD_IMAGE_BUTTON_SELECTORS = freezeList([
    'button[aria-label="Download full size image"]',
    '[data-test-id="download-generated-image-button"]',
    'button[aria-label*="Download" i]'
  ]);

  // Overflow control next to a generated image/video/audio: the real download
  // is one menu item deeper. Live near-image trigger is
  // `button.mdc-icon-button[aria-label="More options"][aria-haspopup="menu"]`
  // (jslog 357040); the bottom toolbar trigger is
  // `button[aria-label="Show more options"]` (aria-haspopup="true").
  const MEDIA_MENU_BUTTON_SELECTORS = freezeList([
    'button.mdc-icon-button[aria-label="More options"]',
    'button[aria-label="More options"]',
    'button[aria-haspopup="menu"][aria-label*="More" i]',
    'button[aria-label="Show more options"]',
    'button[aria-haspopup="menu"]',
    'button[aria-label*="More" i]',
    '[data-test-id*="more-options"]',
    '[data-test-id*="overflow"]',
    'mat-icon[fonticon="more_vert"]'
  ]);

  const MEDIA_CONTAINER_SELECTORS = freezeList([
    'single-image',
    'generated-image',
    '.generated-image',
    'figure',
    '.media-container',
    '.image-container',
    'div.image-container',
    'video-container',
    '.video-container',
    'audio-container',
    '.audio-container'
  ]);

  // Menu items that can carry the real media download action. Identity is
  // still checked by exact visible label; jslog/test-id are supporting hints,
  // never permission to click an unrelated "Download app" row.
  // Live jslog values carry `;track:...` suffixes, so prefix matching is
  // required (exact `[jslog="185865"]` never matches live). Near-image menu:
  // `button[role="menuitem"][jslog^="185865"]` text "Download"; bottom toolbar
  // menu: `gem-menu-item[data-test-id="image-download-button"]` text
  // "Download image". Generic `[role="menuitem"]` stays last so label matching
  // in a menu-scoped query can find either row.
  const MEDIA_DOWNLOAD_MENU_ITEM_SELECTORS = freezeList([
    'button[jslog^="185865"]',
    '[jslog^="185865"]',
    'button.mat-mdc-menu-item[role="menuitem"][jslog^="185865"]',
    'button[role="menuitem"][jslog^="185865"]',
    'gem-menu-item[role="menuitem"][data-test-id="image-download-button"]',
    'gem-menu-item[data-test-id="image-download-button"]',
    '[data-test-id="image-download-button"]',
    '[role="menuitem"]',
    'button.mat-mdc-menu-item',
    'gem-menu-item',
    // Legacy exact-equality rungs remain as harmless fallbacks for mocks.
    'button.mat-mdc-menu-item[role="menuitem"][jslog="185865"]',
    'button[role="menuitem"][jslog="185865"]'
  ]);

  // The downloadable label is checked strictly: "Download app" or
  // "Download Gemini" must never be clicked from a media overflow menu.
  // Live near-image item text is "Download"; bottom toolbar item text is
  // "Download image".
  const MEDIA_DOWNLOAD_MENU_LABEL_RE = /^download(?:\s+(?:full\s+size\s+)?(?:image|video|audio))?$/i;

  const MODE_MENU_BUTTON_SELECTORS = freezeList([
    '[data-test-id="mode-menu-button"]',
    'button[aria-label*="mode" i]',
    'button[aria-label*="model" i]',
    'button[aria-label*="Select a model" i]',
    '.mode-switch button',
    '.model-selector button',
    'button.gds-mode-switch-button',
    '[role="button"][aria-haspopup="menu"][aria-label*="model" i]'
  ]);

  const MODE_MENU_ITEM_SELECTORS = freezeList([
    '[role="menuitemradio"]',
    '[role="menuitem"]',
    '[role="option"]',
    'mat-option',
    '.mat-mdc-menu-item',
    'gem-menu-item',
    '[role="menu"] button',
    '.mat-mdc-menu-panel button'
  ]);

  const TOOL_MENU_BUTTON_SELECTORS = freezeList([
    '[data-test-id="tool-menu-button"]',
    'button[aria-label*="Upload & tools" i]',
    'button[aria-label*="tool" i]',
    'button[aria-label="Tools"]',
    'button[aria-label*="More" i]',
    '.tool-menu-button',
    '[role="button"][aria-haspopup="menu"][aria-label*="tool" i]',
    'button[aria-haspopup="menu"][aria-label*="add" i]'
  ]);

  // Icon-only composer buttons: the icon is matched and then resolved to its
  // closest button, so a label-less "+" still opens the tool menu.
  const TOOL_MENU_ICON_SELECTORS = freezeList([
    'mat-icon[fonticon="add"]',
    'mat-icon[data-mat-icon-name="add"]',
    'mat-icon[fonticon="add_circle"]',
    'mat-icon[fonticon="add_circle_outline"]'
  ]);

  const MENU_ITEM_SELECTORS = freezeList([
    '[role="menuitemradio"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    'mat-option',
    '.mat-mdc-menu-item',
    'gem-menu-item',
    'button[role="menuitem"]',
    '[data-test-id*="menu-item"]',
    'li[jslog]',
    '[jslog]'
  ]);

  // Tool menus ("Upload & tools"): the live menu exposes Search Google,
  // Create image/video/music, Canvas (top-level), More tools, and inside the
  // More tools submenu Deep research / Guided learning / Personal Intelligence.
  // Item identity is the exact visible label plus live jslog codes; upsell
  // entries are never clicked.
  const TOOL_MENU_CONTAINER_SELECTORS = freezeList([
    '[role="menu"]',
    '[role="listbox"]',
    'gem-menu',
    'gem-menu-panel',
    '.mat-mdc-menu-panel',
    '.cdk-overlay-pane',
    '.menu-panel',
    '[data-test-id*="tool-menu"]',
    '[data-test-id*="upload-menu"]'
  ]);

  const TOOL_CHIP_SELECTORS = freezeList([
    '[aria-label^="Deselect" i]',
    'button[aria-label^="Deselect" i]',
    'gem-chip[aria-label^="Deselect" i]',
    '[aria-label*="Deselect" i]',
    '[data-test-id*="tool-chip"]',
    'gem-chip[data-test-id*="tool"]'
  ]);

  // Positive "already enabled" evidence inside an open tool menu. Generic
  // `.active` is deliberately absent: hover also uses it.
  const TOOL_ITEM_ACTIVE_SELECTORS = freezeList([
    '[aria-checked="true"]',
    '[aria-selected="true"]',
    '[aria-pressed="true"]',
    '.mdc-menu-item--selected',
    'mat-icon[fonticon="check"]',
    'mat-icon[data-mat-icon-name="check"]'
  ]);

  const TOOL_UPSELL_RE = /\b(upgrade|upsell|subscribe|subscription|premium|pro plan|ultra|get more|learn more|try pro|try ultra|buy|purchase)\b/i;

  // Identity is layered, never one exact English string: canonical label,
  // aliases (menu text), chip aliases (the removable chip's "Deselect X" text),
  // data-test-id fragments and the researched jslog code.
  // `parent` is the primary nested-menu fallback; `nestedParent` is an
  // optional secondary fallback for layouts where an item moved. Resolution
  // always tries the current menu (top-level) first, so both old top-level and
  // new nested live layouts work. Live 2026-12-20: Deep research + Guided
  // learning are under More tools; Canvas is top-level (older mock nested it).
  const TOOL_SPECS = Object.freeze([
    Object.freeze({
      id: 'search', label: 'Search Google',
      aliases: freezeList(['search google', 'google search', 'search']),
      chipAliases: freezeList(['search', 'search google']),
      testIds: freezeList(['search']), jslog: '259027', parent: null, nestedParent: null, requiresNewChat: false
    }),
    Object.freeze({
      id: 'deep_research', label: 'Deep research',
      aliases: freezeList(['deep research', 'deep-research']),
      chipAliases: freezeList(['deep research']),
      testIds: freezeList(['deep-research', 'deep_research']), jslog: '251250', parent: 'More tools', nestedParent: null, requiresNewChat: true
    }),
    Object.freeze({
      id: 'canvas', label: 'Canvas',
      aliases: freezeList(['canvas']),
      chipAliases: freezeList(['canvas']),
      testIds: freezeList(['canvas']), jslog: '251249', parent: null, nestedParent: 'More tools', requiresNewChat: false
    }),
    Object.freeze({
      id: 'create_image', label: 'Create image',
      aliases: freezeList(['create image', 'create images', 'image', 'images', 'create image, video or music']),
      chipAliases: freezeList(['image', 'images', 'create image']),
      testIds: freezeList(['create-image', 'image']), jslog: '271906', parent: null, nestedParent: null, requiresNewChat: false
    }),
    Object.freeze({
      id: 'create_video', label: 'Create video',
      aliases: freezeList(['create video', 'video', 'videos']),
      chipAliases: freezeList(['video', 'videos']),
      testIds: freezeList(['create-video']), jslog: '255043', parent: null, nestedParent: null, requiresNewChat: false
    }),
    Object.freeze({
      id: 'create_music', label: 'Create music',
      aliases: freezeList(['create music', 'music']),
      chipAliases: freezeList(['music']),
      testIds: freezeList(['create-music']), jslog: '297655', parent: null, nestedParent: null, requiresNewChat: false
    }),
    Object.freeze({
      id: 'guided_learning', label: 'Guided learning',
      aliases: freezeList(['guided learning']),
      chipAliases: freezeList(['guided learning']),
      testIds: freezeList(['guided-learning']), jslog: '272446', parent: 'More tools', nestedParent: null, requiresNewChat: false
    }),
    Object.freeze({
      id: 'more_tools', label: 'More tools',
      aliases: freezeList(['more tools', 'more', 'other tools']),
      chipAliases: freezeList([]),
      testIds: freezeList(['more-tools']), jslog: '308513', parent: null, nestedParent: null, requiresNewChat: false
    })
  ]);

  // The Deep Research plan card is ordinary chat UI (not Task-only): the live
  // proof saw `deep-research-confirmation-widget` with Start research / Edit
  // plan / Cancel / Try again without Deep Research.
  const DEEP_RESEARCH_PLAN_SELECTORS = freezeList([
    'deep-research-confirmation-widget',
    '[data-test-id*="deep-research-confirmation"]',
    '[data-test-id*="research-plan"]'
  ]);

  const DEEP_RESEARCH_START_SELECTORS = freezeList([
    'gem-button[data-test-id="confirm-button"] > button',
    'gem-button[data-test-id="confirm-button"] button',
    'button[aria-label="Start research"]',
    'button[aria-label*="Start research" i]',
    'button[aria-label*="Start" i]'
  ]);

  const DEEP_RESEARCH_EDIT_SELECTORS = freezeList([
    'button[aria-label*="Edit plan" i]',
    'button[aria-label*="Edit" i]'
  ]);

  const DEEP_RESEARCH_CANCEL_SELECTORS = freezeList(['button[aria-label*="Cancel" i]']);

  const DEEP_RESEARCH_TRY_AGAIN_SELECTORS = freezeList([
    'button[aria-label*="Try again without" i]',
    'button[aria-label*="Try again" i]'
  ]);

  // Deep Research report host: live 2026-12-20 report is rendered in
  // `deep-research-immersive-panel` inside `immersive-panel`, outside
  // `model-response`. The specific host comes first; generic `immersive-panel`
  // stays as a legacy fallback. Prefer the report content container
  // (`.presented-response-container`) for text/fingerprints/extraction so
  // toolbar labels and "Show thinking" scratchpad are excluded.
  const DEEP_RESEARCH_REPORT_SELECTORS = freezeList([
    'deep-research-immersive-panel',
    '.deep-research-immersive-panel',
    'immersive-panel deep-research-immersive-panel',
    '[data-test-id*="deep-research-report"]',
    '[data-test-id*="research-report"]',
    '.deep-research-report',
    'immersive-panel',
    '.immersive-panel'
  ]);

  const DEEP_RESEARCH_REPORT_CONTENT_SELECTORS = freezeList([
    '.presented-response-container',
    '[data-test-id="scroll-container"] .presented-response-container',
    'response-container .presented-response-container',
    'presented-response-container',
    '.presented-response-container markdown',
    '[data-test-id="scroll-container"] response-container',
    'model-response',
    'response-element'
  ]);

  // Live completion marker for the Deep Research processing card:
  // `gem-processing-card[role="status"].completed` text includes the title and
  // completion time. A visible non-completed processing card means the run is
  // still in progress even if a report panel has started rendering.
  const DEEP_RESEARCH_PROCESSING_CARD_SELECTORS = freezeList([
    'gem-processing-card[role="status"]',
    'gem-processing-card'
  ]);

  // Positive normal-chat evidence: the visible "Turn on temporary chat"
  // control only exists outside Temporary Chat.
  const TEMPORARY_CHAT_ON_CONTROL_SELECTORS = freezeList([
    'button[aria-label*="Turn on temporary chat" i]',
    '[role="button"][aria-label*="Turn on temporary chat" i]',
    'button[aria-label*="Start temporary chat" i]'
  ]);

  const ALERT_SELECTORS = freezeList([
    'mat-snack-bar-container',
    '.mat-mdc-snack-bar-label',
    '.snackbar',
    '[role="alert"]',
    'gem-snack-bar',
    '[data-test-id*="snackbar"]',
    '[data-test-id*="alert"]'
  ]);

  const ERROR_SELECTORS = freezeList([
    '[data-test-id*="error"]',
    '.error-message',
    '.error-text',
    '.response-error',
    '.message-error',
    'gem-error-message',
    '[role="alertdialog"]'
  ]);

  const STATUS_INDICATOR_SELECTORS = freezeList([
    '[role="progressbar"]',
    'mat-progress-bar',
    '.loading-indicator',
    '.spinner',
    '.generating-indicator',
    '.thinking-avatar',
    '[data-test-id*="loading"]',
    '[data-test-id*="progress"]',
    '[data-test-id="thinking-indicator"]',
    '[aria-label*="Generating" i]',
    '[aria-label*="Thinking" i]'
  ]);

  const STOPPED_MARKER_SELECTORS = freezeList([
    '.stopped',
    '[data-stopped="true"]',
    '.response-stopped',
    '.stopped-message',
    '.response-footer',
    'message-actions',
    '.message-actions',
    '[data-test-id*="status"]',
    '.response-status'
  ]);

  // Presence only. These selectors are never used to read a name or email.
  const ACCOUNT_CONTROL_SELECTORS = freezeList([
    'a[aria-label*="Google Account" i]',
    'button[aria-label*="Google Account" i]',
    '[data-test-id="account-menu"]',
    '[data-test-id="account-button"]',
    '[data-test-id*="account-menu"]',
    'a[href*="myaccount.google.com"]'
  ]);

  const SIGN_IN_CONTROL_SELECTORS = freezeList([
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/signin"]',
    'a[href*="accounts.google.com"]',
    'button[aria-label*="Sign in" i]',
    'a[aria-label*="Sign in" i]',
    '[data-test-id="sign-in"]',
    '[data-test-id*="signin"]'
  ]);

  const SORRY_MARKERS = freezeList([
    'form#captcha-form',
    '#captcha-form',
    '#captcha',
    '[data-test-id="captcha"]',
    '[aria-label*="unusual traffic" i]'
  ]);

  // ---------------------------------------------------------------------------
  // Tasks surface (VM-backed task execution, approvals, parked jobs)
  //
  // The live Tasks markup is still being researched. Every list below is a
  // fallback ladder and the helpers are conservative: isTaskSurfaceActive
  // returns true only on positive evidence, and task-scoped signal getters
  // return nothing when the page is not recognizably the Tasks surface.
  // ---------------------------------------------------------------------------

  const TASK_SURFACE_DESCRIPTION = 'Gemini Task mode: a composer mode toggled by gem-segmented-button Chat/Task buttons (aria-pressed), not a separate page. It offers a reduced mode/tool set (Helium/Neon/Carbon; uploads and Create image). /tasks redirects to /app; /scheduled is a separate recurring-tasks page and must never be auto-clicked. Temporary Chat has no Chat/Task toggle. Task answers render in the normal response DOM; task helpers fail closed when the toggle is absent.';

  const SURFACE_SWITCH_HOST_SELECTORS = freezeList([
    'gem-segmented-button',
    '[role="tablist"]',
    'mat-button-toggle-group',
    '.surface-switcher',
    '[data-test-id*="surface-switch"]',
    '[data-test-id*="mode-switch"]'
  ]);

  const SURFACE_TOGGLE_SELECTORS = freezeList([
    'gem-segmented-button',
    '[data-test-id*="surface-toggle"]',
    '[data-test-id*="chat-task"]',
    '[data-test-id*="composer-mode"]',
    '.surface-toggle'
  ]);

  const SURFACE_OPTION_SELECTORS = freezeList([
    'gem-segmented-button button',
    'gem-segmented-button [role="radio"]',
    '[role="tablist"] [role="tab"]',
    '[role="tablist"] button',
    '[role="tab"]',
    'button[role="tab"]',
    'mat-button-toggle button',
    '[role="radiogroup"] [role="radio"]',
    '.surface-switcher button'
  ]);

  // The live toggle's visible labels are exactly "Chat" and "Task". Keep the
  // vocabulary tight so unrelated segmented controls are not mistaken for it.
  const TASK_SURFACE_LABEL_WORDS = freezeList(['task', 'tasks']);

  const CHAT_SURFACE_LABEL_WORDS = freezeList(['chat', 'chats']);

  // Positive Temporary Chat indicators only. Never match a generic
  // aria-label containing "Temporary chat": the normal chat header's
  // "Turn on temporary chat" button contains that substring and is the
  // opposite state. Live Temporary Chat retains `chat-window.is-temporary-chat`
  // after send even when the "Turn off temporary chat" header button is gone.
  const TEMPORARY_CHAT_INDICATORS = freezeList([
    'chat-window.is-temporary-chat',
    'chat-window.is-temporary_chat',
    '.is-temporary-chat',
    '.is-temporary_chat',
    '[class*="is-temporary-chat"]',
    '[class*="is-temporary_chat"]',
    '[data-test-id*="temporary-chat"]',
    '[data-test-id*="temporary_chat"]',
    '[data-test-id="temp-chat"]',
    '[aria-label*="Turn off temporary chat" i]',
    '[aria-label*="Exit temporary chat" i]',
    '[aria-label*="Leave temporary chat" i]',
    '[class*="temporary-chat"]',
    '[class*="temporary_chat"]',
    'gem-chip[aria-label*="Temporary" i]'
  ]);

  // Leaving Temporary Chat: New chat first (it discards the temporary
  // conversation instead of saving it), an explicit exit/toggle control only
  // after that. Only buttons/switches/chips are ever clicked - an anchor would
  // unload the content script and orphan the job.
  const TEMPORARY_CHAT_EXIT_SELECTORS = freezeList([
    '[data-test-id*="temporary-chat"] button[aria-label*="close" i]',
    '[data-test-id*="temporary-chat"] button[aria-label*="exit" i]',
    '[data-test-id*="temporary-chat"] button[aria-label*="turn off" i]',
    'button[aria-label*="Exit temporary" i]',
    'button[aria-label*="Turn off temporary" i]',
    'button[aria-label*="Leave temporary" i]',
    'button[aria-label*="Temporary chat" i][aria-pressed="true"]',
    '[role="switch"][aria-label*="Temporary" i][aria-checked="true"]',
    'gem-chip[aria-label*="Temporary" i] button[aria-label*="close" i]'
  ]);

  const NEW_CHAT_CONTROL_SELECTORS = freezeList([
    '[data-test-id="new-chat-button"]',
    'button[aria-label*="New chat" i]',
    '[role="button"][aria-label*="New chat" i]',
    'button[aria-label*="Start a new chat" i]',
    'a[aria-label="New chat" i]',
    'a[aria-label="Start a new chat" i]'
  ]);

  const TASKS_SIDEBAR_LINK_SELECTORS = freezeList([
    'a[href*="/tasks"]',
    'a[href*="/scheduled"]',
    'a[href*="/actions"]',
    '[data-test-id*="tasks"] a',
    '[data-test-id*="task"] a',
    'nav a[aria-label*="Tasks" i]',
    'nav a[aria-label*="Scheduled" i]',
    'a[aria-label*="Tasks" i]',
    'a[aria-label*="Scheduled" i]',
    '[role="link"][aria-label*="Tasks" i]',
    '[role="link"][aria-label*="Scheduled" i]',
    'nav button[aria-label*="Tasks" i]',
    '[role="navigation"] button[aria-label*="Tasks" i]'
  ]);

  const TASK_SURFACE_ROOT_SELECTORS = freezeList([
    '[data-test-id*="task-surface"]',
    '[data-test-id*="task-list"]',
    '[data-test-id*="task-conversation"]',
    '[data-test-id*="task-detail"]',
    '[data-test-id*="task-composer"]',
    'task-surface',
    'task-conversation',
    'task-composer',
    '.task-surface',
    '.task-list',
    '.task-conversation',
    '.task-composer'
  ]);

  const TASK_COMPOSER_SELECTORS = freezeList([
    '[data-test-id*="task"] [data-test-id="prompt-input"]',
    '[data-test-id*="task"] rich-textarea .ql-editor',
    '[data-test-id*="task"] [contenteditable="true"]',
    '[data-test-id="task-composer"] [contenteditable="true"]',
    '[data-test-id="task-input"] [contenteditable="true"]',
    'task-composer [contenteditable="true"]',
    'task-input [contenteditable="true"]',
    '.task-composer [contenteditable="true"]',
    '[aria-label*="task" i][contenteditable="true"]',
    '[aria-label*="describe" i][contenteditable="true"]'
  ]);

  const TASK_CREATE_BUTTON_SELECTORS = freezeList([
    'button[aria-label*="New task" i]',
    'button[aria-label*="Create task" i]',
    'button[aria-label*="Schedule" i]',
    '[data-test-id*="new-task"] button',
    '[data-test-id*="create-task"] button',
    'gem-button[data-test-id*="new-task"] button',
    'a[href*="/tasks/new"]',
    '[role="button"][aria-label*="New task" i]'
  ]);

  const TASK_PROGRESS_SELECTORS = freezeList([
    '[data-test-id*="task-progress"]',
    '[data-test-id*="task-status"]',
    '[data-test-id*="task-running"]',
    '.task-progress',
    '.task-status',
    '.task-running',
    '[role="progressbar"]',
    'mat-progress-bar',
    '[aria-label*="Running" i]',
    '[aria-label*="Working" i]',
    '[aria-label*="In progress" i]',
    '[aria-label*="Executing" i]'
  ]);

  const TASK_STATUS_REGION_SELECTORS = freezeList([
    '[role="status"]',
    '[data-test-id*="task-status"]',
    '[data-test-id*="task-progress"]',
    '[data-test-id*="task-thinking"]',
    '.task-status',
    '.task-progress',
    '.task-thinking',
    '[role="tooltip"]'
  ]);

  const TASK_VM_SELECTORS = freezeList([
    '[data-test-id*="virtual-machine"]',
    '[data-test-id*="sandbox"]',
    '[data-test-id*="computer-use"]',
    '[data-test-id*="vm-"]',
    '[data-test-id="vm"]',
    '.vm-indicator',
    '.vm-status',
    '.sandbox-indicator',
    '[aria-label*="virtual machine" i]',
    '[aria-label*="sandbox" i]',
    '[aria-label*="computer" i]'
  ]);

  const TASK_APPROVAL_SELECTORS = freezeList([
    'deep-research-confirmation-widget',
    '[data-test-id*="approval"]',
    '[data-test-id*="confirmation"]',
    '[data-test-id*="confirm-card"]',
    'gem-button[data-test-id="confirm-button"]',
    '.approval-card',
    '.confirmation-card',
    '[role="dialog"] [data-test-id*="confirm"]',
    '[role="dialog"] [data-test-id*="approval"]'
  ]);

  // Approval buttons are only ever resolved inside a positive approval host
  // (see getTaskAttention / findTaskApprovalButton). These selectors document
  // the explicit rungs; they are never applied to the whole document.
  const TASK_APPROVAL_BUTTON_SELECTORS = freezeList([
    'gem-button[data-test-id="confirm-button"] > button',
    'gem-button[data-test-id="confirm-button"] button',
    'button[aria-label="Start research"]',
    'button[aria-label*="Approve" i]',
    'button[aria-label*="Allow" i]',
    'button[aria-label*="Continue" i]',
    'button[aria-label*="Confirm" i]',
    '[data-test-id*="approval"] button',
    '[data-test-id*="confirm"] button'
  ]);

  // A parked task resumes through a positive control inside a parked/attention
  // host. The hint ladder catches icon-only data-test-id controls; every hit is
  // still label-checked against deny/upsell semantics before it can be clicked.
  const TASK_RESUME_BUTTON_HINT_SELECTORS = freezeList([
    'button[data-test-id*="resume" i]',
    '[data-test-id*="resume"] button',
    'button[aria-label*="Resume" i]',
    'button[aria-label*="Continue task" i]',
    'button[aria-label*="Proceed" i]',
    'button[aria-label*="Unpause" i]'
  ]);

  const TASK_CONVERSATION_SELECTORS = freezeList([
    '[data-test-id*="task-conversation"]',
    '[data-test-id*="task-detail"]',
    '.task-conversation',
    '.task-detail',
    'task-conversation',
    '[data-test-id*="task-report"]',
    '.task-report',
    'immersive-panel',
    '.immersive-panel'
  ]);

  const TASK_REPORT_SELECTORS = freezeList([
    '[data-test-id*="task-report"]',
    '[data-test-id*="report"]',
    '.task-report',
    '.report-container',
    'immersive-panel',
    '.immersive-panel'
  ]);

  const TASK_COMPLETION_SELECTORS = freezeList([
    '[data-test-id*="task-complete"]',
    '[data-test-id*="task-done"]',
    '[data-test-id*="completed"]',
    '.task-complete',
    '.task-completed',
    '.status-complete',
    '[aria-label*="Completed" i]',
    '[aria-label*="Finished" i]'
  ]);

  const TASK_ERROR_SELECTORS = freezeList([
    '[data-test-id*="task-error"]',
    '[data-test-id*="task-failed"]',
    '.task-error',
    '.task-failed',
    '[role="alert"]',
    'mat-snack-bar-container',
    '.mat-mdc-snack-bar-label'
  ]);

  const TASK_NEEDS_USER_SELECTORS = freezeList([
    '[data-test-id*="needs-user"]',
    '[data-test-id*="needs-approval"]',
    '[data-test-id*="needs-auth"]',
    '[data-test-id*="permission"]',
    '[data-test-id*="approval"]',
    '.needs-user',
    '.needs-approval',
    '.needs-auth',
    '.permission-request',
    '[aria-label*="needs your" i]',
    '[aria-label*="requires approval" i]'
  ]);

  const TASK_PARKED_SELECTORS = freezeList([
    '[data-test-id*="parked"]',
    '[data-test-id*="paused"]',
    '[data-test-id*="waiting"]',
    '.task-parked',
    '.task-paused',
    '.task-waiting',
    '[aria-label*="Paused" i]',
    '[aria-label*="Waiting" i]'
  ]);

  const TASK_AUTH_SELECTORS = freezeList([
    '[data-test-id*="needs-auth"]',
    '[data-test-id*="sign-in"]',
    '.needs-auth',
    '[aria-label*="Sign in required" i]',
    '[aria-label*="Sign-in required" i]'
  ]);

  const SELECTORS = Object.freeze({
    userQuery: USER_QUERY_SELECTORS,
    assistantResponse: ASSISTANT_RESPONSE_SELECTORS,
    reactTurnArticles: REACT_TURN_ARTICLE_SELECTORS,
    conversationRoot: CONVERSATION_ROOT_SELECTORS,
    editorQuill: EDITOR_QUILL_SELECTORS,
    editorLexical: EDITOR_LEXICAL_SELECTORS,
    editorGeneric: EDITOR_GENERIC_SELECTORS,
    sendControls: SEND_CONTROL_SELECTORS,
    sendIcons: SEND_ICON_SELECTORS,
    stopButton: STOP_BUTTON_SELECTORS,
    stopIcons: STOP_ICON_SELECTORS,
    assistantBody: ASSISTANT_BODY_SELECTORS,
    assistantFooter: ASSISTANT_FOOTER_SELECTORS,
    assistantToolbar: ASSISTANT_TOOLBAR_SELECTORS,
    thoughts: THOUGHTS_SELECTORS,
    citationChips: CITATION_CHIP_SELECTORS,
    generatedImage: GENERATED_IMAGE_SELECTORS,
    fileInputSelector: FILE_INPUT_SELECTOR,
    fileInputs: FILE_INPUT_SELECTORS,
    filePreviews: FILE_PREVIEW_SELECTORS,
    downloadImageButton: DOWNLOAD_IMAGE_BUTTON_SELECTORS,
    mediaMenuButton: MEDIA_MENU_BUTTON_SELECTORS,
    mediaDownloadMenuItem: MEDIA_DOWNLOAD_MENU_ITEM_SELECTORS,
    mediaContainer: MEDIA_CONTAINER_SELECTORS,
    modeMenuButton: MODE_MENU_BUTTON_SELECTORS,
    modeMenuItems: MODE_MENU_ITEM_SELECTORS,
    toolMenuButton: TOOL_MENU_BUTTON_SELECTORS,
    toolMenuIcons: TOOL_MENU_ICON_SELECTORS,
    toolMenuContainers: TOOL_MENU_CONTAINER_SELECTORS,
    toolMenuItemActive: TOOL_ITEM_ACTIVE_SELECTORS,
    menuItems: MENU_ITEM_SELECTORS,
    alerts: ALERT_SELECTORS,
    errors: ERROR_SELECTORS,
    statusIndicators: STATUS_INDICATOR_SELECTORS,
    stoppedMarkers: STOPPED_MARKER_SELECTORS,
    accountControls: ACCOUNT_CONTROL_SELECTORS,
    signInControls: SIGN_IN_CONTROL_SELECTORS,
    sorryMarkers: SORRY_MARKERS,
    surfaceToggle: SURFACE_TOGGLE_SELECTORS,
    surfaceSwitchHost: SURFACE_SWITCH_HOST_SELECTORS,
    surfaceOptions: SURFACE_OPTION_SELECTORS,
    temporaryChat: TEMPORARY_CHAT_INDICATORS,
    temporaryChatOnControl: TEMPORARY_CHAT_ON_CONTROL_SELECTORS,
    temporaryChatExit: TEMPORARY_CHAT_EXIT_SELECTORS,
    newChatControl: NEW_CHAT_CONTROL_SELECTORS,
    deepResearchReport: DEEP_RESEARCH_REPORT_SELECTORS,
    deepResearchReportContent: DEEP_RESEARCH_REPORT_CONTENT_SELECTORS,
    deepResearchProcessingCard: DEEP_RESEARCH_PROCESSING_CARD_SELECTORS,
    tasksSidebarLinks: TASKS_SIDEBAR_LINK_SELECTORS,
    taskSurfaceRoots: TASK_SURFACE_ROOT_SELECTORS,
    taskComposer: TASK_COMPOSER_SELECTORS,
    taskCreateButton: TASK_CREATE_BUTTON_SELECTORS,
    taskProgress: TASK_PROGRESS_SELECTORS,
    taskStatusRegions: TASK_STATUS_REGION_SELECTORS,
    taskVm: TASK_VM_SELECTORS,
    taskApproval: TASK_APPROVAL_SELECTORS,
    taskApprovalButtons: TASK_APPROVAL_BUTTON_SELECTORS,
    taskConversation: TASK_CONVERSATION_SELECTORS,
    taskReport: TASK_REPORT_SELECTORS,
    taskCompletion: TASK_COMPLETION_SELECTORS,
    taskErrors: TASK_ERROR_SELECTORS,
    taskNeedsUser: TASK_NEEDS_USER_SELECTORS,
    taskParked: TASK_PARKED_SELECTORS,
    taskAuth: TASK_AUTH_SELECTORS
  });

  // ---------------------------------------------------------------------------
  // Frontend and editor detection
  // ---------------------------------------------------------------------------

  const REACT_MARKERS = freezeList([
    '[data-chat-scrollport]',
    'section[data-test-id="user-query"]',
    'section[data-test-id="model-response"]',
    '[data-test-id="prompt-input"]',
    '[data-lexical-editor="true"]',
    '.message-content'
  ]);

  const ANGULAR_MARKERS = freezeList([
    'model-response',
    'user-query',
    'rich-textarea',
    '.ql-editor',
    'mat-icon'
  ]);

  function detectFrontend(doc) {
    const d = resolveDoc(doc);
    if (!d) return 'generic';
    let reactScore = 0;
    let angularScore = 0;
    for (let i = 0; i < REACT_MARKERS.length; i++) {
      if (queryFirst(d, [REACT_MARKERS[i]])) reactScore++;
    }
    for (let i = 0; i < ANGULAR_MARKERS.length; i++) {
      if (queryFirst(d, [ANGULAR_MARKERS[i]])) angularScore++;
    }
    if (reactScore > 0 && reactScore >= angularScore) return 'react';
    if (angularScore > 0) return 'angular';
    return 'generic';
  }

  function isEditable(el) {
    if (!isElement(el)) return false;
    if (typeof el.getAttribute === 'function') {
      const value = el.getAttribute('contenteditable');
      if (value === 'false') return false;
      if (value === 'true' || value === '' || value === 'plaintext-only') return true;
    }
    if (el.isContentEditable) return true;
    const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
    return tag === 'textarea';
  }

  function resolveEditableSurface(el) {
    if (!isElement(el)) return null;
    if (isEditable(el)) return el;
    if (typeof el.querySelector === 'function') {
      const inner = queryFirst(el, ['[contenteditable="true"]', '[contenteditable=""]', 'textarea']);
      if (inner && isEditable(inner)) return inner;
    }
    return null;
  }

  function findEditorInfo(doc) {
    const d = resolveDoc(doc);
    const frontend = detectFrontend(d);
    const missing = { el: null, kind: null, frontend: frontend };
    if (!d) return missing;
    const ladders = [
      ['quill', EDITOR_QUILL_SELECTORS],
      ['lexical', EDITOR_LEXICAL_SELECTORS],
      ['generic', EDITOR_GENERIC_SELECTORS]
    ];
    for (let i = 0; i < ladders.length; i++) {
      const kind = ladders[i][0];
      const matches = queryAll(d, ladders[i][1]);
      for (let j = 0; j < matches.length; j++) {
        const surface = kind === 'quill' ? (resolveEditableSurface(matches[j]) || matches[j]) : resolveEditableSurface(matches[j]);
        if (surface && isVisible(surface)) return { el: surface, kind: kind, frontend: frontend };
      }
    }
    return missing;
  }

  function findEditor(doc) {
    return findEditorInfo(doc).el;
  }

  // ---------------------------------------------------------------------------
  // Send/stop controls
  // ---------------------------------------------------------------------------

  function findSendControls(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const controls = queryAll(d, SEND_CONTROL_SELECTORS);
    const icons = queryAll(d, SEND_ICON_SELECTORS);
    for (let i = 0; i < icons.length; i++) {
      const button = closestSafe(icons[i], 'button, [role="button"]');
      if (button) controls.push(button);
    }
    return visibleFirst(dedupe(controls));
  }

  function findStopButton(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const candidates = queryAll(d, STOP_BUTTON_SELECTORS);
    const icons = queryAll(d, STOP_ICON_SELECTORS);
    for (let i = 0; i < icons.length; i++) {
      const button = closestSafe(icons[i], 'button, [role="button"]');
      if (button) candidates.push(button);
    }
    return firstVisible(dedupe(candidates));
  }

  // ---------------------------------------------------------------------------
  // Turn scoping and baselines
  // ---------------------------------------------------------------------------

  function getUserQueryHosts(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    return sortDocumentOrder(dedupe(queryAll(d, USER_QUERY_SELECTORS)));
  }

  function getAssistantResponseHosts(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    return sortDocumentOrder(dedupe(queryAll(d, ASSISTANT_RESPONSE_SELECTORS)));
  }

  function getTurnArticles(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    return sortDocumentOrder(dedupe(queryAll(d, REACT_TURN_ARTICLE_SELECTORS)));
  }

  function getConversationRoot(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    return queryFirst(d, CONVERSATION_ROOT_SELECTORS);
  }

  function getDocUrl(doc) {
    if (!doc || !doc.location) return null;
    const href = doc.location.href;
    return typeof href === 'string' ? href : null;
  }

  function getConversationId(url) {
    const value = typeof url === 'string' ? url : (url && typeof url.href === 'string' ? url.href : '');
    if (!value) return null;
    const match = /\/app\/([A-Za-z0-9_-]+)/.exec(value);
    return match ? match[1] : null;
  }

  const TURN_ID_ATTRIBUTES = freezeList([
    'id',
    'data-turn-id',
    'data-message-id',
    'data-response-id',
    'data-msg-id',
    'data-query-id'
  ]);

  function getAssignmentIds(el) {
    const ids = [];
    if (!isElement(el) || typeof el.getAttribute !== 'function') return ids;
    for (let i = 0; i < TURN_ID_ATTRIBUTES.length; i++) {
      const attr = TURN_ID_ATTRIBUTES[i];
      let value = null;
      try {
        value = el.getAttribute(attr);
      } catch (_) {
        value = null;
      }
      if (value) ids.push(attr + '=' + value);
    }
    return ids;
  }

  function captureBaseline(doc, now) {
    const d = resolveDoc(doc);
    const startedAt = typeof now === 'number' ? now : Date.now();
    if (!d) {
      return { userCount: 0, assistantCount: 0, lastUserText: '', lastAssignmentIds: [], url: null, startedAt: startedAt };
    }
    const users = getUserQueryHosts(d);
    const assistants = getAssistantResponseHosts(d);
    const lastUser = users.length ? users[users.length - 1] : null;
    const lastAssistant = assistants.length ? assistants[assistants.length - 1] : null;
    return {
      userCount: users.length,
      assistantCount: assistants.length,
      lastUserText: readText(lastUser, 2000),
      lastAssignmentIds: getAssignmentIds(lastUser).concat(getAssignmentIds(lastAssistant)),
      url: getDocUrl(d),
      startedAt: startedAt
    };
  }

  function findLastAnchor(hosts, baselineIds) {
    if (!Array.isArray(baselineIds) || baselineIds.length === 0) return -1;
    for (let i = hosts.length - 1; i >= 0; i--) {
      const ids = getAssignmentIds(hosts[i]);
      for (let j = 0; j < ids.length; j++) {
        if (baselineIds.indexOf(ids[j]) !== -1) return i;
      }
    }
    return -1;
  }

  function sliceNewHosts(hosts, baselineCount, baselineIds) {
    const count = typeof baselineCount === 'number' && baselineCount >= 0 ? baselineCount : 0;
    if (!hosts.length) return [];
    if (count === 0) return hosts.slice();
    if (count >= hosts.length) {
      const anchor = findLastAnchor(hosts, baselineIds);
      return anchor >= 0 ? hosts.slice(anchor + 1) : [];
    }
    const anchorHost = hosts[count - 1];
    const anchorIds = getAssignmentIds(anchorHost);
    const hasKnownIds = Array.isArray(baselineIds) && baselineIds.length > 0;
    if (hasKnownIds && anchorIds.length) {
      let shares = false;
      for (let i = 0; i < anchorIds.length; i++) {
        if (baselineIds.indexOf(anchorIds[i]) !== -1) {
          shares = true;
          break;
        }
      }
      if (!shares) {
        const anchor = findLastAnchor(hosts, baselineIds);
        if (anchor >= 0) return hosts.slice(anchor + 1);
      }
    }
    return hosts.slice(count);
  }

  function anchorIndexByText(hosts, text) {
    if (!text) return -1;
    for (let i = hosts.length - 1; i >= 0; i--) {
      const current = readText(hosts[i], text.length + 200);
      if (current && current.indexOf(text) !== -1) return i;
    }
    return -1;
  }

  function findByTurnBaseline(doc, baseline) {
    const d = resolveDoc(doc);
    const result = { newUserHosts: [], newAssistantHosts: [], turnId: null };
    if (!d || !baseline || typeof baseline !== 'object') return result;
    const currentUrl = getDocUrl(d);
    const baselineConversation = getConversationId(baseline.url);
    const currentConversation = getConversationId(currentUrl);
    if (baselineConversation && currentConversation && baselineConversation !== currentConversation) return result;
    const users = getUserQueryHosts(d);
    const assistants = getAssistantResponseHosts(d);
    const ids = Array.isArray(baseline.lastAssignmentIds) ? baseline.lastAssignmentIds : [];
    let userCount = typeof baseline.userCount === 'number' ? baseline.userCount : 0;
    const assistantCount = typeof baseline.assistantCount === 'number' ? baseline.assistantCount : 0;
    if (userCount > 0 && users.length >= userCount && baseline.lastUserText) {
      const anchor = users[userCount - 1];
      const anchorText = readText(anchor, baseline.lastUserText.length + 200);
      if (anchorText.indexOf(baseline.lastUserText) === -1) {
        const byText = anchorIndexByText(users, baseline.lastUserText);
        if (byText >= 0) userCount = byText + 1;
      }
    }
    const newUserHosts = sliceNewHosts(users, userCount, ids);
    const newAssistantHosts = sliceNewHosts(assistants, assistantCount, ids);
    result.newUserHosts = newUserHosts;
    result.newAssistantHosts = newAssistantHosts;
    if (newUserHosts.length || newAssistantHosts.length) {
      const conversation = currentConversation || baselineConversation || 'conversation';
      const assistantId = newAssistantHosts.length ? (getAssignmentIds(newAssistantHosts[0])[0] || '') : '';
      result.turnId = conversation + '#' + (userCount + 1) + ':' + (assistantCount + 1) + (assistantId ? ':' + assistantId : '');
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Assistant response parts
  // ---------------------------------------------------------------------------

  function isInsideThoughts(el, host) {
    if (!isElement(el)) return false;
    const thoughts = closestSafe(el, THOUGHTS_SELECTORS.join(', '));
    if (!thoughts) return false;
    return !host || host === thoughts || host.contains(thoughts);
  }

  function getAssistantBody(host) {
    if (!isElement(host)) return null;
    const candidates = visibleFirst(queryAll(host, ASSISTANT_BODY_SELECTORS));
    for (let i = 0; i < candidates.length; i++) {
      if (!isInsideThoughts(candidates[i], host)) return candidates[i];
    }
    return null;
  }

  function getAssistantFooter(host) {
    if (!isElement(host)) return null;
    // Resolve the explicit `.response-footer` node inside this assistant turn
    // regardless of its current visibility. A hidden/zero-opacity animated
    // footer must not fall through to a visible sibling `message-actions`
    // node, which lacks the authoritative `.complete` class and can become the
    // footer without any later DOM mutation. Fall back to action/toolbar
    // containers only when the turn has no explicit footer node.
    const explicit = queryFirstVisible(host, ASSISTANT_EXPLICIT_FOOTER_SELECTORS) ||
      queryFirst(host, ASSISTANT_EXPLICIT_FOOTER_SELECTORS);
    if (explicit) return explicit;
    return queryFirstVisible(host, ASSISTANT_FOOTER_FALLBACK_SELECTORS) ||
      queryFirst(host, ASSISTANT_FOOTER_FALLBACK_SELECTORS);
  }

  function footerIsComplete(footer) {
    if (!isElement(footer)) return false;
    let node = footer;
    if (!classListContains(node, 'complete')) {
      const scope = closestSafe(footer, '.response-footer, response-footer, [data-test-id="response-footer"]');
      if (scope) node = scope;
    }
    const complete = classListContains(node, 'complete') ||
      (typeof node.querySelector === 'function' && !!node.querySelector('.complete, [data-complete="true"]'));
    if (!complete) return false;
    if (classListContains(node, 'animated') || classListContains(node, 'generating') || classListContains(node, 'streaming')) return false;
    return true;
  }

  function hasStoppedMarker(host) {
    if (!isElement(host)) return false;
    if (classListContains(host, 'stopped')) return true;
    const regions = queryAll(host, STOPPED_MARKER_SELECTORS);
    for (let i = 0; i < regions.length; i++) {
      const region = regions[i];
      if (classListContains(region, 'stopped')) return true;
      if (/you stopped this response/i.test(readText(region, 1000))) return true;
    }
    return false;
  }

  function getAssistantToolbar(host) {
    if (!isElement(host)) return null;
    const toolbar = queryFirstVisible(host, ASSISTANT_TOOLBAR_SELECTORS) || queryFirst(host, ASSISTANT_TOOLBAR_SELECTORS);
    if (toolbar) return toolbar;
    const footer = getAssistantFooter(host);
    if (footer && typeof footer.querySelector === 'function' && footer.querySelector('button, [role="button"], a[href]')) return footer;
    return null;
  }

  function isToolbarNonEmpty(toolbar) {
    if (!isElement(toolbar) || typeof toolbar.querySelectorAll !== 'function') return false;
    const items = queryAll(toolbar, ['button', '[role="button"]', 'a[href]', 'mat-icon']);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.disabled) continue;
      if (item.hidden) continue;
      if (typeof item.getAttribute === 'function' && item.getAttribute('aria-hidden') === 'true') continue;
      if (isVisible(item)) return true;
    }
    return false;
  }

  function getThoughtsContainers(host) {
    if (!isElement(host)) return [];
    return sortDocumentOrder(dedupe(queryAll(host, THOUGHTS_SELECTORS)));
  }

  function getCitationChips(host) {
    if (!isElement(host)) return [];
    return sortDocumentOrder(dedupe(queryAll(host, CITATION_CHIP_SELECTORS)));
  }

  function getGeneratedImage(host) {
    if (!isElement(host)) return null;
    const images = queryAll(host, GENERATED_IMAGE_SELECTORS);
    for (let i = 0; i < images.length; i++) {
      if (isVisible(images[i])) return images[i];
    }
    return images.length ? images[0] : null;
  }

  // ---------------------------------------------------------------------------
  // File previews, uploads, generated-media downloads
  // ---------------------------------------------------------------------------

  function getFileInputs(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const primary = queryAll(d, FILE_INPUT_SELECTORS);
    if (primary.length) return dedupe(primary);
    return dedupe(queryAll(d, ['input[type=file]']));
  }

  function getFilePreviewHosts(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    return sortDocumentOrder(dedupe(queryAll(d, FILE_PREVIEW_SELECTORS)));
  }

  function getFilePreview(doc) {
    return { hosts: getFilePreviewHosts(doc), inputs: getFileInputs(doc) };
  }

  function findMediaDownloadButton(scope) {
    const root = scope && typeof scope.querySelectorAll === 'function' ? scope : resolveDoc(scope);
    if (!root) return null;
    const buttons = queryAll(root, DOWNLOAD_IMAGE_BUTTON_SELECTORS);
    return firstVisible(buttons) || (buttons.length ? buttons[0] : null);
  }

  // Kept as an alias: existing callers and the SELECTORS contract use the
  // image-specific name even though the ladder also covers video/audio.
  function findDownloadImageButton(scope) {
    return findMediaDownloadButton(scope);
  }

  function findMediaMenuButton(scope) {
    const root = scope && typeof scope.querySelectorAll === 'function' ? scope : resolveDoc(scope);
    if (!root) return null;
    const buttons = queryAll(root, MEDIA_MENU_BUTTON_SELECTORS);
    for (let i = 0; i < buttons.length; i += 1) {
      const icon = closestSafe(buttons[i], 'button, [role="button"]');
      const candidate = icon || buttons[i];
      if (isVisible(candidate)) return candidate;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Menus (mode, tools, generic item lookup)
  // ---------------------------------------------------------------------------

  function modeMenuButton(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    return queryFirstVisible(d, MODE_MENU_BUTTON_SELECTORS) || queryFirst(d, MODE_MENU_BUTTON_SELECTORS);
  }

  function modeMenuItems(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const containers = queryAll(d, ['[role="menu"]', '.mat-mdc-menu-panel', '.cdk-overlay-pane', '[data-test-id*="mode-menu"]']);
    let items = [];
    for (let i = 0; i < containers.length; i++) {
      items = items.concat(queryAll(containers[i], MODE_MENU_ITEM_SELECTORS));
    }
    items = dedupe(items);
    if (!items.length) items = dedupe(queryAll(d, MODE_MENU_ITEM_SELECTORS));
    return items.filter(isVisible);
  }

  // Bounded shadow-DOM query (depth 4): tool chips and menu overlays may live
  // inside open shadow roots. Only these callers use it.
  function queryAllDeep(root, selectors, maxDepth) {
    const out = [];
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    const depthLimit = typeof maxDepth === 'number' ? maxDepth : 4;
    const seen = new Set();
    const walk = function (scope, depth) {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      const matches = queryAll(scope, selectors);
      for (let i = 0; i < matches.length; i++) {
        if (seen.has(matches[i])) continue;
        seen.add(matches[i]);
        out.push(matches[i]);
      }
      if (depth >= depthLimit) return;
      const hosts = queryAll(scope, ['*']);
      for (let i = 0; i < hosts.length; i++) {
        const shadow = hosts[i].shadowRoot;
        if (shadow) walk(shadow, depth + 1);
      }
    };
    walk(root, 0);
    return out;
  }

  function toolMenuButton(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const direct = queryFirstVisible(d, TOOL_MENU_BUTTON_SELECTORS) || queryFirst(d, TOOL_MENU_BUTTON_SELECTORS);
    if (direct) return direct;
    const icons = queryAllDeep(d, TOOL_MENU_ICON_SELECTORS);
    for (let i = 0; i < icons.length; i++) {
      const button = closestSafe(icons[i], 'button, [role="button"]');
      if (button && isVisible(button)) return button;
    }
    return null;
  }

  function normalizeToolLabel(value) {
    return normalizeText(value, 200).toLowerCase().replace(/[\s_\-–]+/g, ' ').trim();
  }

  // Resolve a caller label ("Search Google", "Deep research", ...) to its
  // canonical tool spec, or null for an unknown label.
  function resolveToolSpec(label) {
    const needle = normalizeToolLabel(label);
    if (!needle) return null;
    for (let i = 0; i < TOOL_SPECS.length; i++) {
      const spec = TOOL_SPECS[i];
      if (normalizeToolLabel(spec.label) === needle) return spec;
      for (let j = 0; j < spec.aliases.length; j++) {
        if (normalizeToolLabel(spec.aliases[j]) === needle) return spec;
      }
    }
    return null;
  }

  function toolRequiresNewChat(label) {
    const spec = resolveToolSpec(label);
    return !!(spec && spec.requiresNewChat === true);
  }

  function hasHiddenAncestor(el) {
    const chain = ancestorChain(el);
    for (let i = 0; i < chain.length; i++) {
      if (attributeHides(chain[i])) return true;
      if (inlineStyleValue(chain[i], 'display') === 'none') return true;
      if (inlineStyleValue(chain[i], 'visibility') === 'hidden') return true;
    }
    return false;
  }

  // Candidate labels for one menu item: identity attributes, each child's
  // collapsed text, the whole text and the text before the description.
  function menuItemLabelLines(item) {
    const lines = [];
    if (!isElement(item)) return lines;
    const push = function (value) {
      const text = normalizeText(value, 300);
      if (text && lines.indexOf(text) === -1) lines.push(text);
    };
    try {
      push(item.getAttribute('aria-label'));
      push(item.getAttribute('title'));
      push(item.getAttribute('data-test-id'));
    } catch (_) {
      // Attribute reads are best effort.
    }
    const children = item.children ? Array.prototype.slice.call(item.children, 0, 8) : [];
    for (let i = 0; i < children.length; i++) push(readText(children[i], 300));
    const text = readText(item, 1000);
    if (text) {
      let raw = '';
      try {
        raw = String(item.textContent || '');
      } catch (_) {
        raw = '';
      }
      const firstBreak = raw.split('\n')[0];
      push(firstBreak);
      push(text.split(/\s{2,}|[|·•]/)[0]);
      push(text);
    }
    return lines;
  }

  function toolMenuItems(doc, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const d = resolveDoc(doc);
    if (!d) return [];
    // Light DOM first; the bounded shadow walk only runs when nothing matched.
    let containers = queryAll(d, TOOL_MENU_CONTAINER_SELECTORS);
    if (!containers.length) containers = queryAllDeep(d, TOOL_MENU_CONTAINER_SELECTORS);
    let items = [];
    for (let i = 0; i < containers.length; i++) {
      items = items.concat(queryAll(containers[i], MENU_ITEM_SELECTORS));
    }
    items = dedupe(items);
    const visible = items.filter(isVisible);
    if (visible.length) return visible;
    // An animating overlay can have no layout yet: attached items whose
    // ancestors are not hidden still count. aria-hidden templates never do.
    const attached = items.filter(function (el) { return !hasHiddenAncestor(el); });
    if (attached.length) return attached;
    if (opts.diagnostic === true || opts.strict === false) {
      return dedupe(queryAll(d, MENU_ITEM_SELECTORS)).filter(isVisible);
    }
    return [];
  }

  // Active tool chips are removable chips whose aria-label starts with
  // "Deselect" (live proof: Create image -> "Deselect Images",
  // Deep research -> "Deselect Deep research").
  function toolChipLabels(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    // Light DOM first; the bounded shadow walk only runs when nothing matched.
    let chips = dedupe(queryAll(d, TOOL_CHIP_SELECTORS)).filter(isVisible);
    if (!chips.length) chips = dedupe(queryAllDeep(d, TOOL_CHIP_SELECTORS)).filter(isVisible);
    const labels = [];
    for (let i = 0; i < chips.length; i++) {
      const chip = chips[i];
      let label = '';
      try {
        label = chip.getAttribute('aria-label') || '';
      } catch (_) {
        label = '';
      }
      if (!label) label = readText(chip, 200);
      label = normalizeText(label, 200).replace(/^deselect\s+/i, '');
      if (label && labels.indexOf(label) === -1) labels.push(label);
    }
    return labels;
  }

  // Chip matching is per-tool: "Deselect Videos" must never verify
  // "Create image". The old /image|video|music/ catch-all did exactly that.
  function toolChipMatches(chipLabel, wanted) {
    const chip = normalizeToolLabel(chipLabel);
    const needle = normalizeToolLabel(wanted);
    if (!chip || !needle) return false;
    const spec = resolveToolSpec(wanted);
    const aliases = [];
    if (spec) {
      aliases.push(normalizeToolLabel(spec.label));
      for (let i = 0; i < spec.chipAliases.length; i++) aliases.push(normalizeToolLabel(spec.chipAliases[i]));
    } else {
      aliases.push(needle);
    }
    for (let i = 0; i < aliases.length; i++) {
      const alias = aliases[i];
      if (!alias) continue;
      if (chip === alias) return true;
      if ((' ' + chip + ' ').indexOf(' ' + alias + ' ') !== -1) return true;
    }
    return false;
  }

  function isToolActive(doc, label) {
    const chips = toolChipLabels(doc);
    for (let i = 0; i < chips.length; i++) {
      if (toolChipMatches(chips[i], label)) return true;
    }
    return false;
  }

  function toolItemDisabled(item) {
    let node = item;
    for (let depth = 0; node && depth < 6; depth += 1) {
      if (node.disabled === true) return true;
      let aria = null;
      try {
        aria = node.getAttribute ? node.getAttribute('aria-disabled') : null;
      } catch (_) {
        aria = null;
      }
      if (aria === 'true') return true;
      if (classListContains(node, 'disabled')) return true;
      node = node.parentElement;
    }
    return false;
  }

  function descendantIdentity(item) {
    if (!isElement(item) || typeof item.querySelectorAll !== 'function') return '';
    const parts = [];
    const nodes = queryAll(item, ['[data-test-id]', '[id]', '[jslog]', '[data-jslog]']);
    for (let i = 0; i < nodes.length && parts.length < 8; i++) {
      const node = nodes[i];
      parts.push(
        (node.getAttribute('data-test-id') || '') + ' ' +
        (node.getAttribute('id') || '') + ' ' +
        (node.getAttribute('jslog') || '') + ' ' +
        (node.getAttribute('data-jslog') || '')
      );
    }
    return parts.join(' ');
  }

  // Layered resolution: exact label, prefix, all-token, then data-test-id and
  // jslog. Disabled and upsell rows are reported, never returned as clickable.
  function resolveToolMenuItem(doc, label, options) {
    const spec = resolveToolSpec(label);
    const wanted = normalizeToolLabel(spec ? spec.label : label);
    const result = { status: 'missing', item: null, container: null, spec: spec };
    if (!wanted) return result;

    const entries = [];
    const items = toolMenuItems(doc, options);
    for (let i = 0; i < items.length; i++) {
      const lines = menuItemLabelLines(items[i]);
      if (lines.length) entries.push({ item: items[i], lines: lines });
    }

    function classify(entry) {
      if (toolItemDisabled(entry.item)) return 'disabled';
      for (let lineIndex = 0; lineIndex < entry.lines.length; lineIndex++) {
        if (TOOL_UPSELL_RE.test(entry.lines[lineIndex] || '')) return 'upsell';
      }
      return 'ok';
    }

    function settle(entry) {
      const status = classify(entry);
      result.status = status;
      result.item = entry.item;
      result.container = closestSafe(entry.item, TOOL_MENU_CONTAINER_SELECTORS.join(', ')) || null;
      return result;
    }

    function matches(entry, mode) {
      for (let j = 0; j < entry.lines.length; j++) {
        const line = normalizeToolLabel(entry.lines[j]);
        if (!line) continue;
        if (mode === 'exact' && line === wanted) return true;
        if (mode === 'prefix' && line.indexOf(wanted) === 0) return true;
        if (mode === 'tokens') {
          const tokens = wanted.split(' ').filter(Boolean);
          if (tokens.length > 1 && tokens.every(function (token) { return (' ' + line + ' ').indexOf(' ' + token + ' ') !== -1; })) return true;
        }
      }
      return false;
    }

    // Prefer a live exact match over a disabled/upsell duplicate row. If only
    // non-ok exact rows exist, remember the first so the caller gets the
    // precise disabled/upsell status instead of a generic missing.
    let exactFallback = null;
    for (let i = 0; i < entries.length; i++) {
      if (!matches(entries[i], 'exact')) continue;
      if (classify(entries[i]) === 'ok') return settle(entries[i]);
      if (!exactFallback) exactFallback = entries[i];
    }
    if (exactFallback) return settle(exactFallback);
    for (let i = 0; i < entries.length; i++) {
      if (classify(entries[i]) !== 'ok') continue;
      if (matches(entries[i], 'prefix')) return settle(entries[i]);
    }
    for (let i = 0; i < entries.length; i++) {
      if (classify(entries[i]) !== 'ok') continue;
      if (matches(entries[i], 'tokens')) return settle(entries[i]);
    }
    if (spec) {
      for (let i = 0; i < entries.length; i++) {
        if (classify(entries[i]) !== 'ok') continue;
        const hay = (
          (attrOf(entries[i].item, 'data-test-id') || '') + ' ' +
          (attrOf(entries[i].item, 'id') || '') + ' ' +
          descendantIdentity(entries[i].item)
        ).toLowerCase();
        let found = false;
        for (let j = 0; j < spec.testIds.length; j++) {
          if (hay.indexOf(String(spec.testIds[j]).toLowerCase()) !== -1) { found = true; break; }
        }
        if (found) return settle(entries[i]);
      }
      if (spec.jslog) {
        const byJslog = menuItemByJslog(entries.map(function (entry) { return entry.item; }), spec.jslog);
        if (byJslog) {
          for (let i = 0; i < entries.length; i++) {
            if (entries[i].item === byJslog) return settle(entries[i]);
          }
        }
      }
    }
    return result;
  }

  function findToolMenuItem(doc, label) {
    return resolveToolMenuItem(doc, label).item;
  }

  // Checked state inside an open menu: the fallback for tools that render no
  // removable chip. Generic `.active` is excluded (hover uses it too).
  function toolMenuItemState(doc, label) {
    const resolved = resolveToolMenuItem(doc, label);
    if (!resolved.item || resolved.status === 'missing') return { found: false, checked: false };
    const item = resolved.item;
    const probes = [item];
    const closest = closestSafe(item, '[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"], [role="option"], button');
    if (closest && closest !== item) probes.push(closest);
    let checked = false;
    for (let i = 0; i < probes.length; i++) {
      const probe = probes[i];
      if (attrOf(probe, 'aria-checked') === 'true') checked = true;
      if (attrOf(probe, 'aria-selected') === 'true') checked = true;
      if (attrOf(probe, 'aria-pressed') === 'true') checked = true;
    }
    if (!checked) checked = queryAll(item, TOOL_ITEM_ACTIVE_SELECTORS).length > 0;
    return { found: true, checked: checked };
  }

  function clickToolMenuItem(doc, label) {
    const resolved = resolveToolMenuItem(doc, label);
    if (!resolved.item || resolved.status !== 'ok') {
      return { ok: false, reason: resolved.status === 'disabled' ? 'item_disabled' : resolved.status === 'upsell' ? 'item_upsell' : 'tool_unavailable' };
    }
    const interactive = 'button, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], a[href], gem-menu-item, mat-option, .mat-mdc-menu-item';
    const target = matchesSelector(resolved.item, interactive)
      ? resolved.item
      : (closestSafe(resolved.item, interactive) || resolved.item);
    try {
      target.click();
      return { ok: true, item: target };
    } catch (_) {
      return { ok: false, reason: 'click_failed' };
    }
  }

  // Deep Research plan card, detected on any surface (the live proof saw it in
  // an ordinary chat, not only in Task mode).
  function findDeepResearchPlan(doc) {
    const d = resolveDoc(doc);
    if (!d) return { present: false };
    const host = queryFirstVisible(d, DEEP_RESEARCH_PLAN_SELECTORS) || queryFirst(d, DEEP_RESEARCH_PLAN_SELECTORS);
    if (!host) return { present: false };
    // The generic "Start" rung must never select an upsell row, a deny/edit
    // control or any other non-start control: the label must positively read
    // as an approval/start action.
    const startCandidates = visibleFirst(queryAll(host, DEEP_RESEARCH_START_SELECTORS));
    let start = null;
    for (let i = 0; i < startCandidates.length; i++) {
      const candidate = startCandidates[i];
      const label = getElementLabel(candidate);
      if (!isApprovalCandidateLabel(label)) continue;
      if (isDisabledControl(candidate)) continue;
      start = candidate;
      break;
    }
    const edit = queryFirstVisible(host, DEEP_RESEARCH_EDIT_SELECTORS);
    const cancel = queryFirstVisible(host, DEEP_RESEARCH_CANCEL_SELECTORS);
    const tryAgain = queryFirstVisible(host, DEEP_RESEARCH_TRY_AGAIN_SELECTORS);
    // Live plan widget carries style="--fuse-duration: 15000ms" and auto-starts
    // without a click. Expose the fuse so the driver's auto-start grace covers
    // the real countdown instead of surfacing requires_action too early.
    let fuseDurationMs = 0;
    const styleAttr = attrOf(host, 'style') || '';
    const fuseMatch = /--fuse-duration\s*:\s*(\d+(?:\.\d+)?)\s*ms/i.exec(styleAttr);
    if (fuseMatch) {
      const parsed = Number(fuseMatch[1]);
      if (isFinite(parsed) && parsed > 0 && parsed <= 120000) fuseDurationMs = Math.round(parsed);
    }
    if (!fuseDurationMs) {
      const fuseAttr = Number(attrOf(host, 'data-fuse-duration'));
      if (isFinite(fuseAttr) && fuseAttr > 0 && fuseAttr <= 120000) fuseDurationMs = Math.round(fuseAttr);
    }
    return {
      present: true,
      host: host,
      startButton: start,
      startEnabled: !!start && !isDisabledControl(start),
      editButton: edit,
      cancelButton: cancel,
      tryAgainButton: tryAgain,
      fuseDurationMs: fuseDurationMs,
      planText: readText(host, 600)
    };
  }

  // The report may be a Canvas-style immersive panel, not a model-response
  // turn: completion and extraction fall back to this host.
  function getDeepResearchReport(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    return queryFirstVisible(d, DEEP_RESEARCH_REPORT_SELECTORS);
  }

  // The rendered report body inside the report host (live:
  // `.presented-response-container`), excluding toolbar labels and the
  // "Show thinking" scratchpad when present. Falls back to the host itself for
  // legacy/mock report nodes.
  function getDeepResearchReportContent(hostOrDoc) {
    if (!hostOrDoc) return null;
    let host = null;
    if (isElement(hostOrDoc)) host = hostOrDoc;
    else host = getDeepResearchReport(hostOrDoc);
    if (!host) return null;
    // Respect selector priority: prefer the report body container even when a
    // broader fallback later in the ladder also matches an outer wrapper.
    for (let i = 0; i < DEEP_RESEARCH_REPORT_CONTENT_SELECTORS.length; i++) {
      const selector = DEEP_RESEARCH_REPORT_CONTENT_SELECTORS[i];
      let matches = [];
      try {
        matches = Array.from(host.querySelectorAll(selector));
      } catch (_) {
        matches = [];
      }
      const visible = matches.filter(isVisible);
      if (visible.length) return visible[visible.length - 1];
    }
    return host;
  }

  // Live Deep Research processing-card state. `completed` is positive
  // evidence (`gem-processing-card[role="status"].completed`); `running` is a
  // visible processing card that is not completed yet.
  function getDeepResearchReportState(doc) {
    const d = resolveDoc(doc);
    if (!d) return {present: false, completed: false, running: false};
    const cards = queryAll(d, DEEP_RESEARCH_PROCESSING_CARD_SELECTORS).filter(isVisible);
    if (!cards.length) return {present: false, completed: false, running: false};
    let completed = false;
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const className = typeof card.className === 'string' ? card.className : '';
      if (classListContains(card, 'completed') ||
          /(?:^|\s)completed(?:\s|$)/.test(className) ||
          attrOf(card, 'data-completed') === 'true') {
        completed = true;
      }
    }
    return {present: true, completed: completed, running: !completed};
  }

  function toElementArray(input) {
    if (!input) return [];
    if (Array.isArray(input)) return input.filter(isElement);
    if (typeof input.nodeType !== 'number' && typeof input.length === 'number' && typeof input !== 'string') {
      return Array.prototype.filter.call(input, isElement);
    }
    if (isElement(input)) {
      const own = matchesSelector(input, MENU_ITEM_SELECTORS.join(', ')) ? [input] : [];
      return dedupe(own.concat(queryAll(input, MENU_ITEM_SELECTORS)));
    }
    if (input.nodeType === 9 && typeof input.querySelectorAll === 'function') {
      return dedupe(queryAll(input, MENU_ITEM_SELECTORS));
    }
    return [];
  }

  function menuItemByText(input, text) {
    const needle = normalizeText(text, 500).toLowerCase();
    if (!needle) return null;
    const items = toElementArray(input);
    let partial = null;
    for (let i = 0; i < items.length; i++) {
      const label = readText(items[i], 2000).toLowerCase();
      if (!label) continue;
      if (label === needle) return items[i];
      if (!partial && label.indexOf(needle) !== -1) partial = items[i];
    }
    return partial;
  }

  function decodeBase64Bytes(value) {
    if (typeof globalThis.atob !== 'function') return null;
    const clean = String(value == null ? '' : value)
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .replace(/[^A-Za-z0-9+/=]/g, '');
    if (!clean) return null;
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    try {
      const binary = globalThis.atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch (_) {
      return null;
    }
  }

  function encodeVarint(value) {
    let number = Number(value);
    if (!Number.isFinite(number) || number < 0) return null;
    const bytes = [];
    while (number > 127) {
      bytes.push((number & 127) | 128);
      number = Math.floor(number / 128);
    }
    bytes.push(number);
    return bytes;
  }

  function containsBytes(haystack, needle) {
    if (!haystack || !needle || needle.length === 0 || haystack.length < needle.length) return false;
    outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return true;
    }
    return false;
  }

  function menuItemByJslog(input, code) {
    const needle = String(code == null ? '' : code).trim();
    if (!needle) return null;
    const items = toElementArray(input);
    const varint = encodeVarint(needle);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      // The jslog code may live on the row or on a descendant (icon/tile).
      const carriers = [item].concat(queryAll(item, ['[jslog]', '[data-jslog]']));
      for (let c = 0; c < carriers.length; c++) {
        const carrier = carriers[c];
        const attributes = ['jslog', 'data-jslog'];
        for (let j = 0; j < attributes.length; j++) {
          let raw = null;
          try {
            raw = carrier.getAttribute(attributes[j]);
          } catch (_) {
            raw = null;
          }
          if (!raw) continue;
          if (raw.indexOf(needle) !== -1) return item;
          const bytes = decodeBase64Bytes(raw);
          if (!bytes) continue;
          if (varint && containsBytes(bytes, varint)) return item;
          let text = '';
          for (let k = 0; k < bytes.length; k++) text += String.fromCharCode(bytes[k]);
          if (text.indexOf(needle) !== -1) return item;
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Alerts, status, auth presence and block pages
  // ---------------------------------------------------------------------------

  function getAlertHosts(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const hosts = sortDocumentOrder(dedupe(queryAll(d, ALERT_SELECTORS)));
    return preferVisible(hosts);
  }

  function getErrorMessages(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const direct = queryAll(d, ERROR_SELECTORS);
    const textual = getAlertHosts(d).filter(function (host) {
      return /error|failed|failure|something went wrong|try again|unable to|couldn.t|quota|too many requests|rate limit/i.test(readText(host, 1000));
    });
    return sortDocumentOrder(dedupe(direct.concat(textual)));
  }

  function getStatusIndicators(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    return dedupe(queryAll(d, STATUS_INDICATOR_SELECTORS)).filter(isVisible);
  }

  function hasAccountControl(doc) {
    const d = resolveDoc(doc);
    return !!(d && queryFirst(d, ACCOUNT_CONTROL_SELECTORS));
  }

  function hasSignInControl(doc) {
    const d = resolveDoc(doc);
    return !!(d && queryFirst(d, SIGN_IN_CONTROL_SELECTORS));
  }

  function getAuthPresence(doc) {
    return { account: hasAccountControl(doc), signIn: hasSignInControl(doc) };
  }

  function isSorryPage(doc) {
    const d = resolveDoc(doc);
    if (!d) return false;
    const url = getDocUrl(d) || '';
    if (/\/sorry(?:\/|$|\?)/i.test(url)) return true;
    if (queryFirst(d, SORRY_MARKERS)) return true;
    const title = typeof d.title === 'string' ? d.title : '';
    return /unusual traffic|captcha/i.test(title);
  }

  // ---------------------------------------------------------------------------
  // Tasks surface: Chat/Task composer toggle and task-state helpers
  //
  // Live probe: Task is a composer mode, not a page. The Chat/Task toggle is a
  // gem-segmented-button with aria-pressed buttons labelled "Chat"/"Task" and
  // only exists in a normal new chat (not Temporary Chat). /tasks redirects to
  // /app; /scheduled is a separate recurring-tasks page and is never clicked by
  // any helper here. Task answers render in the normal response DOM.
  // ---------------------------------------------------------------------------

  function getElementLabel(el) {
    if (!isElement(el)) return '';
    let label = '';
    if (typeof el.getAttribute === 'function') {
      try {
        label = el.getAttribute('aria-label') || '';
      } catch (_) {
        label = '';
      }
    }
    if (!label) label = readText(el, 300);
    return normalizeText(label, 300).toLowerCase();
  }

  function labelHasWord(label, word) {
    if (!label || !word) return false;
    const escaped = String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^a-z0-9])' + escaped + '([^a-z0-9]|$)', 'i').test(label);
  }

  function classifySurfaceLabel(label) {
    const text = normalizeText(label, 300).toLowerCase();
    if (!text) return 'unknown';
    for (let i = 0; i < TASK_SURFACE_LABEL_WORDS.length; i++) {
      if (labelHasWord(text, TASK_SURFACE_LABEL_WORDS[i])) return 'task';
    }
    for (let i = 0; i < CHAT_SURFACE_LABEL_WORDS.length; i++) {
      if (labelHasWord(text, CHAT_SURFACE_LABEL_WORDS[i])) return 'chat';
    }
    return 'unknown';
  }

  function isPressedControl(el) {
    if (!isElement(el) || typeof el.getAttribute !== 'function') return false;
    try {
      if (el.getAttribute('aria-pressed') === 'true') return true;
      if (el.getAttribute('aria-selected') === 'true') return true;
      if (el.getAttribute('aria-checked') === 'true') return true;
      const current = el.getAttribute('aria-current');
      if (current && current !== 'false') return true;
    } catch (_) {
      return false;
    }
    return classListContains(el, 'selected') ||
      classListContains(el, 'active') ||
      classListContains(el, 'is-selected') ||
      classListContains(el, 'mdc-segmented-button__segment--selected') ||
      classListContains(el, 'mat-button-toggle-checked');
  }

  function isDisabledControl(el) {
    if (!isElement(el)) return true;
    if (el.disabled) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return true;
    return false;
  }

  function classifySurfaceOptions(options) {
    const result = { chat: null, task: null, active: null };
    for (let i = 0; i < options.length; i++) {
      const surface = classifySurfaceLabel(getElementLabel(options[i]));
      if (surface === 'chat' && !result.chat) result.chat = options[i];
      else if (surface === 'task' && !result.task) result.task = options[i];
    }
    const chatPressed = !!(result.chat && isPressedControl(result.chat));
    const taskPressed = !!(result.task && isPressedControl(result.task));
    if (chatPressed && taskPressed) result.active = null; // ambiguous: fail closed
    else if (taskPressed) result.active = 'task';
    else if (chatPressed) result.active = 'chat';
    return result;
  }

  // Returns { chat, task, active } where chat/task are the toggle buttons and
  // active is "chat" | "task" | null (null when absent or ambiguous).
  function getSurfaceButtons(doc) {
    const d = resolveDoc(doc);
    if (!d) return { chat: null, task: null, active: null };
    let options = [];
    const toggles = queryAll(d, SURFACE_TOGGLE_SELECTORS);
    for (let i = 0; i < toggles.length; i++) {
      options = options.concat(queryAll(toggles[i], SURFACE_OPTION_SELECTORS));
    }
    options = dedupe(options).filter(isVisible);
    let result = classifySurfaceOptions(options);
    if (!result.chat && !result.task) {
      const globalOptions = dedupe(queryAll(d, SURFACE_OPTION_SELECTORS)).filter(isVisible);
      if (globalOptions.length) result = classifySurfaceOptions(globalOptions);
    }
    return result;
  }

  function findSurfaceToggle(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const buttons = getSurfaceButtons(d);
    if (!buttons.task) return null; // fail closed: no Task option, no toggle
    const direct = queryFirstVisible(d, SURFACE_TOGGLE_SELECTORS);
    if (direct) {
      if (!buttons.chat || typeof direct.contains !== 'function' || direct.contains(buttons.chat) || direct.contains(buttons.task)) return direct;
    }
    return closestSafe(buttons.task, SURFACE_SWITCH_HOST_SELECTORS.join(', ')) || buttons.task.parentElement || null;
  }

  function findSurfaceSwitch(doc) {
    return findSurfaceToggle(doc);
  }

  function getSurfaceSwitchState(doc) {
    const d = resolveDoc(doc);
    const buttons = getSurfaceButtons(d);
    const options = [];
    if (buttons.chat) {
      options.push({ el: buttons.chat, label: getElementLabel(buttons.chat), surface: 'chat', pressed: isPressedControl(buttons.chat) });
    }
    if (buttons.task) {
      options.push({ el: buttons.task, label: getElementLabel(buttons.task), surface: 'task', pressed: isPressedControl(buttons.task) });
    }
    return {
      surface: buttons.active || 'unknown',
      activeEl: buttons.active === 'task' ? buttons.task : buttons.active === 'chat' ? buttons.chat : null,
      options: options
    };
  }

  function normalizeSurfaceName(value) {
    const text = normalizeText(value, 100).toLowerCase();
    if (!text) return null;
    if (labelHasWord(text, 'task')) return 'task';
    if (labelHasWord(text, 'chat')) return 'chat';
    return null;
  }

  function findSurfaceButton(doc, surface) {
    const target = normalizeSurfaceName(surface);
    if (!target) return null;
    const buttons = getSurfaceButtons(doc);
    return buttons[target] || null;
  }

  // Locates the requested Chat/Task button and clicks it once. Returns false
  // when the toggle is absent, the target is unknown, or the click throws.
  // Callers must re-read isTaskSurfaceActive() afterwards; this helper does not
  // assume the UI honored the click. It never touches /scheduled navigation.
  function selectSurface(doc, surface) {
    const target = normalizeSurfaceName(surface);
    if (!target) return false;
    const button = findSurfaceButton(doc, target);
    if (!button || isDisabledControl(button)) return false;
    if (isPressedControl(button)) return true;
    try {
      button.click();
      return true;
    } catch (_) {
      return false;
    }
  }

  // Fail closed: true only when the Chat/Task toggle exists and Task is the
  // single pressed option. No toggle (Temporary Chat, an existing conversation,
  // a non-composer page) means false, never a guess.
  function isTaskSurfaceActive(doc) {
    const d = resolveDoc(doc);
    if (!d) return false;
    const buttons = getSurfaceButtons(d);
    if (!buttons.task) return false;
    return buttons.active === 'task';
  }

  function temporaryChatQueryParam(d) {
    if (!d || !d.location || typeof d.location.search !== 'string') return false;
    if (typeof URLSearchParams !== 'function') return false;
    try {
      const params = new URLSearchParams(d.location.search);
      const keys = ['temporary', 'temp', 'temporary_chat'];
      for (let i = 0; i < keys.length; i++) {
        const value = params.get(keys[i]);
        if (value === '' || value === '1' || value === 'true') return true;
      }
    } catch (_) {
      // Ignore malformed query strings.
    }
    return false;
  }

  // Finer-grained than the boolean: the driver must not act on the heuristic
  // alone. 'explicit' and 'url' are positive evidence; 'heuristic' is the
  // documented /app composer shape that is also true while a normal new chat
  // is still rendering.
  function findTemporaryChatOnControl(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    return queryFirstVisible(d, TEMPORARY_CHAT_ON_CONTROL_SELECTORS);
  }

  function temporaryChatEvidence(doc) {
    const d = resolveDoc(doc);
    if (!d) return 'none';
    // Live `chat-window.is-temporary-chat` survives after send even when the
    // header "Turn off temporary chat" button disappears.
    if (queryFirstVisible(d, TEMPORARY_CHAT_INDICATORS)) return 'explicit';
    if (temporaryChatQueryParam(d)) return 'url';
    // Positive normal-chat evidence: the "Chat/Task" toggle or the
    // "Turn on temporary chat" control only exist outside Temporary Chat.
    const buttons = getSurfaceButtons(d);
    if (buttons.chat || buttons.task) return 'none';
    if (findTemporaryChatOnControl(d)) return 'none';
    // The toggle only exists in a normal new chat. Toggle absence plus an /app
    // composer is the observed Temporary Chat shape; never extend this guess
    // to conversation URLs, /image or other pages.
    const path = d.location && typeof d.location.pathname === 'string' ? d.location.pathname : '';
    if (path !== '/app' && path !== '/app/') return 'none';
    return findEditorInfo(d).el ? 'heuristic' : 'none';
  }

  function isTemporaryChat(doc) {
    return temporaryChatEvidence(doc) !== 'none';
  }

  // Clickable, non-navigating control: buttons, role=button, switches and chips
  // only by default. An anchor can unload/orphan the job, so it is refused
  // unless a caller explicitly opts in for a safe same-origin New chat link
  // and has already verified the composer is empty (exitTemporaryChat).
  function isSafeNewChatAnchor(el) {
    if (!isElement(el)) return false;
    const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
    if (tag !== 'a') return false;
    const label = normalizeText(
      attrOf(el, 'aria-label') || attrOf(el, 'title') || readText(el, 200),
      200
    );
    if (!/^(?:new chat|start a new chat)$/i.test(label)) return false;
    const href = attrOf(el, 'href');
    if (!href) return true;
    // Live New chat is `<a aria-label="New chat" href="/app">`. Only allow a
    // strictly same-origin Gemini /app target; refuse external/path-escape URLs.
    const trimmed = String(href).trim();
    return /^(?:\/app\/?|https:\/\/gemini\.google\.com\/app\/?)(?:[?#].*)?$/i.test(trimmed);
  }

  function clickableControl(el, options) {
    if (!isElement(el) || !isVisible(el)) return null;
    const opts = options && typeof options === 'object' ? options : {};
    const control = closestSafe(el, 'button, [role="button"], [role="switch"], gem-chip');
    const candidate = control || el;
    const tag = typeof candidate.tagName === 'string' ? candidate.tagName.toLowerCase() : '';
    if (tag === 'a') {
      if (opts.allowSafeNewChatAnchor !== true) return null;
      if (!isSafeNewChatAnchor(candidate)) return null;
    }
    if (isDisabledControl(candidate)) return null;
    return candidate;
  }

  function findTemporaryChatExit(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const matches = queryAll(d, TEMPORARY_CHAT_EXIT_SELECTORS);
    for (let i = 0; i < matches.length; i++) {
      const control = clickableControl(matches[i]);
      if (control) return control;
    }
    return null;
  }

  function findNewChatControl(doc, options) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const opts = options && typeof options === 'object' ? options : {};
    const linkOpts = opts.allowSafeNewChatAnchor === true ? {allowSafeNewChatAnchor: true} : undefined;
    const matches = queryAll(d, NEW_CHAT_CONTROL_SELECTORS);
    // Prefer non-anchor controls first so an in-page button/SPA action wins
    // when both exist; live only exposes `<a aria-label="New chat">`.
    const controls = [];
    const links = [];
    for (let i = 0; i < matches.length; i++) {
      const candidate = matches[i];
      const tag = typeof candidate.tagName === 'string' ? candidate.tagName.toLowerCase() : '';
      if (tag === 'a') {
        if (linkOpts) {
          const control = clickableControl(candidate, linkOpts);
          if (control) links.push(control);
        }
      } else {
        controls.push(candidate);
      }
    }
    for (let i = 0; i < controls.length; i++) {
      const control = clickableControl(controls[i]);
      if (control) return control;
    }
    return links.length ? links[0] : null;
  }

  function isScheduledPage(doc) {
    const d = resolveDoc(doc);
    if (!d) return false;
    const url = getDocUrl(d) || '';
    if (/\/scheduled(?:\/|$|[?#])/i.test(url)) return true;
    const path = d.location && typeof d.location.pathname === 'string' ? d.location.pathname : '';
    return /^\/scheduled(?:\/|$)/i.test(path);
  }

  // Discovery only: returns visible Tasks/Scheduled navigation links, visible
  // first. /scheduled is a separate recurring-tasks page and must not be
  // auto-clicked, so callers should check isScheduledPage() before navigating.
  function getTasksSidebarLinks(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const links = sortDocumentOrder(dedupe(queryAll(d, TASKS_SIDEBAR_LINK_SELECTORS)));
    return visibleFirst(links);
  }

  function findTaskComposerInfo(doc) {
    const d = resolveDoc(doc);
    const frontend = detectFrontend(d);
    const buttons = getSurfaceButtons(d);
    const base = { el: null, kind: null, frontend: frontend, surface: buttons.active };
    if (!d || !isTaskSurfaceActive(d)) return base;
    const matches = queryAll(d, TASK_COMPOSER_SELECTORS);
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      const surface = resolveEditableSurface(match) || (matchesSelector(match, '.ql-editor, textarea') ? match : null);
      if (surface && isVisible(surface)) return { el: surface, kind: 'task', frontend: frontend, surface: 'task' };
    }
    const info = findEditorInfo(d);
    if (info.el) return { el: info.el, kind: info.kind || 'generic', frontend: info.frontend, surface: 'task' };
    return base;
  }

  function findTaskComposer(doc) {
    return findTaskComposerInfo(doc).el;
  }

  function findTaskCreateButton(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return null;
    const matches = queryAll(d, TASK_CREATE_BUTTON_SELECTORS);
    return firstVisible(matches) || (matches.length ? matches[0] : null);
  }

  function taskStatusRegions(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return preferVisible(dedupe(queryAll(d, TASK_STATUS_REGION_SELECTORS)));
  }

  function getTaskStatusText(doc) {
    const regions = taskStatusRegions(doc);
    const parts = [];
    for (let i = 0; i < regions.length && parts.length < 3; i++) {
      const text = readText(regions[i], 300);
      if (text && parts.indexOf(text) === -1) parts.push(text);
    }
    return parts.join(' | ');
  }

  function getTaskProgressText(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return '';
    const parts = [];
    const status = getTaskStatusText(d);
    if (status) parts.push(status);
    const labelled = dedupe(queryAll(d, [
      '[aria-label*="In progress" i]',
      '[aria-label*="Running" i]',
      '[aria-label*="Working" i]',
      '[role="tooltip"]'
    ]));
    for (let i = 0; i < labelled.length && parts.length < 6; i++) {
      const label = getElementLabel(labelled[i]);
      if (label && parts.indexOf(label) === -1) parts.push(label);
    }
    return parts.join(' | ');
  }

  function getTaskProgressIndicators(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return dedupe(queryAll(d, TASK_PROGRESS_SELECTORS)).filter(isVisible);
  }

  function getTaskVmIndicators(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return dedupe(queryAll(d, TASK_VM_SELECTORS)).filter(isVisible);
  }

  function getTaskApprovalHosts(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return preferVisible(dedupe(queryAll(d, TASK_APPROVAL_SELECTORS)));
  }

  // An approval control is a start-like label that is not a deny/edit/retry
  // control and not an upsell row ("Upgrade to continue" must never be clicked).
  const APPROVAL_DENY_RE = /cancel|deny|decline|dismiss|not now|edit|try again without|go back|\bback\b|\breject\b|\bstop\b|\bdelete\b|\bremove\b|\bclose\b/i;
  const APPROVAL_START_RE = /approve|allow|accept|continue|confirm|start|run|yes|submit|proceed|resume/i;
  const TASK_RESUME_RE = /resume|continue|proceed|restart|unpause|run again|try again|retry|approve|allow|accept|confirm|start/i;

  function isApprovalCandidateLabel(label) {
    const text = normalizeText(label, 300);
    if (!text) return false;
    if (APPROVAL_DENY_RE.test(text)) return false;
    if (TOOL_UPSELL_RE.test(text)) return false;
    return APPROVAL_START_RE.test(text);
  }

  function isResumeCandidateLabel(label) {
    const text = normalizeText(label, 300);
    if (!text) return false;
    if (APPROVAL_DENY_RE.test(text)) return false;
    if (TOOL_UPSELL_RE.test(text)) return false;
    // The Deep Research plan's own Start button is handled by the plan ladder,
    // not by the parked-task resume path.
    if (/\bstart\s+research\b/i.test(text)) return false;
    return TASK_RESUME_RE.test(text);
  }

  function approvalHosts(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    return preferVisible(dedupe(queryAll(d, TASK_APPROVAL_SELECTORS)));
  }

  function controlButtonsIn(scopes) {
    const buttons = [];
    const list = Array.isArray(scopes) ? scopes : [];
    for (let i = 0; i < list.length; i++) {
      const scope = list[i];
      if (!isElement(scope)) continue;
      const matches = queryAll(scope, ['button', 'gem-button button', '[role="button"]']);
      // The scope itself may be the button (for example a needs-user chip).
      if (matchesSelector(scope, 'button, [role="button"]')) matches.push(scope);
      for (let j = 0; j < matches.length; j++) buttons.push(matches[j]);
    }
    return dedupe(buttons);
  }

  function findApprovalButtonIn(hosts) {
    const buttons = controlButtonsIn(hosts);
    const candidates = [];
    for (let i = 0; i < buttons.length; i++) {
      const label = getElementLabel(buttons[i]);
      if (!isApprovalCandidateLabel(label)) continue;
      candidates.push(buttons[i]);
    }
    const unique = dedupe(candidates).filter(function (el) { return !isDisabledControl(el); });
    return firstVisible(unique) || (unique.length ? unique[0] : null);
  }

  function findTaskResumeButton(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const approval = approvalHosts(d);
    const parked = preferVisible(dedupe(queryAll(d, TASK_PARKED_SELECTORS)));
    const signalled = preferVisible(dedupe(queryAll(d, TASK_NEEDS_USER_SELECTORS)).concat(queryAll(d, TASK_STATUS_REGION_SELECTORS)));
    const scopes = dedupe(approval.concat(parked, signalled));
    if (!scopes.length) return null;
    const candidates = [];
    for (let i = 0; i < scopes.length; i++) {
      const scoped = [];
      const hinted = queryAll(scopes[i], TASK_RESUME_BUTTON_HINT_SELECTORS);
      for (let j = 0; j < hinted.length; j++) {
        const el = hinted[j];
        const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
        if (tag === 'a') continue;
        const control = closestSafe(el, 'button, [role="button"], gem-button button') || el;
        scoped.push(control);
      }
      const buttons = controlButtonsIn([scopes[i]]);
      for (let j = 0; j < buttons.length; j++) {
        const button = buttons[j];
        const label = getElementLabel(button);
        if (label) {
          if (!isResumeCandidateLabel(label)) continue;
          scoped.push(button);
          continue;
        }
        // An unlabeled control is only accepted when it is an explicit
        // resume/continue-task hint inside the scoped host.
        const hint = (
          (attrOf(button, 'data-test-id') || '') + ' ' +
          (attrOf(button, 'aria-label') || '')
        ).toLowerCase();
        if (!/resume|continue[\s_-]*task/.test(hint)) continue;
        scoped.push(button);
      }
      for (let j = 0; j < scoped.length; j++) candidates.push(scoped[j]);
    }
    const unique = dedupe(candidates).filter(function (el) {
      if (isDisabledControl(el) || !isVisible(el)) return false;
      const label = getElementLabel(el);
      if (label && (APPROVAL_DENY_RE.test(label) || TOOL_UPSELL_RE.test(label))) return false;
      return true;
    });
    return firstVisible(unique) || (unique.length ? unique[0] : null);
  }

  // Reject/deny is its own ladder: the approval ladder includes "start", so it
  // must never be reused for a deny click. Deny is only resolved inside a
  // positive approval host, never from arbitrary page buttons.
  function findTaskDenyButton(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    const hosts = approvalHosts(d);
    if (!hosts.length) return null;
    const buttons = controlButtonsIn(hosts);
    const candidates = [];
    for (let j = 0; j < buttons.length; j++) {
      const label = getElementLabel(buttons[j]);
      if (!label) continue;
      if (TOOL_UPSELL_RE.test(label)) continue;
      if (/^(?:cancel|deny|decline|dismiss|reject|not now)\b/i.test(label) ||
          /\b(?:cancel|deny|decline|reject)\b/i.test(label)) {
        candidates.push(buttons[j]);
      }
    }
    const unique = dedupe(candidates).filter(function (el) { return !isDisabledControl(el); });
    return firstVisible(unique) || (unique.length ? unique[0] : null);
  }

  function findTaskApprovalButton(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return null;
    const hosts = getTaskApprovalHosts(d);
    // When an approval host exists it is the authority: no enabled start-like
    // control inside it means there is no approval button, never a fall-through
    // to an arbitrary whole-page button.
    if (hosts.length > 0) return findApprovalButtonIn(hosts);
    return null;
  }

  // Task attention evidence that survives the Chat/Task toggle resetting after
  // a send: once a task is known to be in flight, these hosts still identify an
  // approval, auth, parked or error state without isTaskSurfaceActive().
  function getTaskAttention(doc) {
    const d = resolveDoc(doc);
    const empty = {
      approvalHosts: 0,
      approvalButton: null,
      resumeButton: null,
      needsUser: false,
      parked: false,
      error: false,
      auth: false,
      running: false
    };
    if (!d) return empty;
    const hosts = approvalHosts(d);
    const button = hosts.length > 0 ? findApprovalButtonIn(hosts) : null;
    const resumeButton = findTaskResumeButton(d);
    const needsUserSignals = preferVisible(dedupe(queryAll(d, TASK_NEEDS_USER_SELECTORS)));
    const parkedSignals = preferVisible(dedupe(queryAll(d, TASK_PARKED_SELECTORS)));
    const errorSignals = preferVisible(dedupe(queryAll(d, TASK_ERROR_SELECTORS)));
    const authSignals = preferVisible(dedupe(queryAll(d, TASK_AUTH_SELECTORS)));
    return {
      approvalHosts: hosts.length,
      approvalButton: button,
      resumeButton: resumeButton,
      needsUser: hosts.length > 0 || button !== null || needsUserSignals.length > 0,
      parked: parkedSignals.length > 0 || (resumeButton !== null && button === null),
      error: errorSignals.length > 0,
      auth: authSignals.length > 0,
      running: !!findStopButton(d)
    };
  }

  function getTaskConversationRoot(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return null;
    return queryFirstVisible(d, TASK_CONVERSATION_SELECTORS) ||
      queryFirstVisible(d, TASK_SURFACE_ROOT_SELECTORS) ||
      getConversationRoot(d);
  }

  function getTaskReport(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return null;
    return queryFirstVisible(d, TASK_REPORT_SELECTORS) || queryFirst(d, TASK_REPORT_SELECTORS);
  }

  function getTaskCompletionSignals(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return dedupe(queryAll(d, TASK_COMPLETION_SELECTORS)).filter(isVisible);
  }

  function getTaskErrorSignals(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return preferVisible(dedupe(queryAll(d, TASK_ERROR_SELECTORS)));
  }

  function getTaskNeedsUserSignals(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return preferVisible(dedupe(queryAll(d, TASK_NEEDS_USER_SELECTORS)));
  }

  function getTaskParkedSignals(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return preferVisible(dedupe(queryAll(d, TASK_PARKED_SELECTORS)));
  }

  function getTaskAuthSignals(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return [];
    return preferVisible(dedupe(queryAll(d, TASK_AUTH_SELECTORS)));
  }

  function taskNeedsApproval(doc) {
    if (getTaskApprovalHosts(doc).length > 0) return true;
    return !!findTaskApprovalButton(doc);
  }

  function taskNeedsAuth(doc) {
    return getTaskAuthSignals(doc).length > 0;
  }

  function taskNeedsUser(doc) {
    if (taskNeedsApproval(doc) || taskNeedsAuth(doc)) return true;
    if (getTaskNeedsUserSignals(doc).length > 0) return true;
    return /needs your|requires approval|waiting for you|action required/i.test(getTaskProgressText(doc));
  }

  function taskIsParked(doc) {
    if (getTaskParkedSignals(doc).length > 0) return true;
    return /paused|waiting|parked|on hold|queued/i.test(getTaskProgressText(doc));
  }

  function taskHasError(doc) {
    return getTaskErrorSignals(doc).length > 0;
  }

  function taskIsRunning(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return false;
    if (taskHasError(d) || taskNeedsUser(d) || taskIsParked(d)) return false;
    if (findStopButton(d)) return true;
    if (getTaskProgressIndicators(d).length > 0) return true;
    return /thinking|working|running|in progress|processing|executing/i.test(getTaskProgressText(d));
  }

  function taskIsComplete(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return false;
    if (taskHasError(d) || taskNeedsUser(d) || taskIsParked(d) || taskIsRunning(d)) return false;
    if (getTaskCompletionSignals(d).length > 0) return true;
    // Task answers render in the normal response DOM: accept the chat
    // completion evidence (complete footer, body, non-empty toolbar, no stop).
    const assistants = getAssistantResponseHosts(d);
    const last = assistants.length ? assistants[assistants.length - 1] : null;
    if (!last) return false;
    const footer = getAssistantFooter(last);
    if (!footer || !footerIsComplete(footer)) return false;
    if (!getAssistantBody(last) || hasStoppedMarker(last)) return false;
    return isToolbarNonEmpty(getAssistantToolbar(last));
  }

  function describeTaskSurface(doc) {
    const d = resolveDoc(doc);
    const buttons = getSurfaceButtons(d);
    const toggle = findSurfaceToggle(d);
    return {
      description: TASK_SURFACE_DESCRIPTION,
      toggle: !!toggle,
      buttons: {
        chat: buttons.chat ? getElementLabel(buttons.chat) : null,
        task: buttons.task ? getElementLabel(buttons.task) : null,
        active: buttons.active
      },
      active: isTaskSurfaceActive(d),
      temporaryChat: isTemporaryChat(d),
      scheduledPage: isScheduledPage(d),
      composer: !!findTaskComposer(d),
      statusText: getTaskProgressText(d),
      progress: getTaskProgressIndicators(d).length,
      vm: getTaskVmIndicators(d).length,
      approval: getTaskApprovalHosts(d).length,
      needsUser: getTaskNeedsUserSignals(d).length,
      needsAuth: getTaskAuthSignals(d).length,
      parked: getTaskParkedSignals(d).length,
      error: getTaskErrorSignals(d).length,
      complete: getTaskCompletionSignals(d).length,
      running: taskIsRunning(d),
      finished: taskIsComplete(d),
      report: !!getTaskReport(d)
    };
  }

  // ---------------------------------------------------------------------------
  // Public surface
  // ---------------------------------------------------------------------------

  const api = {
    version: VERSION,
    SELECTORS: SELECTORS,
    TOOL_SPECS: TOOL_SPECS,
    MEDIA_DOWNLOAD_MENU_LABEL_RE: MEDIA_DOWNLOAD_MENU_LABEL_RE,
    queryAll: queryAll,
    queryFirst: queryFirst,
    queryAllDeep: queryAllDeep,
    isVisible: isVisible,
    isEditable: isEditable,
    detectFrontend: detectFrontend,
    findEditor: findEditor,
    findEditorInfo: findEditorInfo,
    findSendControls: findSendControls,
    findStopButton: findStopButton,
    getUserQueryHosts: getUserQueryHosts,
    getAssistantResponseHosts: getAssistantResponseHosts,
    getTurnArticles: getTurnArticles,
    getConversationRoot: getConversationRoot,
    getConversationId: getConversationId,
    captureBaseline: captureBaseline,
    findByTurnBaseline: findByTurnBaseline,
    getAssistantBody: getAssistantBody,
    getAssistantFooter: getAssistantFooter,
    footerIsComplete: footerIsComplete,
    hasStoppedMarker: hasStoppedMarker,
    getAssistantToolbar: getAssistantToolbar,
    isToolbarNonEmpty: isToolbarNonEmpty,
    getThoughtsContainers: getThoughtsContainers,
    getCitationChips: getCitationChips,
    getGeneratedImage: getGeneratedImage,
    getFileInputs: getFileInputs,
    getFilePreviewHosts: getFilePreviewHosts,
    getFilePreview: getFilePreview,
    findDownloadImageButton: findDownloadImageButton,
    findMediaDownloadButton: findMediaDownloadButton,
    findMediaMenuButton: findMediaMenuButton,
    modeMenuButton: modeMenuButton,
    modeMenuItems: modeMenuItems,
    toolMenuButton: toolMenuButton,
    toolMenuItems: toolMenuItems,
    toolChipLabels: toolChipLabels,
    resolveToolSpec: resolveToolSpec,
    toolRequiresNewChat: toolRequiresNewChat,
    isToolActive: isToolActive,
    resolveToolMenuItem: resolveToolMenuItem,
    toolMenuItemState: toolMenuItemState,
    findToolMenuItem: findToolMenuItem,
    clickToolMenuItem: clickToolMenuItem,
    findDeepResearchPlan: findDeepResearchPlan,
    getDeepResearchReport: getDeepResearchReport,
    getDeepResearchReportContent: getDeepResearchReportContent,
    getDeepResearchReportState: getDeepResearchReportState,
    findTemporaryChatOnControl: findTemporaryChatOnControl,
    menuItemByText: menuItemByText,
    menuItemByJslog: menuItemByJslog,
    getAlertHosts: getAlertHosts,
    getErrorMessages: getErrorMessages,
    getStatusIndicators: getStatusIndicators,
    hasAccountControl: hasAccountControl,
    hasSignInControl: hasSignInControl,
    getAuthPresence: getAuthPresence,
    isSorryPage: isSorryPage,
    taskSurfaceDescription: TASK_SURFACE_DESCRIPTION,
    getSurfaceButtons: getSurfaceButtons,
    findSurfaceToggle: findSurfaceToggle,
    findSurfaceSwitch: findSurfaceSwitch,
    getSurfaceSwitchState: getSurfaceSwitchState,
    findSurfaceButton: findSurfaceButton,
    selectSurface: selectSurface,
    isTaskSurfaceActive: isTaskSurfaceActive,
    temporaryChatEvidence: temporaryChatEvidence,
    isTemporaryChat: isTemporaryChat,
    findTemporaryChatExit: findTemporaryChatExit,
    findNewChatControl: findNewChatControl,
    isScheduledPage: isScheduledPage,
    getTasksSidebarLinks: getTasksSidebarLinks,
    findTaskComposer: findTaskComposer,
    findTaskComposerInfo: findTaskComposerInfo,
    findTaskCreateButton: findTaskCreateButton,
    taskStatusRegions: taskStatusRegions,
    getTaskStatusText: getTaskStatusText,
    getTaskProgressText: getTaskProgressText,
    getTaskProgressIndicators: getTaskProgressIndicators,
    getTaskVmIndicators: getTaskVmIndicators,
    getTaskApprovalHosts: getTaskApprovalHosts,
    findTaskApprovalButton: findTaskApprovalButton,
    findTaskResumeButton: findTaskResumeButton,
    findTaskDenyButton: findTaskDenyButton,
    getTaskAttention: getTaskAttention,
    getTaskConversationRoot: getTaskConversationRoot,
    getTaskReport: getTaskReport,
    getTaskCompletionSignals: getTaskCompletionSignals,
    getTaskErrorSignals: getTaskErrorSignals,
    getTaskNeedsUserSignals: getTaskNeedsUserSignals,
    getTaskParkedSignals: getTaskParkedSignals,
    getTaskAuthSignals: getTaskAuthSignals,
    taskNeedsApproval: taskNeedsApproval,
    taskNeedsAuth: taskNeedsAuth,
    taskNeedsUser: taskNeedsUser,
    taskIsParked: taskIsParked,
    taskHasError: taskHasError,
    taskIsRunning: taskIsRunning,
    taskIsComplete: taskIsComplete,
    describeTaskSurface: describeTaskSurface
  };

  globalThis.GeminiAdviceSelectors = api;
})();
