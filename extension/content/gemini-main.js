/*
 * Gemini MAIN-world passive network observer and page-world bridge.
 *
 * Classic content script: no imports/exports. Loaded at document_start in the
 * MAIN world after selectors.js and gemini-parser.js (manifest order). It never
 * drives the UI, never sends a request of its own and never replays tokens: it
 * only observes the page's own generation traffic and helps the ISOLATED
 * driver attach already-materialized files to the page's hidden file input.
 *
 * What it hooks (all non-destructive, all fail-open):
 *   - window.fetch: the original fetch is called first and its own Response
 *     promise is returned unchanged. For a matching generation request the
 *     response is cloned and the clone is drained (cancelled at the byte cap),
 *     so the page keeps its original body.
 *   - XMLHttpRequest.prototype.open/send: the URL and method are remembered in
 *     a WeakMap; readystatechange/loadend listeners read responseText once the
 *     request is DONE. No request field is ever changed.
 *
 * Relevant transports (URL path substrings, allowlisted hosts only):
 *   /StreamGenerate  -> "stream-generate"
 *   /processSession  -> "web-channel"
 *   /batchexecute    -> "batchexecute"
 *
 * Messages (window.postMessage, same window, same origin):
 *
 *   Inbound (ISOLATED -> MAIN):
 *     {channel:"gemini-advice", type:"INIT", nonce}
 *     {channel:"gemini-advice", type:"PING", requestId?}
 *     {channel:"gemini-advice", type:"ATTACH_FILES", requestId,
 *      files:[{name, mime, dataBase64}]}
 *     {channel:"gemini-advice", type:"INSERT_PROMPT", requestId, text}
 *     {channel:"gemini-advice", type:"FETCH_BLOB", requestId, url, maxBytes}
 *
 *   Outbound (MAIN -> ISOLATED), envelope
 *     {channel:"gemini-advice", source:"main", nonce?, type}:
 *     MAIN_READY   {}  (the driver answers by (re)sending INIT)
 *     INIT_ACK     {protocol, parser, selectors, attachments}
 *     PONG         {requestId?}
 *     ATTACH_RESULT{requestId?, ok, count, error?}
 *     INSERT_RESULT{requestId, ok, method?, readback?, error?}
 *     BLOB_RESULT  {requestId, ok, mime?, bytes?, dataBase64?, error?}
 *     STREAM_START {transport, host, path, method, status?}
 *     STREAM_SNAPSHOT
 *                  {transport, host, path, textLength, thoughtsLength,
 *                   frames, errors, bytes, complete, terminalMarker?,
 *                   conversationId?, preview?}
 *     STREAM_END   {transport, host, path, method, status?, bytes, frames,
 *                   errors, textLength, thoughtsLength, complete, capped,
 *                   reason}
 *
 *   The nonce is advisory correlation only, never a security boundary: the
 *   page shares the MAIN world and can forge anything. Messages are accepted
 *   only when event.source is this window and event.origin is this origin, and
 *   every field is schema/size checked before use.
 *
 * Privacy: no cookies, authorization headers, request bodies, prompts or full
 * URLs leave the observer. Events carry the host and pathname only (no query
 * string), bounded counters, a <=1 KiB tail preview of the parsed answer and
 * fixed error codes. Stream bodies are capped at 2 MiB and event payloads stay
 * far below the 32 KiB advisory cap.
 *
 * Diagnostics: globalThis.__geminiAdviceMain = {install, observerState}.
 *
 * No timers and no polling: everything is driven by page network events,
 * stream reads and window messages.
 */
