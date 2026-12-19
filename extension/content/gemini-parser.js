/*
 * Gemini network frame parser.
 *
 * Classic content script: no imports/exports. The public API is attached to
 * globalThis.GeminiAdviceParser so sibling content scripts can use it.
 *
 * Framing conventions observed on gemini.google.com:
 *   stream-generate: optional ")]}'" XSSI guard, then "<length>\n<JSON>" where
 *     <length> counts UTF-16 code units after the digits INCLUDING the LF.
 *   web-channel: no guard, "<length>\n<JSON>" where <length> EXCLUDES the LF.
 *
 * Fail-open by design: malformed input is dropped and reported through
 * onError. push() and the parse helpers never throw.
 */
(function (global) {
  "use strict";

  const VERSION = "1.0.0";

  const XSSI_PREFIX = ")]}'";

  const CONVENTIONS = Object.freeze({
    AUTO: "auto",
    STREAM_GENERATE: "stream-generate",
    WEB_CHANNEL: "web-channel"
  });

  // Gemini application error codes seen on StreamGenerate rows.
  const ERROR_CODES = Object.freeze([1013, 1037, 1050, 1052, 1060]);

  const LIMITS = Object.freeze({
    MAX_FRAME_CHARS: 8 * 1024 * 1024,
    MAX_BUFFER_CHARS: 16 * 1024 * 1024,
    MAX_DIGITS: 10,
    MAX_SEARCH_NODES: 4096,
    MAX_SEARCH_DEPTH: 12
  });

  function isDigitCode(code) {
    return code >= 48 && code <= 57;
  }

  function isSpaceCode(code) {
    return code === 32 || code === 9 || code === 10 || code === 13;
  }

  function normalizeConvention(value) {
    if (value === CONVENTIONS.STREAM_GENERATE || value === CONVENTIONS.WEB_CHANNEL) return value;
    return CONVENTIONS.AUTO;
  }

  function isPartialPrefix(text, prefix) {
    return typeof text === "string" && text.length > 0 && text.length < prefix.length && prefix.startsWith(text);
  }

  // Tolerant field access: any missing/non-container step yields the fallback.
  function getField(value, path, fallback) {
    const keys = Array.isArray(path) ? path : String(path == null ? "" : path).split(".").filter(function (key) { return key !== ""; });
    let current = value;
    for (let i = 0; i < keys.length; i++) {
      if (current == null) return fallback;
      const type = typeof current;
      if (type !== "object" && type !== "function") return fallback;
      const key = String(keys[i]);
      if (!Object.prototype.hasOwnProperty.call(current, key)) return fallback;
      current = current[key];
    }
    return current === undefined ? fallback : current;
  }

  // Text fields are normally strings but occasionally arrive as string runs.
  function toTextValue(value) {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      let joined = "";
      for (let i = 0; i < value.length; i++) {
        if (typeof value[i] === "string") joined += value[i];
      }
      return joined.length ? joined : null;
    }
    return null;
  }

  function parseJsonSafe(text) {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  // A usable JSON frame ends on a structural character, never on raw padding.
  function isValidJsonText(text) {
    if (typeof text !== "string" || text.length === 0) return false;
    if (text.charCodeAt(text.length - 1) <= 0x20) return false;
    const parsed = parseJsonSafe(text);
    return parsed.ok;
  }

  function isBase64Like(text) {
    if (typeof text !== "string" || text.length < 8) return false;
    return /^[A-Za-z0-9+/=_-]+$/.test(text);
  }

  function isPlausibleFrameBody(body, convention) {
    if (isValidJsonText(body)) return true;
    return convention === CONVENTIONS.WEB_CHANNEL && isBase64Like(body);
  }

  function candidateConventions(convention) {
    if (convention === CONVENTIONS.STREAM_GENERATE) return [CONVENTIONS.STREAM_GENERATE, CONVENTIONS.WEB_CHANNEL];
    return [CONVENTIONS.WEB_CHANNEL, CONVENTIONS.STREAM_GENERATE];
  }

  // Character offset just past the frame, or null when the convention cannot
  // describe this length at all.
  function frameExtent(convention, digitsEnd, separatorLength, declared) {
    if (convention === CONVENTIONS.STREAM_GENERATE) {
      if (declared < separatorLength) return null;
      return digitsEnd + declared;
    }
    return digitsEnd + separatorLength + declared;
  }

  /*
   * Split a buffered stream into complete frame payloads.
   *
   * Returns {frames, rest, convention}. `rest` is the unconsumed tail (a
   * consumed XSSI guard is not returned); feed it back with the next chunk.
   * `convention` reports the detected convention, or "auto" while undecided.
   * Optional onError({code, message, ...}) receives malformed-frame reports.
   */
  function splitFrames(input, options) {
    const opts = options || {};
    const onError = typeof opts.onError === "function" ? opts.onError : null;
    const maxFrameChars = Number.isFinite(opts.maxFrameChars) && opts.maxFrameChars > 0
      ? Math.floor(opts.maxFrameChars)
      : LIMITS.MAX_FRAME_CHARS;

    const frames = [];
    const source = typeof input === "string" ? input : (input == null ? "" : String(input));
    let convention = normalizeConvention(opts.convention);
    let position = 0;

    function report(code, message, extra) {
      if (!onError) return;
      const detail = Object.assign({ code: code, message: message }, extra || {});
      try {
        onError(detail);
      } catch (ignored) {
        // A consumer callback must never break framing.
      }
    }

    if (source.length && source.charCodeAt(0) === 0xfeff) position = 1;

    while (position < source.length && isSpaceCode(source.charCodeAt(position))) position += 1;

    // Strip the XSSI guard exactly once, at the start of the stream.
    if (source.startsWith(XSSI_PREFIX, position)) {
      position += XSSI_PREFIX.length;
      if (source[position] === "\r" && source[position + 1] === "\n") position += 2;
      else if (source[position] === "\n" || source[position] === "\r") position += 1;
      if (convention === CONVENTIONS.AUTO) convention = CONVENTIONS.STREAM_GENERATE;
    } else if (convention === CONVENTIONS.AUTO && isPartialPrefix(source.slice(position), XSSI_PREFIX)) {
      return { frames: frames, rest: source.slice(position), convention: convention };
    }

    while (position < source.length) {
      while (position < source.length && isSpaceCode(source.charCodeAt(position))) position += 1;
      if (position >= source.length) break;

      const frameStart = position;
      let digitsEnd = position;
      while (digitsEnd < source.length && isDigitCode(source.charCodeAt(digitsEnd))) digitsEnd += 1;

      if (digitsEnd === position) {
        report("unexpected_data", "expected a frame length", { offset: position });
        position += 1;
        continue;
      }
      if (digitsEnd >= source.length) {
        position = frameStart; // chunk split inside the length digits
        break;
      }

      let separatorLength = 0;
      if (source[digitsEnd] === "\n") separatorLength = 1;
      else if (source[digitsEnd] === "\r") {
        if (digitsEnd + 1 >= source.length) {
          position = frameStart; // chunk split between CR and LF
          break;
        }
        if (source[digitsEnd + 1] === "\n") separatorLength = 2;
      }
      if (separatorLength === 0) {
        report("missing_separator", "expected a newline after the frame length", { offset: digitsEnd });
        position = digitsEnd;
        continue;
      }

      const digits = source.slice(position, digitsEnd);
      const declared = digits.length <= LIMITS.MAX_DIGITS ? Number(digits) : NaN;
      if (!Number.isSafeInteger(declared) || declared > maxFrameChars) {
        report("oversize_frame", "frame length exceeds the configured cap", { declared: digits });
        return { frames: frames, rest: "", convention: convention };
      }

      const order = candidateConventions(convention);
      let chosen = null;
      let incomplete = false;
      for (let i = 0; i < order.length; i++) {
        const candidate = order[i];
        const end = frameExtent(candidate, digitsEnd, separatorLength, declared);
        if (end == null) continue;
        if (end > source.length) {
          incomplete = true;
          continue;
        }
        const body = source.slice(digitsEnd + separatorLength, end);
        if (body.length === 0 || isPlausibleFrameBody(body, candidate)) {
          chosen = { convention: candidate, end: end, body: body };
          break;
        }
      }

      if (!chosen) {
        if (incomplete) {
          position = frameStart; // wait for the rest of the frame
          break;
        }
        const primaryEnd = frameExtent(convention, digitsEnd, separatorLength, declared);
        report("invalid_frame", "frame body did not validate", { convention: convention, declared: declared });
        position = primaryEnd != null && primaryEnd <= source.length ? primaryEnd : digitsEnd;
        continue;
      }

      if (chosen.body.length === 0) {
        report("empty_frame", "empty frame body", { convention: chosen.convention });
        position = chosen.end;
        continue;
      }

      frames.push(chosen.body);
      convention = chosen.convention;
      position = chosen.end;
    }

    return { frames: frames, rest: source.slice(position), convention: convention };
  }

  /*
   * Text accumulator for cumulative snapshots: push() keeps the longest
   * value, override() forces a value ([22][0] style).
   */
  function createTextAccumulator() {
    let text = "";
    let source = "none";
    let updates = 0;
    return {
      push: function (next) {
        if (typeof next !== "string" || next.length === 0) return text;
        updates += 1;
        if (next.length >= text.length) {
          text = next;
          source = "longest";
        }
        return text;
      },
      override: function (next) {
        if (typeof next !== "string") return text;
        updates += 1;
        text = next;
        source = "override";
        return text;
      },
      get: function () { return text; },
      get value() { return text; },
      get length() { return text.length; },
      get source() { return source; },
      get updates() { return updates; },
      reset: function () {
        text = "";
        source = "none";
        updates = 0;
      }
    };
  }

  function createFrameResult(convention, raw) {
    return {
      ok: true,
      convention: convention,
      format: "json",
      opaque: false,
      text: "",
      thoughts: "",
      complete: false,
      terminal: false,
      terminalMarker: null,
      conversationId: null,
      responseId: null,
      rcid: null,
      context: null,
      errorCode: null,
      error: null,
      rawFrames: [],
      meta: {},
      raw: typeof raw === "string" ? raw : ""
    };
  }

  function failResult(result, code, message, extra) {
    result.ok = false;
    result.error = Object.assign({ code: code, message: message }, extra || {});
    return result;
  }

  /*
   * Parse one StreamGenerate/JSPB/batchexecute frame (the JSON text after the
   * length prefix). Rows are ["wrb.fr", null, "<inner JSON>", ...].
   */
  function parseStreamGenerateFrame(text) {
    const result = createFrameResult(CONVENTIONS.STREAM_GENERATE, text);
    const parsed = parseJsonSafe(text);
    if (!parsed.ok) return failResult(result, "invalid_json", parsed.error);

    const rows = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
    const textAcc = createTextAccumulator();
    const thoughtsAcc = createTextAccumulator();
    let rowCount = 0;
    let wrbCount = 0;
    let innerJsonErrors = 0;
    let overrides = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      rowCount += 1;
      if (!Array.isArray(row) || row[0] !== "wrb.fr") continue;
      wrbCount += 1;

      let inner = row[2];
      if (typeof inner === "string") {
        const innerParsed = parseJsonSafe(inner);
        if (!innerParsed.ok) {
          innerJsonErrors += 1;
          continue;
        }
        inner = innerParsed.value;
      }
      if (!Array.isArray(inner)) {
        innerJsonErrors += 1;
        continue;
      }

      const ids = inner[1];
      if (Array.isArray(ids)) {
        if (typeof ids[0] === "string" && ids[0]) result.conversationId = ids[0];
        if (typeof ids[1] === "string" && ids[1]) result.responseId = ids[1];
      }

      const rcid = getField(inner, [4, 0, 0], null);
      if (typeof rcid === "string" || typeof rcid === "number") result.rcid = rcid;

      const chunk = toTextValue(getField(inner, [4, 0, 1, 0], null));
      if (chunk != null) textAcc.push(chunk);

      const override = toTextValue(getField(inner, [22, 0], null));
      if (override != null) {
        textAcc.override(override);
        overrides += 1;
      }

      const thoughts = toTextValue(getField(inner, [37, 0, 0], null));
      if (thoughts != null) thoughtsAcc.push(thoughts);

      if (getField(inner, [8, 0], null) === 2) result.complete = true;

      if (inner.length > 25 && inner[25] !== undefined) result.context = inner[25];

      const code = Number(getField(row, [5, 2, 0, 1, 0], NaN));
      if (!Number.isNaN(code) && ERROR_CODES.indexOf(code) !== -1) {
        result.errorCode = code;
        result.error = { code: "gemini_error", message: "Gemini returned error " + code, geminiCode: code };
        result.ok = false;
      }
    }

    result.text = textAcc.get();
    result.thoughts = thoughtsAcc.get();
    result.terminal = result.complete || result.errorCode !== null;
    result.meta = {
      rowCount: rowCount,
      wrbCount: wrbCount,
      innerJsonErrors: innerJsonErrors,
      overrides: overrides,
      textSource: textAcc.source,
      thoughtsSource: thoughtsAcc.source
    };
    return result;
  }

  function isWebChannelCandidate(node) {
    if (!Array.isArray(node)) return false;
    if (typeof getField(node, [1, 0], null) !== "string") return false;
    return getField(node, [8, 0], null) !== null ||
      getField(node, [9, 0], null) !== null ||
      node.length >= 10;
  }

  function isCompletionFlagNode(node) {
    return Array.isArray(node) &&
      (getField(node, [8, 0], null) === 2 || getField(node, [9, 0], null) === 2);
  }

  // Bounded breadth-first search so hostile payloads cannot stall the page.
  function searchNode(root, predicate) {
    const queue = [{ node: root, path: "", depth: 0 }];
    let cursor = 0;
    while (cursor < queue.length && cursor < LIMITS.MAX_SEARCH_NODES) {
      const item = queue[cursor];
      cursor += 1;
      if (predicate(item.node)) return { node: item.node, path: item.path, depth: item.depth };
      if (item.depth >= LIMITS.MAX_SEARCH_DEPTH || item.node == null || typeof item.node !== "object") continue;
      if (Array.isArray(item.node)) {
        for (let i = 0; i < item.node.length; i++) {
          queue.push({ node: item.node[i], path: item.path ? item.path + "." + i : String(i), depth: item.depth + 1 });
        }
      } else {
        const keys = Object.keys(item.node);
        for (let k = 0; k < keys.length; k++) {
          queue.push({ node: item.node[keys[k]], path: item.path ? item.path + "." + keys[k] : keys[k], depth: item.depth + 1 });
        }
      }
    }
    return null;
  }

  function findWebChannelCandidate(root) {
    // JSPB mapping established in research: message[1][6][i][3][3].
    const preferred = getField(root, [1, 6], null);
    if (Array.isArray(preferred)) {
      for (let i = 0; i < preferred.length; i++) {
        const candidate = getField(preferred, [i, 3, 3], null);
        if (isWebChannelCandidate(candidate)) return { candidate: candidate, path: "1.6." + i + ".3.3" };
      }
    }
    const found = searchNode(root, isWebChannelCandidate);
    return found ? { candidate: found.node, path: found.path } : null;
  }

  function collectBase64Strings(root, limit) {
    const found = [];
    const queue = [root];
    let cursor = 0;
    while (cursor < queue.length && found.length < limit && cursor < LIMITS.MAX_SEARCH_NODES) {
      const node = queue[cursor];
      cursor += 1;
      if (typeof node === "string") {
        if (node.length >= 32 && isBase64Like(node)) found.push(node);
      } else if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) queue.push(node[i]);
      } else if (node && typeof node === "object") {
        const keys = Object.keys(node);
        for (let k = 0; k < keys.length; k++) queue.push(node[keys[k]]);
      }
    }
    return found;
  }

  /*
   * Parse one WebChannel/processSession frame. Accepts JSON JSPB shapes,
   * JSON+protobuf splits and raw base64/protobuf payloads. Unknown shapes are
   * returned fail-open (opaque) with rawFrames/meta instead of throwing.
   */
  function parseWebChannelFrame(text) {
    const result = createFrameResult(CONVENTIONS.WEB_CHANNEL, text);
    const parsed = parseJsonSafe(text);

    if (!parsed.ok) {
      result.opaque = true;
      result.format = "opaque";
      result.rawFrames.push(typeof text === "string" ? text : "");
      result.meta = { format: "opaque", reason: isBase64Like(text) ? "base64_protobuf" : "invalid_json" };
      return result;
    }

    const root = parsed.value;
    if (typeof root === "string") {
      result.opaque = true;
      result.format = "opaque";
      result.rawFrames.push(root);
      result.meta = { format: "opaque", reason: "string_payload" };
      return result;
    }

    if (Array.isArray(root) && root.length > 25 && root[25] === "response_committed") {
      result.terminalMarker = "response_committed";
      result.meta.terminalMarkerPath = "25";
    }

    const candidate = findWebChannelCandidate(root);
    if (candidate) {
      result.meta.candidatePath = candidate.path;
      const value = candidate.candidate;
      const textValue = toTextValue(getField(value, [1, 0], null));
      if (textValue != null) result.text = textValue;
      const thoughts = toTextValue(getField(value, [37, 0, 0], null));
      if (thoughts != null) result.thoughts = thoughts;
      result.complete = getField(value, [8, 0], null) === 2 || getField(value, [9, 0], null) === 2;
    }

    if (!result.complete) {
      const flag = searchNode(root, isCompletionFlagNode);
      if (flag) {
        result.complete = true;
        result.meta.completionPath = flag.path;
      }
    }

    const embedded = collectBase64Strings(root, 8);
    if (embedded.length) {
      result.format = "json+protobuf";
      result.meta.embeddedBase64Count = embedded.length;
      for (let i = 0; i < embedded.length; i++) result.rawFrames.push(embedded[i]);
    }

    result.terminal = result.complete || result.terminalMarker !== null;
    result.meta.format = result.format;
    result.meta.understood = !!(result.text || result.complete || result.terminalMarker || candidate);
    return result;
  }

  function isUnderstood(result) {
    return !!(result && (result.opaque || result.text || result.complete || result.terminalMarker ||
      (result.meta && (result.meta.candidatePath || result.meta.understood))));
  }

  // Parse a frame with an optional convention hint; unknown shapes fall back.
  function parseFrame(text, options) {
    const convention = normalizeConvention(options && options.convention);
    if (convention === CONVENTIONS.STREAM_GENERATE) {
      const stream = parseStreamGenerateFrame(text);
      if (stream.meta.wrbCount > 0) return stream;
      const web = parseWebChannelFrame(text);
      return isUnderstood(web) && !web.opaque ? web : stream;
    }
    if (convention === CONVENTIONS.WEB_CHANNEL) {
      const web = parseWebChannelFrame(text);
      if (isUnderstood(web)) return web;
      const stream = parseStreamGenerateFrame(text);
      return stream.meta.wrbCount > 0 ? stream : web;
    }
    if (typeof text === "string" && text.indexOf("wrb.fr") !== -1) {
      const stream = parseStreamGenerateFrame(text);
      if (stream.meta.wrbCount > 0) return stream;
      return parseWebChannelFrame(text);
    }
    return parseWebChannelFrame(text);
  }

  /*
   * Incremental stream parser. Callbacks: onFrame(parsed), onText(text, parsed),
   * onComplete(parsed), onError(detail), onEvent(event). Every callback is
   * optional and every callback exception is swallowed.
   */
  function createStreamParser(handlers) {
    const hooks = handlers || {};
    let buffer = "";
    let convention = CONVENTIONS.AUTO;
    let frameCount = 0;
    let errorCount = 0;
    let ended = false;
    let complete = false;
    let terminalMarker = null;
    let lastFrame = null;
    let lastText = "";
    let textAcc = createTextAccumulator();
    let thoughtsAcc = createTextAccumulator();
    let decoder = null;

    function emit(name, args) {
      const callback = hooks[name];
      if (typeof callback !== "function") return;
      try {
        callback.apply(null, args);
      } catch (ignored) {
        // Consumer callbacks never break the stream.
      }
    }

    function emitEvent(payload) {
      emit("onEvent", [payload]);
    }

    function reportError(detail) {
      errorCount += 1;
      const normalized = detail && typeof detail === "object" ? detail : { code: "error", message: String(detail) };
      emit("onError", [normalized]);
      emitEvent({ type: "error", code: normalized.code || "error" });
    }

    function toText(chunk) {
      if (typeof chunk === "string") return chunk;
      if (chunk == null) return "";
      const isView = typeof ArrayBuffer === "function" && typeof ArrayBuffer.isView === "function" && ArrayBuffer.isView(chunk);
      const isBuffer = Object.prototype.toString.call(chunk) === "[object ArrayBuffer]";
      if (typeof TextDecoder === "function" && (isView || isBuffer)) {
        if (!decoder) decoder = new TextDecoder("utf-8");
        const view = isView
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : new Uint8Array(chunk);
        return decoder.decode(view, { stream: true });
      }
      return String(chunk);
    }

    function handleFrame(raw) {
      frameCount += 1;
      let parsed;
      try {
        parsed = parseFrame(raw, { convention: convention });
      } catch (exception) {
        reportError({ code: "frame_parse_exception", message: String((exception && exception.message) || exception) });
        return;
      }
      lastFrame = parsed;
      emit("onFrame", [parsed]);

      if (parsed.thoughts) thoughtsAcc.push(parsed.thoughts);

      if (parsed.text) {
        if (parsed.meta && parsed.meta.overrides > 0) textAcc.override(parsed.text);
        else textAcc.push(parsed.text);
        const current = textAcc.get();
        if (current !== lastText) {
          lastText = current;
          emit("onText", [current, parsed]);
          emitEvent({ type: "text", textLength: current.length });
        }
      }

      if (parsed.terminalMarker) {
        terminalMarker = parsed.terminalMarker;
        emitEvent({ type: "terminal-marker", marker: terminalMarker });
      }

      if (parsed.complete && !complete) {
        complete = true;
        emit("onComplete", [parsed]);
        emitEvent({ type: "complete", convention: parsed.convention });
      }

      if (parsed.error) reportError(parsed.error);

      emitEvent({
        type: "frame",
        convention: parsed.convention,
        ok: !!parsed.ok,
        complete: !!parsed.complete,
        opaque: !!parsed.opaque,
        textLength: parsed.text ? parsed.text.length : 0
      });
    }

    function drain() {
      const split = splitFrames(buffer, { convention: convention, onError: reportError });
      convention = split.convention;
      buffer = split.rest;
      for (let i = 0; i < split.frames.length; i++) handleFrame(split.frames[i]);
    }

    function push(chunk) {
      if (ended) return state();
      try {
        const text = toText(chunk);
        if (text) {
          buffer += text;
          drain();
          if (buffer.length > LIMITS.MAX_BUFFER_CHARS) {
            buffer = "";
            reportError({ code: "buffer_overflow", message: "unparsed frame buffer exceeded the cap" });
          }
        }
      } catch (exception) {
        reportError({ code: "push_exception", message: String((exception && exception.message) || exception) });
      }
      return state();
    }

    function end() {
      if (ended) return state();
      try {
        if (decoder) {
          buffer += decoder.decode();
          decoder = null;
        }
        drain();
        if (buffer.length) {
          if (buffer.trim().length) {
            reportError({ code: "trailing_data", message: "stream ended with an incomplete frame", length: buffer.length });
          }
          buffer = "";
        }
      } catch (exception) {
        reportError({ code: "end_exception", message: String((exception && exception.message) || exception) });
      }
      ended = true;
      emitEvent({ type: "end", frames: frameCount, complete: complete, errors: errorCount });
      return state();
    }

    function reset() {
      buffer = "";
      convention = CONVENTIONS.AUTO;
      frameCount = 0;
      errorCount = 0;
      ended = false;
      complete = false;
      terminalMarker = null;
      lastFrame = null;
      lastText = "";
      textAcc = createTextAccumulator();
      thoughtsAcc = createTextAccumulator();
      decoder = null;
      emitEvent({ type: "reset" });
      return state();
    }

    function state() {
      return {
        convention: convention,
        buffered: buffer.length,
        frames: frameCount,
        errors: errorCount,
        ended: ended,
        complete: complete,
        text: textAcc.get(),
        textLength: textAcc.get().length,
        thoughts: thoughtsAcc.get(),
        terminalMarker: terminalMarker,
        lastFrame: lastFrame
      };
    }

    return { push: push, end: end, reset: reset, state: state };
  }

  const api = Object.freeze({
    VERSION: VERSION,
    CONVENTIONS: CONVENTIONS,
    CONVENTION_AUTO: CONVENTIONS.AUTO,
    CONVENTION_STREAM_GENERATE: CONVENTIONS.STREAM_GENERATE,
    CONVENTION_WEB_CHANNEL: CONVENTIONS.WEB_CHANNEL,
    XSSI_PREFIX: XSSI_PREFIX,
    ERROR_CODES: ERROR_CODES,
    LIMITS: LIMITS,
    splitFrames: splitFrames,
    createStreamParser: createStreamParser,
    parseFrame: parseFrame,
    parseStreamGenerateFrame: parseStreamGenerateFrame,
    parseWebChannelFrame: parseWebChannelFrame,
    createTextAccumulator: createTextAccumulator,
    getField: getField
  });

  global.GeminiAdviceParser = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
