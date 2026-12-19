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

  const ASSISTANT_FOOTER_SELECTORS = freezeList([
    '.response-footer',
    'response-footer',
    '[data-test-id="response-footer"]',
    'message-actions',
    '.message-actions',
    '[data-test-id="message-actions"]',
    '.response-actions',
    '.action-bar',
    '.buttons-container'
  ]);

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

  const DOWNLOAD_IMAGE_BUTTON_SELECTORS = freezeList([
    'button[aria-label="Download full size image"]',
    '[data-test-id="download-generated-image-button"]',
    'button[aria-label*="Download" i]'
  ]);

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
    'button[aria-label*="tool" i]',
    'button[aria-label="Tools"]',
    'button[aria-label*="More" i]',
    '.tool-menu-button',
    '[role="button"][aria-haspopup="menu"][aria-label*="tool" i]'
  ]);

  const MENU_ITEM_SELECTORS = freezeList([
    '[role="menuitemradio"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    'mat-option',
    '.mat-mdc-menu-item',
    'gem-menu-item'
  ]);

  // Tool menus ("Upload & tools"): the live menu exposes Search Google,
  // Create image/video/music, Canvas (under More tools), Deep research and
  // Guided learning. Item identity is the exact visible label plus the jslog
  // code from the research; upsell entries are never clicked.
  const TOOL_MENU_CONTAINER_SELECTORS = freezeList([
    '[role="menu"]',
    '.mat-mdc-menu-panel',
    '.cdk-overlay-pane',
    '[data-test-id*="tool-menu"]',
    '[data-test-id*="upload-menu"]'
  ]);

  const TOOL_CHIP_SELECTORS = freezeList([
    '[aria-label^="Deselect" i]',
    'button[aria-label^="Deselect" i]',
    'gem-chip[aria-label^="Deselect" i]'
  ]);

  const TOOL_UPSELL_RE = /\b(upgrade|upsell|subscribe|subscription|premium|pro plan|ultra|get more|learn more|try pro|try ultra|buy|purchase)\b/i;

  const TOOL_SPECS = Object.freeze([
    Object.freeze({ id: 'search', label: 'Search Google', aliases: freezeList(['search google', 'google search']), jslog: null, parent: null, requiresNewChat: false }),
    Object.freeze({ id: 'deep_research', label: 'Deep research', aliases: freezeList(['deep research', 'deep-research']), jslog: '251250', parent: null, requiresNewChat: true }),
    Object.freeze({ id: 'canvas', label: 'Canvas', aliases: freezeList(['canvas']), jslog: '251249', parent: 'More tools' }),
    Object.freeze({ id: 'create_image', label: 'Create image', aliases: freezeList(['create image', 'create image, video or music', 'image']), jslog: '271906', parent: null, requiresNewChat: false }),
    Object.freeze({ id: 'create_video', label: 'Create video', aliases: freezeList(['create video']), jslog: null, parent: null, requiresNewChat: false }),
    Object.freeze({ id: 'create_music', label: 'Create music', aliases: freezeList(['create music']), jslog: null, parent: null, requiresNewChat: false }),
    Object.freeze({ id: 'guided_learning', label: 'Guided learning', aliases: freezeList(['guided learning']), jslog: '272446', parent: null, requiresNewChat: false })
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

  const TEMPORARY_CHAT_INDICATORS = freezeList([
    '[data-test-id*="temporary-chat"]',
    '[data-test-id*="temporary"]',
    '[data-test-id="temp-chat"]',
    '[aria-label*="Temporary chat" i]',
    'button[aria-label*="Temporary chat" i]',
    'a[aria-label*="Temporary chat" i]',
    '[class*="temporary-chat"]',
    '[class*="temporary_chat"]',
    'gem-chip[aria-label*="Temporary" i]'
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
    modeMenuButton: MODE_MENU_BUTTON_SELECTORS,
    modeMenuItems: MODE_MENU_ITEM_SELECTORS,
    toolMenuButton: TOOL_MENU_BUTTON_SELECTORS,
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
    return queryFirstVisible(host, ASSISTANT_FOOTER_SELECTORS) || queryFirst(host, ASSISTANT_FOOTER_SELECTORS);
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

  function findDownloadImageButton(scope) {
    const root = scope && typeof scope.querySelectorAll === 'function' ? scope : resolveDoc(scope);
    if (!root) return null;
    const buttons = queryAll(root, DOWNLOAD_IMAGE_BUTTON_SELECTORS);
    return firstVisible(buttons) || (buttons.length ? buttons[0] : null);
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

  function toolMenuButton(doc) {
    const d = resolveDoc(doc);
    if (!d) return null;
    return queryFirstVisible(d, TOOL_MENU_BUTTON_SELECTORS) || queryFirst(d, TOOL_MENU_BUTTON_SELECTORS);
  }

  function normalizeToolLabel(value) {
    return normalizeText(value, 200).toLowerCase().replace(/[\s_]+/g, ' ');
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
        if (spec.aliases[j] === needle) return spec;
      }
    }
    return null;
  }

  // Candidate labels for one menu item: its aria-label and the first line of
  // its visible text (menu descriptions follow the label on later lines).
  function menuItemLabelLines(item) {
    const lines = [];
    if (!isElement(item)) return lines;
    try {
      const aria = item.getAttribute('aria-label');
      if (aria) lines.push(normalizeText(aria, 300));
    } catch (_) {
      // Attribute reads are best effort.
    }
    const text = readText(item, 1000);
    if (text) {
      lines.push(text);
      const first = normalizeText(text.split(/\s{2,}|[|·•]/)[0], 300);
      if (first && first !== text) lines.push(first);
    }
    return lines;
  }

  function toolMenuItems(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const containers = queryAll(d, TOOL_MENU_CONTAINER_SELECTORS);
    let items = [];
    for (let i = 0; i < containers.length; i++) {
      items = items.concat(queryAll(containers[i], MENU_ITEM_SELECTORS));
    }
    items = dedupe(items).filter(isVisible);
    if (!items.length) items = dedupe(queryAll(d, MENU_ITEM_SELECTORS)).filter(isVisible);
    return items;
  }

  // Active tool chips are removable chips whose aria-label starts with
  // "Deselect" (live proof: Create image -> "Deselect Images",
  // Deep research -> "Deselect Deep research").
  function toolChipLabels(doc) {
    const d = resolveDoc(doc);
    if (!d) return [];
    const chips = dedupe(queryAll(d, TOOL_CHIP_SELECTORS)).filter(isVisible);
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

  function toolChipMatches(chipLabel, wanted) {
    const chip = normalizeToolLabel(chipLabel);
    const needle = normalizeToolLabel(wanted);
    if (!chip || !needle) return false;
    if (chip === needle || chip.indexOf(needle) !== -1) return true;
    const spec = resolveToolSpec(wanted);
    if (!spec) return false;
    for (let i = 0; i < spec.aliases.length; i++) {
      if (chip.indexOf(spec.aliases[i]) !== -1) return true;
    }
    if (spec.id === 'create_image' && /image|video|music/.test(chip)) return true;
    return false;
  }

  function isToolActive(doc, label) {
    const chips = toolChipLabels(doc);
    for (let i = 0; i < chips.length; i++) {
      if (toolChipMatches(chips[i], label)) return true;
    }
    return false;
  }

  // Exact label (or the researched jslog code) only; upsell rows are skipped
  // even when their label contains the requested words.
  function findToolMenuItem(doc, label) {
    const spec = resolveToolSpec(label);
    const wanted = normalizeToolLabel(spec ? spec.label : label);
    if (!wanted) return null;
    const items = toolMenuItems(doc);
    const usable = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (isDisabledControl(item)) continue;
      const lines = menuItemLabelLines(item);
      if (!lines.length) continue;
      // Judge upsell on the item's own label only: a legitimate tool whose
      // description mentions "learn more" must still be selectable.
      const primary = lines[0] || '';
      if (TOOL_UPSELL_RE.test(primary)) continue;
      usable.push({ item: item, lines: lines });
    }
    for (let i = 0; i < usable.length; i++) {
      for (let j = 0; j < usable[i].lines.length; j++) {
        if (normalizeToolLabel(usable[i].lines[j]) === wanted) return usable[i].item;
      }
    }
    for (let i = 0; i < usable.length; i++) {
      for (let j = 0; j < usable[i].lines.length; j++) {
        if (normalizeToolLabel(usable[i].lines[j]).indexOf(wanted) === 0) return usable[i].item;
      }
    }
    if (spec && spec.jslog) {
      const byJslog = menuItemByJslog(usable.map(function (entry) { return entry.item; }), spec.jslog);
      if (byJslog) return byJslog;
    }
    return null;
  }

  function clickToolMenuItem(doc, label) {
    const item = findToolMenuItem(doc, label);
    if (!item) return { ok: false, reason: 'tool_unavailable' };
    try {
      item.click();
      return { ok: true };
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
    const start = queryFirstVisible(host, DEEP_RESEARCH_START_SELECTORS) || queryFirst(host, DEEP_RESEARCH_START_SELECTORS);
    const edit = queryFirstVisible(host, DEEP_RESEARCH_EDIT_SELECTORS);
    const cancel = queryFirstVisible(host, DEEP_RESEARCH_CANCEL_SELECTORS);
    const tryAgain = queryFirstVisible(host, DEEP_RESEARCH_TRY_AGAIN_SELECTORS);
    return {
      present: true,
      host: host,
      startButton: start,
      startEnabled: !!start && !isDisabledControl(start),
      editButton: edit,
      cancelButton: cancel,
      tryAgainButton: tryAgain,
      planText: readText(host, 600)
    };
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
      const attributes = ['jslog', 'data-jslog'];
      for (let j = 0; j < attributes.length; j++) {
        let raw = null;
        try {
          raw = item.getAttribute(attributes[j]);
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

  function isTemporaryChat(doc) {
    const d = resolveDoc(doc);
    if (!d) return false;
    if (queryFirstVisible(d, TEMPORARY_CHAT_INDICATORS)) return true;
    if (d.location && typeof d.location.search === 'string' && typeof URLSearchParams === 'function') {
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
    }
    const buttons = getSurfaceButtons(d);
    if (buttons.chat || buttons.task) return false;
    // The toggle only exists in a normal new chat. Toggle absence plus an /app
    // composer is the observed Temporary Chat shape; never extend this guess
    // to conversation URLs or other pages.
    const path = d.location && typeof d.location.pathname === 'string' ? d.location.pathname : '';
    if (path !== '/app' && path !== '/app/') return false;
    return !!findEditorInfo(d).el;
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

  function findApprovalButtonIn(hosts) {
    const candidates = [];
    const list = Array.isArray(hosts) ? hosts : [];
    for (let i = 0; i < list.length; i++) {
      const buttons = queryAll(list[i], ['button', 'gem-button button', '[role="button"]']);
      for (let j = 0; j < buttons.length; j++) {
        const label = getElementLabel(buttons[j]);
        if (!label) continue;
        if (/cancel|deny|decline|dismiss|not now|edit|try again without/i.test(label)) continue;
        if (/approve|allow|accept|continue|confirm|start|run|yes|submit|proceed/i.test(label)) candidates.push(buttons[j]);
      }
    }
    const unique = dedupe(candidates).filter(function (el) { return !isDisabledControl(el); });
    return firstVisible(unique) || (unique.length ? unique[0] : null);
  }

  function findTaskApprovalButton(doc) {
    const d = resolveDoc(doc);
    if (!d || !isTaskSurfaceActive(d)) return null;
    const candidates = queryAll(d, TASK_APPROVAL_BUTTON_SELECTORS);
    const hosts = getTaskApprovalHosts(d);
    const fromHosts = findApprovalButtonIn(hosts);
    const unique = dedupe(candidates).filter(function (el) { return !isDisabledControl(el); });
    return fromHosts || firstVisible(unique) || (unique.length ? unique[0] : null);
  }

  // Task attention evidence that survives the Chat/Task toggle resetting after
  // a send: once a task is known to be in flight, these hosts still identify an
  // approval, auth, parked or error state without isTaskSurfaceActive().
  function getTaskAttention(doc) {
    const d = resolveDoc(doc);
    const empty = {
      approvalHosts: 0,
      approvalButton: null,
      needsUser: false,
      parked: false,
      error: false,
      auth: false,
      running: false
    };
    if (!d) return empty;
    const hosts = preferVisible(dedupe(queryAll(d, TASK_APPROVAL_SELECTORS)));
    const directButtons = dedupe(queryAll(d, TASK_APPROVAL_BUTTON_SELECTORS)).filter(function (el) {
      return !isDisabledControl(el);
    });
    const button = findApprovalButtonIn(hosts) || firstVisible(directButtons) || (directButtons.length ? directButtons[0] : null);
    const needsUserSignals = preferVisible(dedupe(queryAll(d, TASK_NEEDS_USER_SELECTORS)));
    const parkedSignals = preferVisible(dedupe(queryAll(d, TASK_PARKED_SELECTORS)));
    const errorSignals = preferVisible(dedupe(queryAll(d, TASK_ERROR_SELECTORS)));
    const authSignals = preferVisible(dedupe(queryAll(d, TASK_AUTH_SELECTORS)));
    return {
      approvalHosts: hosts.length,
      approvalButton: button,
      needsUser: hosts.length > 0 || button !== null || directButtons.length > 0 || needsUserSignals.length > 0,
      parked: parkedSignals.length > 0,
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
    queryAll: queryAll,
    queryFirst: queryFirst,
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
    modeMenuButton: modeMenuButton,
    modeMenuItems: modeMenuItems,
    toolMenuButton: toolMenuButton,
    toolMenuItems: toolMenuItems,
    toolChipLabels: toolChipLabels,
    resolveToolSpec: resolveToolSpec,
    isToolActive: isToolActive,
    findToolMenuItem: findToolMenuItem,
    clickToolMenuItem: clickToolMenuItem,
    findDeepResearchPlan: findDeepResearchPlan,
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
    isTemporaryChat: isTemporaryChat,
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