(function (global) {
  "use strict";

  if (global.__geminiAdviceMain && global.__geminiAdviceMain.__geminiAdviceMain === true) {
    // Same document, second injection: reuse the first instance.
    try {
      global.__geminiAdviceMain.install();
    } catch (_) {
      // A broken prior instance must not take the page down.
    }
    return;
  }

  const VERSION = 1;
  const PROTOCOL_VERSION = 1;
  const CHANNEL = "gemini-advice";
  const SOURCE_MAIN = "main";

  const LIMITS = Object.freeze({
    MAX_NONCE_CHARS: 128,
    MAX_REQUEST_ID_CHARS: 128,
    MAX_PATH_CHARS: 256,
    MAX_CONVERSATION_ID_CHARS: 128,
    MAX_PREVIEW_CHARS: 1024,
    MAX_STREAM_BYTES: 2 * 1024 * 1024,
    MAX_XHR_BODY_CHARS: 2 * 1024 * 1024,
    MAX_SNAPSHOTS_PER_STREAM: 64,
    SNAPSHOT_FRAME_STEP: 8,
    SNAPSHOT_TEXT_STEP: 2048,
    MAX_FILES: 10,
    MAX_FILE_BYTES: 100 * 1024 * 1024,
    MAX_TOTAL_BYTES: 200 * 1024 * 1024,
    MAX_FILENAME_CHARS: 200,
    MAX_MIME_CHARS: 120,
    MAX_BLOB_URL_CHARS: 4096,
    MAX_BLOB_BYTES: 16 * 1024 * 1024
  });

  const TRANSPORTS = Object.freeze({
    STREAM_GENERATE: "stream-generate",
    WEB_CHANNEL: "web-channel",
    BATCHEXECUTE: "batchexecute"
  });

  const TRANSPORT_PATHS = Object.freeze([
    ["/streamgenerate", TRANSPORTS.STREAM_GENERATE],
    ["/processsession", TRANSPORTS.WEB_CHANNEL],
    ["/batchexecute", TRANSPORTS.BATCHEXECUTE]
  ]);

  const HOST_ALLOWLIST = Object.freeze([
    "gemini.google.com",
    "geminiweb-pa.clients6.google.com"
  ]);

  const MESSAGE = Object.freeze({
    INIT: "INIT",
    PING: "PING",
    ATTACH_FILES: "ATTACH_FILES",
    INSERT_PROMPT: "INSERT_PROMPT",
    FETCH_BLOB: "FETCH_BLOB",
    INIT_ACK: "INIT_ACK",
    MAIN_READY: "MAIN_READY",
    PONG: "PONG",
    ATTACH_RESULT: "ATTACH_RESULT",
    INSERT_RESULT: "INSERT_RESULT",
    BLOB_RESULT: "BLOB_RESULT",
    STREAM_START: "STREAM_START",
    STREAM_SNAPSHOT: "STREAM_SNAPSHOT",
    STREAM_END: "STREAM_END"
  });

  // Fixed strings only: raw page text never becomes an attachment error.
  const ATTACH_ERRORS = Object.freeze({
    INVALID_REQUEST: "invalid_request",
    INVALID_REQUEST_ID: "invalid_request_id",
    TOO_MANY_FILES: "too_many_files",
    INVALID_FILE: "invalid_file",
    FILE_TOO_LARGE: "file_too_large",
    TOTAL_TOO_LARGE: "total_too_large",
    INVALID_BASE64: "invalid_base64",
    NO_FILE_INPUT: "no_file_input",
    ASSIGN_FAILED: "assign_failed",
    DISPATCH_FAILED: "dispatch_failed",
    DOCUMENT_UNAVAILABLE: "document_unavailable",
    UNSUPPORTED: "unsupported"
  });

  const state = {
    installed: false,
    nonce: null,
    counters: {
      eventsPosted: 0,
      streamsStarted: 0,
      streamsEnded: 0,
      snapshotsPosted: 0,
      bytesObserved: 0,
      cappedStreams: 0,
      parseErrors: 0,
      attachRequests: 0,
      attachSuccesses: 0,
      attachFailures: 0,
      blobRequests: 0,
      blobSuccesses: 0,
      blobFailures: 0,
      ignoredMessages: 0,
      lastTransport: null,
      lastPath: null
    }
  };

  const fetchHook = { installed: false };
  const xhrHook = { installed: false };
  const messageHook = { installed: false };
  const xhrMeta = typeof WeakMap === "function" ? new WeakMap() : null;

  // ---------------------------------------------------------------------------
  // Environment helpers
  // ---------------------------------------------------------------------------

  function getWindow() {
    if (typeof window !== "undefined" && window) return window;
    return global;
  }

  function getLocation() {
    const win = getWindow();
    if (win && win.location) return win.location;
    if (typeof location !== "undefined") return location;
    return null;
  }

  function getDocument() {
    const win = getWindow();
    if (win && win.document) return win.document;
    if (typeof document !== "undefined") return document;
    return null;
  }

  function getOrigin() {
    const loc = getLocation();
    if (loc && typeof loc.origin === "string" && loc.origin) return loc.origin;
    return "*";
  }

  function getConstructor(name) {
    const win = getWindow();
    try {
      if (win && typeof win[name] === "function") return win[name];
    } catch (_) {
      // Fall through to the global lookup.
    }
    try {
      if (global && typeof global[name] === "function") return global[name];
    } catch (_) {
      // Missing constructor.
    }
    return null;
  }

  function getParserApi() {
    const api = global ? global.GeminiAdviceParser : null;
    return api && typeof api === "object" ? api : null;
  }

  function getSelectorsApi() {
    const api = global ? global.GeminiAdviceSelectors : null;
    return api && typeof api === "object" ? api : null;
  }

  // ---------------------------------------------------------------------------
  // Small validators and sanitizers
  // ---------------------------------------------------------------------------

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function numberOr(value, fallback) {
    return typeof value === "number" && isFinite(value) ? value : fallback;
  }

  function textLengthOf(value) {
    return typeof value === "string" ? value.length : 0;
  }

  function isPostablePrimitive(value) {
    if (value === null) return true;
    const type = typeof value;
    if (type === "string" || type === "boolean") return true;
    return type === "number" && isFinite(value);
  }

  function isValidNonce(value) {
    return typeof value === "string" && value.length > 0 &&
      value.length <= LIMITS.MAX_NONCE_CHARS && /^[\x21-\x7e]+$/.test(value);
  }

  function isValidRequestId(value) {
    return typeof value === "string" && value.length > 0 &&
      value.length <= LIMITS.MAX_REQUEST_ID_CHARS && /^[A-Za-z0-9_.:-]+$/.test(value);
  }

  function sanitizePath(value) {
    if (typeof value !== "string") return "";
    const text = value.length > LIMITS.MAX_PATH_CHARS ? value.slice(0, LIMITS.MAX_PATH_CHARS) : value;
    return text.replace(/[^\x20-\x7e]/g, "");
  }

  function normalizeMethod(value) {
    const text = typeof value === "string" ? value.toUpperCase() : "";
    return /^[A-Z]{1,16}$/.test(text) ? text : "GET";
  }

  function safeCode(value) {
    if (typeof value !== "string") return null;
    const match = /^[A-Za-z0-9_-]{1,64}$/.exec(value);
    return match ? match[0] : null;
  }

  // Keeps the tail (the newest text) and strips control characters.
  function capPreview(value) {
    if (typeof value !== "string" || value.length === 0) return "";
    const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
    if (clean.length <= LIMITS.MAX_PREVIEW_CHARS) return clean;
    return clean.slice(clean.length - LIMITS.MAX_PREVIEW_CHARS);
  }

  // ---------------------------------------------------------------------------
  // URL classification (host and path only; query strings are never retained)
  // ---------------------------------------------------------------------------

  function resolveUrl(value) {
    try {
      const loc = getLocation();
      const base = loc && typeof loc.href === "string" && loc.href ? loc.href : undefined;
      return new URL(String(value), base);
    } catch (_) {
      return null;
    }
  }

  function isAllowedHost(host) {
    const name = String(host || "").toLowerCase();
    if (!name) return false;
    for (let i = 0; i < HOST_ALLOWLIST.length; i += 1) {
      if (name === HOST_ALLOWLIST[i]) return true;
    }
    return name === "googleusercontent.com" || name.endsWith(".googleusercontent.com");
  }

  function classifyUrl(url) {
    if (!url || typeof url !== "object") return null;
    let host = "";
    let path = "";
    try {
      host = String(url.hostname || "").toLowerCase();
      path = String(url.pathname || "");
    } catch (_) {
      return null;
    }
    if (!isAllowedHost(host)) return null;
    const lower = path.toLowerCase();
    let transport = null;
    for (let i = 0; i < TRANSPORT_PATHS.length; i += 1) {
      if (lower.indexOf(TRANSPORT_PATHS[i][0]) !== -1) {
        transport = TRANSPORT_PATHS[i][1];
        break;
      }
    }
    if (!transport) return null;
    return { host: host, path: sanitizePath(path), transport: transport };
  }

  // ---------------------------------------------------------------------------
  // Outbound messages to the ISOLATED world
  // ---------------------------------------------------------------------------

  function postToIsolated(type, fields) {
    const win = getWindow();
    if (!win || typeof win.postMessage !== "function") return false;
    const message = {
      channel: CHANNEL,
      source: SOURCE_MAIN,
      type: type
    };
    if (state.nonce) message.nonce = state.nonce;
    if (fields && typeof fields === "object") {
      const keys = Object.keys(fields);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (key === "channel" || key === "source" || key === "type" || key === "nonce") continue;
        const value = fields[key];
        if (isPostablePrimitive(value)) message[key] = value;
      }
    }
    try {
      win.postMessage(message, getOrigin());
      state.counters.eventsPosted += 1;
      return true;
    } catch (_) {
      // An opaque origin can reject a concrete targetOrigin: retry narrowly.
      try {
        win.postMessage(message, "*");
        state.counters.eventsPosted += 1;
        return true;
      } catch (__) {
        return false;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stream observation shared by fetch and XHR
  // ---------------------------------------------------------------------------

  function createStreamContext(meta) {
    return {
      transport: meta.transport,
      host: meta.host,
      path: meta.path,
      method: meta.method,
      bytes: 0,
      frames: 0,
      errors: 0,
      snapshots: 0,
      lastSnapshotFrames: 0,
      lastSnapshotTextLength: 0,
      lastComplete: false,
      capped: false,
      finished: false,
      lastErrorCode: null
    };
  }

  function createParser(context) {
    const api = getParserApi();
    if (!api || typeof api.createStreamParser !== "function") return null;
    try {
      return api.createStreamParser({
        onError: function (detail) {
          if (!detail || typeof detail !== "object") return;
          const code = safeCode(detail.code);
          if (!code) return;
          context.errors += 1;
          context.lastErrorCode = code;
          state.counters.parseErrors += 1;
        }
      });
    } catch (_) {
      return null;
    }
  }

  function readParserState(parser) {
    if (!parser || typeof parser.state !== "function") return null;
    try {
      return parser.state();
    } catch (_) {
      return null;
    }
  }

  function readConversationId(parserState) {
    const frame = parserState && parserState.lastFrame;
    const id = frame && typeof frame === "object" ? frame.conversationId : null;
    if (typeof id !== "string" || id.length === 0 || id.length > LIMITS.MAX_CONVERSATION_ID_CHARS) return null;
    return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
  }

  function maybeSnapshot(context, parserState, force) {
    if (!context || context.finished || !parserState || typeof parserState !== "object") return;
    const frames = numberOr(parserState.frames, 0);
    const errors = numberOr(parserState.errors, context.errors);
    const textLength = numberOr(parserState.textLength, textLengthOf(parserState.text));
    const complete = parserState.complete === true;
    context.frames = frames;
    context.errors = errors;

    const enoughFrames = frames - context.lastSnapshotFrames >= LIMITS.SNAPSHOT_FRAME_STEP;
    const enoughText = textLength - context.lastSnapshotTextLength >= LIMITS.SNAPSHOT_TEXT_STEP;
    const completionChanged = complete && !context.lastComplete;
    const shouldPost = force || context.snapshots === 0 || completionChanged || enoughFrames || enoughText;
    if (!shouldPost) return;
    if (!force && context.snapshots >= LIMITS.MAX_SNAPSHOTS_PER_STREAM) return;

    const fields = {
      transport: context.transport,
      host: context.host,
      path: context.path,
      textLength: textLength,
      thoughtsLength: textLengthOf(parserState.thoughts),
      frames: frames,
      errors: errors,
      bytes: context.bytes,
      complete: complete
    };
    const marker = safeCode(parserState.terminalMarker);
    if (marker) fields.terminalMarker = marker;
    const conversationId = readConversationId(parserState);
    if (conversationId) fields.conversationId = conversationId;
    const preview = capPreview(parserState.text);
    if (preview) fields.preview = preview;

    if (postToIsolated(MESSAGE.STREAM_SNAPSHOT, fields)) {
      context.snapshots += 1;
      state.counters.snapshotsPosted += 1;
    }
    context.lastSnapshotFrames = frames;
    context.lastSnapshotTextLength = textLength;
    context.lastComplete = complete;
  }

  function finishStream(context, reason, parserState, status) {
    if (!context || context.finished) return;
    context.finished = true;
    state.counters.streamsEnded += 1;
    if (context.capped) state.counters.cappedStreams += 1;

    const fields = {
      transport: context.transport,
      host: context.host,
      path: context.path,
      method: context.method,
      bytes: context.bytes,
      frames: context.frames,
      errors: context.errors,
      textLength: 0,
      thoughtsLength: 0,
      complete: false,
      capped: context.capped === true,
      reason: safeCode(reason) || "done"
    };
    if (typeof status === "number" && isFinite(status)) fields.status = status;
    if (parserState && typeof parserState === "object") {
      fields.frames = numberOr(parserState.frames, context.frames);
      fields.errors = numberOr(parserState.errors, context.errors);
      fields.textLength = numberOr(parserState.textLength, 0);
      fields.thoughtsLength = textLengthOf(parserState.thoughts);
      fields.complete = parserState.complete === true;
    }
    postToIsolated(MESSAGE.STREAM_END, fields);
  }

  // ---------------------------------------------------------------------------
  // fetch hook
  // ---------------------------------------------------------------------------

  function describeFetchRequest(input, init) {
    let raw = "";
    if (typeof input === "string") raw = input;
    else if (input && typeof input.url === "string") raw = input.url;
    else if (input && typeof input.href === "string") raw = input.href;

    let method = "GET";
    if (init && typeof init === "object" && typeof init.method === "string") method = init.method;
    else if (input && typeof input.method === "string") method = input.method;

    const classified = classifyUrl(resolveUrl(raw));
    if (!classified) return null;
    return {
      transport: classified.transport,
      host: classified.host,
      path: classified.path,
      method: normalizeMethod(method)
    };
  }

  function installFetchHook() {
    if (fetchHook.installed) return true;
    const win = getWindow();
    if (!win || typeof win.fetch !== "function") return false;
    const originalFetch = win.fetch;
    if (originalFetch.__geminiAdviceWrapped === true) {
      fetchHook.installed = true;
      return true;
    }

    const wrappedFetch = function fetch(input, init) {
      // The page always gets the original promise and the original Response.
      const responsePromise = originalFetch.apply(win, arguments);
      try {
        const meta = describeFetchRequest(input, init);
        if (meta && responsePromise && typeof responsePromise.then === "function") {
          responsePromise.then(function (response) {
            try {
              observeFetchResponse(response, meta);
            } catch (_) {
              // Observation never affects the page.
            }
          }, function () {
            // A network rejection stays the page's business.
          });
        }
      } catch (_) {
        // Fail open: return the untouched promise.
      }
      return responsePromise;
    };

    try {
      wrappedFetch.__geminiAdviceWrapped = true;
    } catch (_) {
      // Cosmetic marker only.
    }
    try {
      win.fetch = wrappedFetch;
    } catch (_) {
      return false;
    }
    fetchHook.installed = true;
    return true;
  }

  function observeFetchResponse(response, meta) {
    if (!response || typeof response !== "object") return;
    const status = numberOr(response.status, 0);
    postToIsolated(MESSAGE.STREAM_START, {
      transport: meta.transport,
      host: meta.host,
      path: meta.path,
      method: meta.method,
      status: status
    });
    state.counters.streamsStarted += 1;
    state.counters.lastTransport = meta.transport;
    state.counters.lastPath = meta.path;

    const context = createStreamContext(meta);
    let body = null;
    try {
      body = response.body;
    } catch (_) {
      body = null;
    }
    if (!body || typeof response.clone !== "function") {
      finishStream(context, "no-body", null, status);
      return;
    }
    let clone = null;
    try {
      clone = response.clone();
    } catch (_) {
      clone = null;
    }
    if (!clone) {
      finishStream(context, "clone-failed", null, status);
      return;
    }
    drainResponseClone(clone, context, status);
  }

  function drainResponseClone(clone, context, status) {
    let reader = null;
    try {
      if (!clone.body || typeof clone.body.getReader !== "function") {
        finishStream(context, "no-body", null, status);
        return;
      }
      reader = clone.body.getReader();
    } catch (_) {
      finishStream(context, "reader-failed", null, status);
      return;
    }

    const parser = createParser(context);
    let settled = false;

    function release(cancel) {
      if (!reader) return;
      const current = reader;
      reader = null;
      if (cancel) {
        try {
          const pending = current.cancel();
          if (pending && typeof pending.catch === "function") pending.catch(function () {});
        } catch (_) {
          // The stream may already be closed.
        }
      }
      try {
        current.releaseLock();
      } catch (_) {
        // A locked stream is released by the pending read settling.
      }
    }

    function settle(reason) {
      if (settled) return;
      settled = true;
      try {
        let parserState = null;
        if (parser) {
          try {
            parser.end();
          } catch (_) {
            // The parser is fail-open; keep the end event.
          }
          parserState = readParserState(parser);
          if (parserState) maybeSnapshot(context, parserState, true);
        }
        finishStream(context, reason, parserState, status);
      } finally {
        // Always drain or cancel the clone branch so the page's tee never
        // buffers unread data.
        release(reason === "capped" || reason === "error");
      }
    }

    function pump() {
      let pending;
      try {
        pending = reader.read();
      } catch (_) {
        settle("error");
        return;
      }
      if (!pending || typeof pending.then !== "function") {
        settle("error");
        return;
      }
      pending.then(function (result) {
        try {
          if (!result || result.done) {
            settle(context.capped ? "capped" : "done");
            return;
          }
          const value = result.value;
          const size = value && typeof value.byteLength === "number" ? value.byteLength : 0;
          context.bytes += size;
          state.counters.bytesObserved += size;
          if (context.bytes > LIMITS.MAX_STREAM_BYTES) {
            context.capped = true;
            settle("capped");
            return;
          }
          if (parser) {
            try {
              parser.push(value);
            } catch (_) {
              // Fail-open parser: keep reading to the cap.
            }
            const parserState = readParserState(parser);
            if (parserState) maybeSnapshot(context, parserState, false);
          }
          pump();
        } catch (_) {
          settle("error");
        }
      }, function () {
        settle("error");
      });
    }

    pump();
  }

  // ---------------------------------------------------------------------------
  // XMLHttpRequest hook
  // ---------------------------------------------------------------------------

  function installXhrHook() {
    if (xhrHook.installed) return true;
    if (!xhrMeta) return false;
    const win = getWindow();
    const XHR = win && win.XMLHttpRequest;
    if (typeof XHR !== "function" || !XHR.prototype) return false;
    const proto = XHR.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    if (typeof originalOpen !== "function" || typeof originalSend !== "function") return false;
    if (originalOpen.__geminiAdviceWrapped === true) {
      xhrHook.installed = true;
      return true;
    }

    const wrappedOpen = function open(method, url) {
      try {
        const classified = classifyUrl(resolveUrl(url));
        if (classified) {
          xhrMeta.set(this, {
            transport: classified.transport,
            host: classified.host,
            path: classified.path,
            method: normalizeMethod(method),
            watched: false
          });
        } else {
          xhrMeta.delete(this);
        }
      } catch (_) {
        // Fail open.
      }
      return originalOpen.apply(this, arguments);
    };

    const wrappedSend = function send() {
      // XHR events are queued tasks, never synchronous, so watching right
      // after a successful send cannot miss an event. If send throws (invalid
      // state) nothing is watched and no dangling start event is posted.
      const result = originalSend.apply(this, arguments);
      try {
        const meta = xhrMeta.get(this);
        if (meta && !meta.watched) {
          meta.watched = true;
          watchXhr(this, meta);
        }
      } catch (_) {
        // Fail open.
      }
      return result;
    };

    try {
      wrappedOpen.__geminiAdviceWrapped = true;
      wrappedSend.__geminiAdviceWrapped = true;
    } catch (_) {
      // Cosmetic markers only.
    }
    try {
      // send first: a half-install without open is inert, the reverse is not.
      proto.send = wrappedSend;
      proto.open = wrappedOpen;
    } catch (_) {
      return false;
    }
    xhrHook.installed = true;
    return true;
  }

  function watchXhr(xhr, meta) {
    postToIsolated(MESSAGE.STREAM_START, {
      transport: meta.transport,
      host: meta.host,
      path: meta.path,
      method: meta.method
    });
    state.counters.streamsStarted += 1;
    state.counters.lastTransport = meta.transport;
    state.counters.lastPath = meta.path;

    const context = createStreamContext(meta);
    let handled = false;

    function handleDone() {
      if (handled) return;
      let current = null;
      try {
        current = xhrMeta.get(xhr);
      } catch (_) {
        current = null;
      }
      // A reopened XHR belongs to a newer watch, not this one.
      if (current !== meta) return;
      try {
        if (xhr.readyState !== 4) return;
      } catch (_) {
        // Unreadable state: treat the event as final.
      }
      handled = true;
      processXhrDone(xhr, context);
    }

    try {
      xhr.addEventListener("readystatechange", handleDone);
    } catch (_) {
      // The loadend listener below is the fallback.
    }
    try {
      xhr.addEventListener("loadend", handleDone);
    } catch (_) {
      // Without listeners nothing is observed; the page is unaffected.
    }
  }

  function processXhrDone(xhr, context) {
    let status = 0;
    try {
      status = numberOr(xhr.status, 0);
    } catch (_) {
      status = 0;
    }

    let responseType = "";
    try {
      responseType = typeof xhr.responseType === "string" ? xhr.responseType : "";
    } catch (_) {
      responseType = "";
    }

    let text = null;
    try {
      if (responseType === "" || responseType === "text") {
        text = typeof xhr.responseText === "string" ? xhr.responseText : "";
      } else if (responseType === "json") {
        const value = xhr.response;
        text = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
      }
    } catch (_) {
      text = null;
    }

    if (text === null) {
      finishStream(context, "unsupported-response-type", null, status);
      return;
    }

    let body = text;
    if (body.length > LIMITS.MAX_XHR_BODY_CHARS) {
      body = body.slice(0, LIMITS.MAX_XHR_BODY_CHARS);
      context.capped = true;
    }
    context.bytes = body.length;
    state.counters.bytesObserved += body.length;

    const parser = createParser(context);
    if (!parser) {
      finishStream(context, context.capped ? "capped" : "done", null, status);
      return;
    }
    try {
      parser.push(body);
    } catch (_) {
      // Fail-open parser.
    }
    const snapshot = readParserState(parser);
    if (snapshot) maybeSnapshot(context, snapshot, false);
    try {
      parser.end();
    } catch (_) {
      // Fail-open parser.
    }
    const finalState = readParserState(parser);
    if (finalState) maybeSnapshot(context, finalState, true);
    finishStream(context, context.capped ? "capped" : "done", finalState, status);
  }

  // ---------------------------------------------------------------------------
  // Inbound message handling (ISOLATED -> MAIN)
  // ---------------------------------------------------------------------------

  function installMessageListener() {
    if (messageHook.installed) return true;
    const win = getWindow();
    if (!win || typeof win.addEventListener !== "function") return false;
    try {
      win.addEventListener("message", onWindowMessage);
    } catch (_) {
      return false;
    }
    messageHook.installed = true;
    // Announce readiness: the ISOLATED driver may have posted INIT before this
    // document_start listener existed (content-script ordering is not fixed),
    // and a lost INIT would silently disable the advisory stream. The driver
    // answers MAIN_READY by re-sending INIT.
    postToIsolated(MESSAGE.MAIN_READY, {});
    return true;
  }

  // Requests are correlated by the nonce the ISOLATED driver set with INIT.
  // The nonce is not a security boundary (the page shares this world), so a
  // request without one keeps the legacy behavior; a request carrying a
  // different nonce is stale or foreign and is dropped.
  function nonceMatches(data) {
    if (!data || data.nonce === undefined || data.nonce === null) return true;
    return !!state.nonce && data.nonce === state.nonce;
  }

  function onWindowMessage(event) {
    try {
      if (!event || event.source !== getWindow()) return;
      const origin = getOrigin();
      if (origin !== "*" && event.origin !== origin) return;
      const data = event.data;
      if (!isPlainObject(data)) return;
      if (data.channel !== CHANNEL) return;
      if (data.source === SOURCE_MAIN) return;
      if (typeof data.type !== "string") return;
      switch (data.type) {
        case MESSAGE.INIT:
          handleInit(data);
          break;
        case MESSAGE.PING:
          if (!nonceMatches(data)) {
            state.counters.ignoredMessages += 1;
            break;
          }
          handlePing(data);
          break;
        case MESSAGE.ATTACH_FILES:
          if (!nonceMatches(data)) {
            state.counters.ignoredMessages += 1;
            break;
          }
          handleAttachFiles(data);
          break;
        case MESSAGE.INSERT_PROMPT:
          if (!nonceMatches(data)) {
            state.counters.ignoredMessages += 1;
            break;
          }
          handleInsertPrompt(data);
          break;
        case MESSAGE.FETCH_BLOB:
          if (!nonceMatches(data)) {
            state.counters.ignoredMessages += 1;
            break;
          }
          handleFetchBlob(data);
          break;
        default:
          state.counters.ignoredMessages += 1;
          break;
      }
    } catch (_) {
      // A malformed message never breaks the page.
    }
  }

  function handleInit(data) {
    if (!isValidNonce(data.nonce)) {
      state.counters.ignoredMessages += 1;
      return;
    }
    state.nonce = data.nonce;
    postToIsolated(MESSAGE.INIT_ACK, {
      protocol: PROTOCOL_VERSION,
      parser: !!getParserApi(),
      selectors: !!getSelectorsApi(),
      attachments: !!getDocument()
    });
  }

  function handlePing(data) {
    const fields = {};
    if (isValidRequestId(data.requestId)) fields.requestId = data.requestId;
    postToIsolated(MESSAGE.PONG, fields);
  }

  // ---------------------------------------------------------------------------
  // Prompt insertion fallback (ISOLATED editor ladder returned
  // main_world_required): authoritative Quill instance when present,
  // execCommand/input events otherwise, always with a readback.
  // ---------------------------------------------------------------------------

  const MAX_INSERT_CHARS = 1000000;

  function findEditorElement() {
    const selectorsApi = getSelectorsApi();
    const doc = getDocument();
    if (!selectorsApi || !doc || typeof selectorsApi.findEditorInfo !== "function") return null;
    try {
      const info = selectorsApi.findEditorInfo(doc);
      return info && info.el ? info.el : null;
    } catch (_) {
      return null;
    }
  }

  function findQuillInstance(el) {
    let node = el;
    for (let depth = 0; node && depth < 5; depth += 1) {
      try {
        if (node.__quill) return node.__quill;
      } catch (_) {
        // Hostile getter: keep walking.
      }
      node = node.parentElement || null;
    }
    return null;
  }

  function readEditorText(el) {
    try {
      if (typeof el.innerText === "string") return el.innerText;
    } catch (_) {
      // Fall through to textContent.
    }
    return typeof el.textContent === "string" ? el.textContent : "";
  }

  function dispatchEditorInput(el, text) {
    const win = getWindow();
    const doc = getDocument();
    const InputEventCtor = win && typeof win.InputEvent === "function" ? win.InputEvent : null;
    const EventCtor = getConstructor("Event");
    const types = ["beforeinput", "input"];
    for (let i = 0; i < types.length; i += 1) {
      const type = types[i];
      let event = null;
      try {
        if (InputEventCtor) {
          event = new InputEventCtor(type, {
            bubbles: true,
            cancelable: true,
            inputType: "insertText",
            data: text
          });
        }
      } catch (_) {
        event = null;
      }
      if (!event && typeof EventCtor === "function") {
        try {
          event = new EventCtor(type, { bubbles: true, cancelable: true });
        } catch (_) {
          event = null;
        }
      }
      if (!event && doc && typeof doc.createEvent === "function") {
        try {
          event = doc.createEvent("Event");
          event.initEvent(type, true, true);
        } catch (_) {
          event = null;
        }
      }
      if (!event) continue;
      try {
        el.dispatchEvent(event);
      } catch (_) {
        // A page listener throwing is the browser's report, not ours.
      }
    }
  }

  function insertIntoEditor(text) {
    const doc = getDocument();
    if (!doc) return { ok: false, error: "document_unavailable" };
    if (typeof text !== "string" || text.length === 0) return { ok: false, error: "empty_text" };
    if (text.length > MAX_INSERT_CHARS) return { ok: false, error: "text_too_large" };
    const el = findEditorElement();
    if (!el) return { ok: false, error: "editor_not_found" };
    const probe = text.slice(0, Math.min(40, text.length));

    // Never clobber or duplicate an existing draft.
    if (readEditorText(el).trim().length > 0) return { ok: false, error: "draft_not_empty" };

    const quill = findQuillInstance(el);
    if (quill) {
      try {
        if (typeof quill.focus === "function") quill.focus();
        const length = typeof quill.getLength === "function" ? quill.getLength() : 0;
        if (typeof quill.insertText === "function") {
          quill.insertText(Math.max(0, length - 1), text, "user");
          const readback = typeof quill.getText === "function" ? quill.getText() : readEditorText(el);
          if (typeof readback === "string" && readback.indexOf(probe) !== -1) {
            return { ok: true, method: "quill", readback: readback.slice(0, 400) };
          }
        }
      } catch (_) {
        // Fall through to the DOM routes.
      }
    }

    try {
      if (typeof el.focus === "function") el.focus();
      if (typeof doc.execCommand === "function") {
        const ok = doc.execCommand("insertText", false, text);
        const readback = readEditorText(el);
        if (ok && readback.indexOf(probe) !== -1) {
          return { ok: true, method: "execCommand", readback: readback.slice(0, 400) };
        }
      }
    } catch (_) {
      // Fall through to events.
    }

    try {
      dispatchEditorInput(el, text);
      const readback = readEditorText(el);
      if (readback.indexOf(probe) !== -1) {
        return { ok: true, method: "input-events", readback: readback.slice(0, 400) };
      }
    } catch (_) {
      // Reported below.
    }
    return { ok: false, error: "insert_failed" };
  }

  function handleInsertPrompt(data) {
    const requestId = isValidRequestId(data.requestId) ? data.requestId : null;
    // Without a correlatable id there is nobody to answer; do not post an
    // orphan INSERT_RESULT that the driver would wait past.
    if (!requestId) return;
    let outcome;
    try {
      outcome = insertIntoEditor(typeof data.text === "string" ? data.text : "");
    } catch (_) {
      // Hostile page objects must still produce a typed answer.
      outcome = { ok: false, error: "insert_failed" };
    }
    const fields = { requestId: requestId, ok: outcome.ok === true };
    if (outcome.method) fields.method = outcome.method;
    if (outcome.readback) fields.readback = outcome.readback;
    if (outcome.error) fields.error = safeCode(outcome.error) || "insert_failed";
    postToIsolated(MESSAGE.INSERT_RESULT, fields);
  }

  // ---------------------------------------------------------------------------
  // File attachment (MAIN world materialization into the hidden file input)
  // ---------------------------------------------------------------------------

  function sanitizeFilename(value) {
    if (typeof value !== "string") return null;
    const name = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!name || name.length > LIMITS.MAX_FILENAME_CHARS) return null;
    if (/[\/\\]/.test(name)) return null;
    if (name === "." || name === "..") return null;
    return name;
  }

  function sanitizeMime(value) {
    if (value == null || value === "") return "application/octet-stream";
    if (typeof value !== "string") return null;
    const mime = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (mime.length === 0) return "application/octet-stream";
    if (mime.length > LIMITS.MAX_MIME_CHARS) return null;
    if (!/^[\x20-\x7e]+$/.test(mime)) return null;
    return mime;
  }

  function decodeBase64(value) {
    const atobFn = typeof global.atob === "function" ? global.atob : null;
    if (!atobFn || typeof value !== "string" || value.length === 0) return null;
    let text = value.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
    const padding = (4 - (text.length % 4)) % 4;
    if (text.indexOf("=") !== -1 && padding !== 0) return null;
    if (padding) text += "=".repeat(padding);
    let binary;
    try {
      binary = atobFn(text);
    } catch (_) {
      return null;
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i) & 0xff;
    return bytes;
  }

  function parseAttachRequest(data) {
    const requestId = isValidRequestId(data.requestId) ? data.requestId : null;
    if (!requestId) return { ok: false, error: ATTACH_ERRORS.INVALID_REQUEST_ID, requestId: null };

    const rawFiles = data.files;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return { ok: false, error: ATTACH_ERRORS.INVALID_REQUEST, requestId: requestId };
    }
    if (rawFiles.length > LIMITS.MAX_FILES) {
      return { ok: false, error: ATTACH_ERRORS.TOO_MANY_FILES, requestId: requestId };
    }

    const maxEncodedPerFile = Math.ceil(LIMITS.MAX_FILE_BYTES / 3) * 4 + 4;
    const maxEncodedTotal = Math.ceil(LIMITS.MAX_TOTAL_BYTES / 3) * 4 + 4;
    const files = [];
    let totalEncoded = 0;
    let totalBytes = 0;

    for (let i = 0; i < rawFiles.length; i += 1) {
      const item = rawFiles[i];
      if (!isPlainObject(item)) return { ok: false, error: ATTACH_ERRORS.INVALID_FILE, requestId: requestId };
      const name = sanitizeFilename(item.name);
      if (!name) return { ok: false, error: ATTACH_ERRORS.INVALID_FILE, requestId: requestId };
      const mime = sanitizeMime(item.mime);
      if (!mime) return { ok: false, error: ATTACH_ERRORS.INVALID_FILE, requestId: requestId };
      if (typeof item.dataBase64 !== "string" || item.dataBase64.length === 0) {
        return { ok: false, error: ATTACH_ERRORS.INVALID_BASE64, requestId: requestId };
      }
      // Reject from the encoded length before materializing any bytes.
      if (item.dataBase64.length > maxEncodedPerFile) {
        return { ok: false, error: ATTACH_ERRORS.FILE_TOO_LARGE, requestId: requestId };
      }
      totalEncoded += item.dataBase64.length;
      if (totalEncoded > maxEncodedTotal) {
        return { ok: false, error: ATTACH_ERRORS.TOTAL_TOO_LARGE, requestId: requestId };
      }
      const bytes = decodeBase64(item.dataBase64);
      if (!bytes) return { ok: false, error: ATTACH_ERRORS.INVALID_BASE64, requestId: requestId };
      if (bytes.length > LIMITS.MAX_FILE_BYTES) {
        return { ok: false, error: ATTACH_ERRORS.FILE_TOO_LARGE, requestId: requestId };
      }
      totalBytes += bytes.length;
      if (totalBytes > LIMITS.MAX_TOTAL_BYTES) {
        return { ok: false, error: ATTACH_ERRORS.TOTAL_TOO_LARGE, requestId: requestId };
      }
      files.push({ name: name, mime: mime, bytes: bytes });
    }
    return { ok: true, requestId: requestId, files: files, totalBytes: totalBytes };
  }

  function findFileInput(doc) {
    if (!doc || typeof doc.querySelectorAll !== "function") return null;
    const inputs = [];
    const selectorsApi = getSelectorsApi();
    if (selectorsApi && typeof selectorsApi.getFileInputs === "function") {
      try {
        const found = selectorsApi.getFileInputs(doc);
        if (found && typeof found.length === "number") {
          for (let i = 0; i < found.length; i += 1) inputs.push(found[i]);
        }
      } catch (_) {
        // Fall through to the local ladder.
      }
    }
    if (inputs.length === 0) {
      const ladder = [
        "images-files-uploader input[type=file]",
        "input.hidden-file-input[type=file]",
        "input[type=file]"
      ];
      for (let i = 0; i < ladder.length; i += 1) {
        try {
          const nodes = doc.querySelectorAll(ladder[i]);
          for (let j = 0; j < nodes.length; j += 1) inputs.push(nodes[j]);
        } catch (_) {
          // Invalid selector for this engine: try the next fallback.
        }
      }
    }
    for (let i = 0; i < inputs.length; i += 1) {
      const input = inputs[i];
      if (!input || typeof input !== "object") continue;
      let type = "";
      try {
        type = String(input.type || "").toLowerCase();
      } catch (_) {
        type = "";
      }
      if (type !== "file") continue;
      let connected = true;
      try {
        if (typeof input.isConnected === "boolean") connected = input.isConnected;
      } catch (_) {
        connected = false;
      }
      if (connected) return input;
    }
    return null;
  }

  function dispatchFileEvents(doc, input) {
    const types = ["input", "change"];
    let delivered = 0;
    for (let i = 0; i < types.length; i += 1) {
      let event = null;
      try {
        const EventCtor = getConstructor("Event");
        if (typeof EventCtor === "function") {
          event = new EventCtor(types[i], { bubbles: true, composed: true });
        }
      } catch (_) {
        event = null;
      }
      if (!event && doc && typeof doc.createEvent === "function") {
        try {
          event = doc.createEvent("Event");
          event.initEvent(types[i], true, true);
        } catch (_) {
          event = null;
        }
      }
      if (!event) continue;
      try {
        input.dispatchEvent(event);
        delivered += 1;
      } catch (_) {
        // A page listener throwing is the browser's report, not ours.
      }
    }
    return delivered > 0;
  }

  function postAttachResult(requestId, ok, error, count) {
    const fields = {
      ok: ok === true,
      count: typeof count === "number" && isFinite(count) ? count : 0
    };
    if (isValidRequestId(requestId)) fields.requestId = requestId;
    if (error) fields.error = safeCode(error) || ATTACH_ERRORS.INVALID_REQUEST;
    postToIsolated(MESSAGE.ATTACH_RESULT, fields);
  }

  function failAttach(requestId, error) {
    state.counters.attachFailures += 1;
    postAttachResult(requestId, false, error, 0);
  }

  function handleAttachFiles(data) {
    state.counters.attachRequests += 1;
    const parsed = parseAttachRequest(data);
    if (!parsed.ok) {
      state.counters.attachFailures += 1;
      postAttachResult(parsed.requestId, false, parsed.error, 0);
      return;
    }

    const requestId = parsed.requestId;
    try {
      const doc = getDocument();
      if (!doc) {
        failAttach(requestId, ATTACH_ERRORS.DOCUMENT_UNAVAILABLE);
        return;
      }
      const input = findFileInput(doc);
      if (!input) {
        failAttach(requestId, ATTACH_ERRORS.NO_FILE_INPUT);
        return;
      }

      const FileCtor = getConstructor("File");
      const DataTransferCtor = getConstructor("DataTransfer");
      if (typeof FileCtor !== "function" || typeof DataTransferCtor !== "function") {
        failAttach(requestId, ATTACH_ERRORS.UNSUPPORTED);
        return;
      }

      let transfer = null;
      try {
        transfer = new DataTransferCtor();
        if (!transfer.items || typeof transfer.items.add !== "function") throw new Error("no items");
        for (let i = 0; i < parsed.files.length; i += 1) {
          const record = parsed.files[i];
          const file = new FileCtor([record.bytes], record.name, { type: record.mime });
          transfer.items.add(file);
        }
      } catch (_) {
        failAttach(requestId, ATTACH_ERRORS.UNSUPPORTED);
        return;
      }

      let fileList = null;
      try {
        fileList = transfer.files;
      } catch (_) {
        fileList = null;
      }
      if (!fileList || fileList.length !== parsed.files.length) {
        failAttach(requestId, ATTACH_ERRORS.ASSIGN_FAILED);
        return;
      }

      try {
        input.files = fileList;
      } catch (_) {
        failAttach(requestId, ATTACH_ERRORS.ASSIGN_FAILED);
        return;
      }

      let count = 0;
      try {
        count = input.files && typeof input.files.length === "number" ? input.files.length : 0;
      } catch (_) {
        count = 0;
      }
      if (count !== parsed.files.length) {
        failAttach(requestId, ATTACH_ERRORS.ASSIGN_FAILED);
        return;
      }

      if (!dispatchFileEvents(doc, input)) {
        state.counters.attachFailures += 1;
        postAttachResult(requestId, false, ATTACH_ERRORS.DISPATCH_FAILED, count);
        return;
      }

      state.counters.attachSuccesses += 1;
      postAttachResult(requestId, true, null, count);
    } catch (_) {
      // Hostile page objects must still produce a typed response.
      failAttach(requestId, ATTACH_ERRORS.UNSUPPORTED);
    }
  }

  // ---------------------------------------------------------------------------
  // Blob read fallback: the ISOLATED world can normally fetch the page's own
  // blob: URL, but when that is blocked the MAIN world reads it instead. Only
  // same-origin blob: URLs are accepted; nothing is fetched from the network,
  // and bytes are capped before base64 encoding.
  // ---------------------------------------------------------------------------

  function isValidBlobUrl(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.MAX_BLOB_URL_CHARS) return false;
    if (value.slice(0, 5).toLowerCase() !== "blob:") return false;
    try {
      const inner = new URL(value.slice(5));
      const origin = getOrigin();
      if (origin !== "*" && inner.origin !== origin) return false;
      return inner.protocol === "https:" || inner.protocol === "http:";
    } catch (_) {
      return false;
    }
  }

  function getBase64Encoder() {
    const win = getWindow();
    if (win && typeof win.btoa === "function") return function (binary) { return win.btoa(binary); };
    if (typeof global.btoa === "function") return function (binary) { return global.btoa(binary); };
    return null;
  }

  function encodeBytesBase64(bytes) {
    const encode = getBase64Encoder();
    if (!encode) return null;
    const chunks = [];
    const step = 3 * 4096;
    for (let offset = 0; offset < bytes.length; offset += step) {
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + step));
      let binary = "";
      for (let i = 0; i < slice.length; i += 1) binary += String.fromCharCode(slice[i]);
      try {
        chunks.push(encode(binary));
      } catch (_) {
        return null;
      }
    }
    return chunks.join("");
  }

  async function readResponseBytes(response, cap) {
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const step = await reader.read();
        if (!step || step.done) break;
        const value = step.value;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.length;
        if (total > cap) {
          try {
            const pending = reader.cancel();
            if (pending && typeof pending.catch === "function") pending.catch(function () {});
          } catch (_) {
            // Already closed.
          }
          return { ok: false, error: "too_large" };
        }
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        bytes.set(chunks[i], offset);
        offset += chunks[i].length;
      }
      return { ok: true, bytes: bytes };
    }
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.length > cap) return { ok: false, error: "too_large" };
    return { ok: true, bytes: bytes };
  }

  function postBlobResult(requestId, fields) {
    const payload = { requestId: requestId };
    if (fields && typeof fields === "object") {
      if (fields.ok === true) payload.ok = true;
      else payload.ok = false;
      if (typeof fields.mime === "string") payload.mime = fields.mime.slice(0, LIMITS.MAX_MIME_CHARS);
      if (typeof fields.bytes === "number" && isFinite(fields.bytes)) payload.bytes = fields.bytes;
      if (typeof fields.dataBase64 === "string") payload.dataBase64 = fields.dataBase64;
      if (typeof fields.error === "string") payload.error = safeCode(fields.error) || "fetch_failed";
    }
    postToIsolated(MESSAGE.BLOB_RESULT, payload);
  }

  async function handleFetchBlob(data) {
    state.counters.blobRequests += 1;
    const requestId = isValidRequestId(data.requestId) ? data.requestId : null;
    if (!requestId) {
      state.counters.blobFailures += 1;
      return;
    }
    if (!isValidBlobUrl(data.url)) {
      state.counters.blobFailures += 1;
      postBlobResult(requestId, { ok: false, error: "invalid_url" });
      return;
    }
    const cap = numberOr(data.maxBytes, 8 * 1024 * 1024);
    if (cap <= 0 || cap > LIMITS.MAX_BLOB_BYTES) {
      state.counters.blobFailures += 1;
      postBlobResult(requestId, { ok: false, error: "invalid_cap" });
      return;
    }
    const win = getWindow();
    if (!win || typeof win.fetch !== "function") {
      state.counters.blobFailures += 1;
      postBlobResult(requestId, { ok: false, error: "fetch_unavailable" });
      return;
    }
    try {
      const response = await win.fetch(data.url);
      if (!response || response.ok === false) {
        state.counters.blobFailures += 1;
        postBlobResult(requestId, { ok: false, error: "fetch_failed" });
        return;
      }
      let mime = "";
      try {
        mime = response.headers && typeof response.headers.get === "function"
          ? String(response.headers.get("content-type") || "").split(";")[0].trim()
          : "";
      } catch (_) {
        mime = "";
      }
      const read = await readResponseBytes(response, cap);
      if (!read.ok) {
        state.counters.blobFailures += 1;
        postBlobResult(requestId, { ok: false, error: read.error || "fetch_failed" });
        return;
      }
      const dataBase64 = encodeBytesBase64(read.bytes);
      if (dataBase64 === null) {
        state.counters.blobFailures += 1;
        postBlobResult(requestId, { ok: false, error: "encode_failed" });
        return;
      }
      state.counters.blobSuccesses += 1;
      postBlobResult(requestId, { ok: true, mime: mime, bytes: read.bytes.length, dataBase64: dataBase64 });
    } catch (_) {
      state.counters.blobFailures += 1;
      postBlobResult(requestId, { ok: false, error: "fetch_failed" });
    }
  }

  // ---------------------------------------------------------------------------
  // Installation and diagnostics surface
  // ---------------------------------------------------------------------------

  function install() {
    if (state.installed) return observerState();
    state.installed = true;
    try {
      installFetchHook();
    } catch (_) {
      // A failed hook leaves the page untouched.
    }
    try {
      installXhrHook();
    } catch (_) {
      // A failed hook leaves the page untouched.
    }
    try {
      installMessageListener();
    } catch (_) {
      // Without the listener the bridge is simply silent.
    }
    return observerState();
  }

  function observerState() {
    return {
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      installed: state.installed,
      noncePresent: typeof state.nonce === "string" && state.nonce.length > 0,
      parserAvailable: !!getParserApi(),
      selectorsAvailable: !!getSelectorsApi(),
      fetchInstalled: fetchHook.installed,
      xhrInstalled: xhrHook.installed,
      messageListenerInstalled: messageHook.installed,
      counters: {
        eventsPosted: state.counters.eventsPosted,
        streamsStarted: state.counters.streamsStarted,
        streamsEnded: state.counters.streamsEnded,
        snapshotsPosted: state.counters.snapshotsPosted,
        bytesObserved: state.counters.bytesObserved,
        cappedStreams: state.counters.cappedStreams,
        parseErrors: state.counters.parseErrors,
        attachRequests: state.counters.attachRequests,
        attachSuccesses: state.counters.attachSuccesses,
        attachFailures: state.counters.attachFailures,
        blobRequests: state.counters.blobRequests,
        blobSuccesses: state.counters.blobSuccesses,
        blobFailures: state.counters.blobFailures,
        ignoredMessages: state.counters.ignoredMessages,
        lastTransport: state.counters.lastTransport,
        lastPath: state.counters.lastPath
      }
    };
  }

  const api = {
    __geminiAdviceMain: true,
    version: VERSION,
    install: install,
    observerState: observerState,
    get installed() {
      return state.installed;
    }
  };

  try {
    global.__geminiAdviceMain = api;
  } catch (_) {
    // Diagnostics surface unavailable: hooks still install.
  }

  install();
})(typeof globalThis !== "undefined" ? globalThis : this);
