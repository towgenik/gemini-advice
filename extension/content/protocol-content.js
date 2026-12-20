/*
 * Shared protocol subset for the ISOLATED-world content scripts.
 *
 * Classic content script: no imports, no exports. The manifest loads it first
 * in the ISOLATED entry, before selectors.js and the driver scripts, and it
 * attaches globalThis.GeminiAdviceContentProtocol.
 *
 * Parity scope
 * -------------
 * This file is the classic-script subset of extension/lib/protocol.js, the
 * canonical ESM module shared with the bridge. Every function included here
 * must behave exactly like its ESM counterpart; parity tests load both and
 * compare them on the same inputs.
 *
 * Included:
 * - wire constants (protocol version, schemas, byte caps, methods, surfaces,
 *   states, error codes, timeout budgets)
 * - UTF-8 byte sizing and code-point-safe truncation
 * - untrusted text / markdown sanitizing
 * - the GEMINI-ADVICE/1 advisory envelope (wrap + structural extract)
 * - request parameter validation and normalizers
 * - the gemini.result.v1 and fixed-code error envelopes
 *
 * Intentionally excluded (bridge/transport-only; a content script never sees
 * bridge frames): validateBridgeFrame and FRAME_TYPES, NATIVE_MAX_CHUNK, and
 * anything touching chrome.*, the DOM, the filesystem, timers or eval.
 *
 * Everything is pure and defensive: no innerHTML, no eval, no timers. Internal
 * helpers are exposed under __test for parity tests only.
 */
(function (global) {
  "use strict";

  const VERSION = 1;

  // -------------------------------------------------------------------------
  // Wire constants (must match extension/lib/protocol.js)
  // -------------------------------------------------------------------------

  /** Wire protocol version carried by every bridge frame as `v`. */
  const PROTOCOL_VERSION = 1;

  /** Schema id of the compact tool result envelope. */
  const RESULT_SCHEMA = "gemini.result.v1";

  /** Schema marker of the untrusted-advice envelope. */
  const ADVICE_ENVELOPE_SCHEMA = "GEMINI-ADVICE/1";

  /** Default answer preview budget in UTF-8 bytes (about 2.5k tokens). */
  const DEFAULT_PREVIEW_BYTES = 8192;

  /** Hard cap for one `gemini.result.v1` envelope in UTF-8 bytes. */
  const HARD_RESULT_BYTES = 32768;

  /** Proven OpenCode MCP tool-output display cap in UTF-8 bytes. */
  const MAX_MCP_OUTPUT_BYTES = 51200;

  /**
   * Largest single frame on the WebSocket fallback transport. Not used for
   * transport here, but request validation caps prompt text with it, exactly
   * like the ESM module.
   */
  const MAX_WS_FRAME = 8 * 1024 * 1024;

  /**
   * Largest total base64 payload (in characters) carried by one ask/reply/task
   * request. Base64 expands bytes by 4/3 and the whole request must still fit
   * MAX_WS_FRAME, so attachments are capped well below the frame limit; larger
   * files need chunked upload, which is not implemented yet. Exceeding this is
   * a typed `attachment_too_large` error.
   */
  const MAX_ATTACHMENT_TOTAL_BASE64 = 4 * 1024 * 1024;

  /** Maximum attachments in one request (matches content/attachments.js). */
  const MAX_ATTACHMENT_FILES = 10;

  /** Maximum decoded bytes for one attachment (matches content/attachments.js). */
  const MAX_ATTACHMENT_FILE_BYTES = 100 * 1024 * 1024;

  /** Maximum decoded bytes across all attachments (matches content/attachments.js). */
  const MAX_ATTACHMENT_TOTAL_BYTES = 200 * 1024 * 1024;

  /** Maximum tool labels accepted in `tools` (Search Google, Deep Research, ...). */
  const MAX_TOOLS = 8;

  /** Maximum characters in one tool label. */
  const MAX_TOOL_LABEL_CHARS = 64;

  /** Bridge / MCP method names. */
  const METHODS = Object.freeze({
    ASK: "gemini.ask",
    APPROVE: "gemini.approve",
    REPLY: "gemini.reply",
    STATUS: "gemini.status",
    RESULT: "gemini.result",
    TASK: "gemini.task",
  });

  /** Surfaces accepted by `gemini_ask`; `auto` lets the extension route. */
  const SURFACES = Object.freeze(["chat", "task", "auto"]);

  /** Decisions accepted by `gemini_approve`. */
  const APPROVAL_ACTIONS = Object.freeze(["approve", "reject"]);

  /** Job/turn states reported in progress frames and result envelopes. */
  const STATES = Object.freeze([
    "queued",
    "tab_ready",
    "submitting",
    "submitted",
    "accepted",
    "thinking",
    "streaming",
    "generating",
    "extracting",
    "settling",
    "complete",
    "partial",
    "requires_action",
    "failed",
    "cancelled",
    "timed_out",
    "ambiguous",
    "parked",
  ]);

  /** Fixed error codes. Raw page text never becomes an error code. */
  const ERROR_CODES = Object.freeze([
    "bridge_down",
    "extension_disconnected",
    "extension_state_lost",
    "tab_missing",
    "login_required",
    "captcha_required",
    "rate_limited",
    "gemini_error",
    "timeout",
    "cancelled",
    "busy",
    "bad_request",
    "ambiguous_submit",
    "protocol_mismatch",
    "input_rejected",
    "attachment_unsupported",
    "attachment_too_large",
    "editor_not_found",
    "conversation_not_found",
    "internal_error",
    "task_unsupported",
    "approval_required",
  ]);

  /**
   * Timeout budgets in milliseconds, from the plan's watchdog table. These are
   * deadlines, never poll intervals.
   */
  const TIMEOUTS = Object.freeze({
    input: 30000,
    sendAccept: 15000,
    queue: 300000,
    thinkingStall: 300000,
    deepThinkCeiling: 600000,
    streamStall: 120000,
    hardCeiling: 3600000,
    settle: 10000,
    user: 600000,
    parked: 600000,
  });

  /**
   * Client wait defaults in milliseconds, shared by the MCP proxy and the
   * background worker so the two processes cannot drift: `ask` is the soft wait
   * for ask/reply/task/approve, `detach` the fast handle wait, `status` the
   * control-plane bound, `result` the bounded gemini_result wait (capped at
   * `resultMax`, aligned with the 180 s chat ceiling), `minimum` the floor for a
   * zero wait (above typical send acceptance), and `grace` the transport safety
   * margin past wait_s (not added to the soft timer, which fires at wait_s).
   */
  const WAIT_DEFAULTS = Object.freeze({
    ask: 30000,
    detach: 5000,
    status: 5000,
    result: 20000,
    resultMax: 180000,
    minimum: 3000,
    grace: 2000,
  });

  /**
   * Cancel reason meaning "close this bridge request; keep the job running".
   * Sent by the MCP soft-wait release and understood by the background worker.
   */
  const SOFT_RELEASE_REASON = "soft_wait";

  /** Fixed error strings returned by `extractAdvicePayload`. */
  const ENVELOPE_ERRORS = Object.freeze({
    MISSING: "advice_envelope_missing",
    MALFORMED: "advice_envelope_malformed",
    NONCE: "advice_nonce_mismatch",
    TOO_LARGE: "advice_envelope_too_large",
  });

  // -------------------------------------------------------------------------
  // Small shared helpers
  // -------------------------------------------------------------------------

  /** True for a non-null, non-array object (a JSON record). */
  function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  /** True when `value` is one of the canonical states (aliases are not included). */
  function isKnownState(value) {
    return STATES.includes(value);
  }

  /**
   * Legacy job-state names mapped onto canonical STATES. `jobs.js` and the
   * background worker use these names; bridge frames and result envelopes use
   * STATES. Keep this table aligned with `JOB_STATES` when it changes.
   */
  const STATE_ALIASES = Object.freeze({
    completed: "complete",
    needs_user: "requires_action",
    needs_tab: "tab_ready",
    idle: "queued",
  });

  /**
   * Resolve a state or a legacy alias to its canonical STATE. Returns `null`
   * for anything unknown. Unlike `isKnownState`, this accepts aliases, so
   * validators can accept real job results without teaching the canonical list
   * every name.
   */
  function normalizeState(value) {
    if (typeof value !== "string") return null;
    if (STATES.indexOf(value) !== -1) return value;
    if (!Object.prototype.hasOwnProperty.call(STATE_ALIASES, value)) return null;
    return STATE_ALIASES[value];
  }

  /** True when `value` is one of the fixed error codes. */
  function isKnownErrorCode(value) {
    return ERROR_CODES.includes(value);
  }

  const textEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  /** UTF-8 byte length of `text` (lone surrogates count as U+FFFD, like TextEncoder). */
  function byteLengthUtf8(text) {
    const value = typeof text === "string" ? text : String(text == null ? "" : text);
    if (textEncoder !== null) return textEncoder.encode(value).byteLength;
    let bytes = 0;
    for (const char of value) {
      const cp = char.codePointAt(0);
      if (cp < 0x80) bytes += 1;
      else if (cp < 0x800) bytes += 2;
      else if (cp < 0x10000) bytes += 3;
      else bytes += 4;
    }
    return bytes;
  }

  function utf8Width(codePoint) {
    if (codePoint < 0x80) return 1;
    if (codePoint < 0x800) return 2;
    if (codePoint < 0x10000) return 3;
    return 4;
  }

  /**
   * Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting a code
   * point (and therefore never splitting a surrogate pair).
   *
   * Returns `{text, truncated, bytes, nextOffset}` where `bytes` is the UTF-8
   * length of the returned text and `nextOffset` is the code-unit offset of the
   * first omitted character in the input (or `null` when nothing was omitted),
   * so callers can page with `input.slice(nextOffset)`.
   */
  function truncateUtf8(text, maxBytes) {
    const value = typeof text === "string" ? text : String(text == null ? "" : text);
    const limit =
      maxBytes === undefined
        ? DEFAULT_PREVIEW_BYTES
        : typeof maxBytes === "number" && isFinite(maxBytes)
          ? Math.max(0, Math.floor(maxBytes))
          : Number.MAX_SAFE_INTEGER;
    const total = byteLengthUtf8(value);
    if (total <= limit) {
      return { text: value, truncated: false, bytes: total, nextOffset: null };
    }
    let bytes = 0;
    let offset = 0;
    while (offset < value.length) {
      const cp = value.codePointAt(offset);
      const width = utf8Width(cp);
      if (bytes + width > limit) break;
      bytes += width;
      offset += cp > 0xffff ? 2 : 1;
    }
    return { text: value.slice(0, offset), truncated: true, bytes: bytes, nextOffset: offset };
  }

  // ANSI / terminal escape sequences. Applied in order after C1 normalization.
  const ANSI_PATTERNS = Object.freeze([
    /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)/g, // OSC ... BEL / ST
    /\u001b\][^\u0007\u001b\n]*$/gm, // unterminated OSC to end of line
    /\u001b[P^_][^\u001b\n]*(?:\u001b\\|$)/gm, // DCS / PM / APC strings
    /\u001b\[[0-?]*[ -/]*[@-~]/g, // CSI sequences
    /\u001b[()#][0-2A-Za-z]/g, // charset designation
    /\u001b[@-Z\\-_]/g, // Fe two-character escapes
  ]);

  function isBidiControl(cp) {
    if (cp >= 0x202a && cp <= 0x202e) return true; // embeddings / overrides
    if (cp >= 0x2066 && cp <= 0x2069) return true; // isolates
    return cp === 0x061c || cp === 0x200e || cp === 0x200f; // ALM, LRM, RLM
  }

  function isZeroWidth(cp) {
    return (
      cp === 0x200b || // zero width space
      cp === 0x200c || // zero width non-joiner
      cp === 0x200d || // zero width joiner
      cp === 0x2060 || // word joiner
      cp === 0xfeff || // BOM / zero width no-break space
      cp === 0x180e // Mongolian vowel separator
    );
  }

  function isTagCharacter(cp) {
    return cp >= 0xe0000 && cp <= 0xe007f;
  }

  function isNoncharacter(cp) {
    if (cp >= 0xfdd0 && cp <= 0xfdef) return true;
    const low = cp & 0xffff;
    return low === 0xfffe || low === 0xffff;
  }

  /**
   * Sanitize untrusted text while keeping readable prose and code intact.
   *
   * Removes ANSI/OSC escape sequences, C0/C1 controls (except newline and tab),
   * bidi controls, zero-width and tag characters, and Unicode noncharacters;
   * normalizes CR/CRLF to LF; replaces lone surrogates with U+FFFD. It does not
   * apply Unicode normalization (NFC), so code and identifiers are preserved
   * byte-for-byte apart from the removed invisibles.
   */
  function sanitizeText(text) {
    let value = typeof text === "string" ? text : String(text == null ? "" : text);
    value = value.replace(/\r\n?/g, "\n");
    // Normalize 8-bit C1 introducers to their 7-bit ESC forms before stripping.
    value = value
      .replace(/\u009b/g, "\u001b[")
      .replace(/\u009d/g, "\u001b]")
      .replace(/\u0090/g, "\u001bP");
    for (const pattern of ANSI_PATTERNS) value = value.replace(pattern, "");

    let out = "";
    for (const char of value) {
      const cp = char.codePointAt(0);
      if (cp === 0x09 || cp === 0x0a) {
        out += char;
        continue;
      }
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
      if (cp >= 0xd800 && cp <= 0xdfff) {
        out += "\ufffd"; // lone surrogate
        continue;
      }
      if (isBidiControl(cp) || isZeroWidth(cp) || isTagCharacter(cp) || isNoncharacter(cp)) continue;
      out += char;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Markdown sanitizing for the answer preview
  // -------------------------------------------------------------------------

  const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

  /**
   * Generate a CSPRNG nonce, base64url-encoded without padding (16 bytes = 128
   * bits = 22 chars). There is deliberately no insecure fallback: when no
   * cryptographic random source exists this throws.
   */
  function makeNonce(bytes) {
    if (bytes === undefined) bytes = 16;
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > 64) {
      throw new RangeError("makeNonce: bytes must be an integer between 1 and 64");
    }
    const cryptoApi = global.crypto;
    if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
      throw new Error("makeNonce: secure random source unavailable");
    }
    const raw = cryptoApi.getRandomValues(new Uint8Array(bytes));
    let out = "";
    for (let i = 0; i < raw.length; i += 3) {
      const b0 = raw[i];
      const b1 = raw[i + 1];
      const b2 = raw[i + 2];
      const triple = (b0 << 16) | ((b1 === undefined ? 0 : b1) << 8) | (b2 === undefined ? 0 : b2);
      out += BASE64URL_ALPHABET[(triple >> 18) & 63];
      out += BASE64URL_ALPHABET[(triple >> 12) & 63];
      if (b1 !== undefined) out += BASE64URL_ALPHABET[(triple >> 6) & 63];
      if (b2 !== undefined) out += BASE64URL_ALPHABET[triple & 63];
    }
    return out;
  }

  const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
  const AUTOLINK_RE = /<(https?:\/\/[^<>\s"']+)>/gi;
  const REF_DEF_RE = /^( {0,3}\[[^\]]+\]:\s*)(<[^>]*>|\S+)/;
  const REF_DEF_EMPTY_RE = /^ {0,3}\[[^\]]+\]:\s*$/;
  // A line that starts or ends a block and therefore breaks inline parsing: a
  // backtick run never opens a code span across one of these.
  const BLOCK_START_RE =
    /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|=+[ \t]*$|\[[^\]]*\]:)/;
  const INDENTED_CODE_RE = /^(?: {4}|\t)/;
  const HTML_BLOCK_START_RE =
    /^ {0,3}(?:<!--|<\?|<!\[CDATA\[|<![A-Za-z]|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/;
  const TABLE_DELIMITER_RE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/;

  function isHttpUrl(url) {
    return typeof url === "string" && /^https?:\/\/[^\s"'<>`]+$/i.test(url);
  }

  /**
   * Fence state after one line: a fenced block opens on a run of at least
   * three backticks or tildes (a backtick fence's info string may not contain a
   * backtick) and closes only on a same-character run at least as long with
   * nothing but spaces after it. Returns the active fence or null.
   */
  function nextFenceState(line, fence) {
    if (fence === null) {
      const open = line.match(FENCE_OPEN_RE);
      if (open === null) return null;
      const marker = open[1];
      if (marker[0] === "`" && open[2].indexOf("`") !== -1) return null;
      return { char: marker[0], length: marker.length, marker: marker };
    }
    const close = line.match(FENCE_CLOSE_RE);
    if (close !== null && close[1][0] === fence.char && close[1].length >= fence.length) {
      return null;
    }
    return fence;
  }

  /**
   * Locate CommonMark code spans in `text`.
   *
   * A backtick run opens a span only when a later run of exactly the same
   * length exists; otherwise the run is literal text and the search continues
   * after it. A backslash-escaped backtick cannot start a run, but the closer
   * search scans raw runs (escapes are not resolved inside a code span), which
   * matches the reference parser. Returns sorted, non-overlapping
   * `[start, end)` ranges that include the delimiting runs.
   */
  function findCodeSpans(text) {
    const spans = [];
    let index = 0;
    while (index < text.length) {
      const char = text[index];
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char !== "`") {
        index += 1;
        continue;
      }
      let runEnd = index;
      while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
      const length = runEnd - index;
      let close = -1;
      let scan = runEnd;
      while (scan < text.length) {
        if (text[scan] !== "`") {
          scan += 1;
          continue;
        }
        let scanEnd = scan;
        while (scanEnd < text.length && text[scanEnd] === "`") scanEnd += 1;
        if (scanEnd - scan === length) {
          close = scanEnd;
          break;
        }
        scan = scanEnd;
      }
      if (close === -1) {
        index = runEnd;
      } else {
        spans.push([index, close]);
        index = close;
      }
    }
    return spans;
  }

  /** Apply `transform` to the parts of `line` outside `spans`; spans are copied. */
  function mapOutsideRanges(line, spans, transform) {
    let out = "";
    let cursor = 0;
    for (const span of spans) {
      const start = span[0];
      const end = span[1];
      if (start > cursor) out += transform(line.slice(cursor, start));
      out += line.slice(start, end);
      cursor = end;
    }
    if (cursor < line.length) out += transform(line.slice(cursor));
    return out;
  }

  /**
   * Walk one line and apply `transform` only to text outside inline code spans.
   * Code spans are copied verbatim; an unmatched run is literal text, so the
   * rest of the line is still transformed, matching CommonMark.
   */
  function mapOutsideCodeSpans(line, transform) {
    return mapOutsideRanges(line, findCodeSpans(line), transform);
  }

  /** True when `line` can continue a plain paragraph (no block boundary). */
  function isPlainParagraphLine(line) {
    if (line.trim().length === 0) return false;
    if (nextFenceState(line, null) !== null) return false;
    if (INDENTED_CODE_RE.test(line)) return false;
    if (HTML_BLOCK_START_RE.test(line)) return false;
    if (TABLE_DELIMITER_RE.test(line)) return false;
    if (BLOCK_START_RE.test(line)) return false;
    return true;
  }

  /**
   * Code-span ranges for every line of a markdown block.
   *
   * CommonMark code spans may cross soft line breaks but never a blank line or
   * a block boundary. To stay on the safe side of the renderer, lines are
   * joined into a matchable paragraph only when both are plain paragraph
   * continuation lines; fenced code, HTML blocks, tables, headings, list
   * items, block quotes and indented code get no matching at all.
   * Under-matching only means content inside a code span is neutralized too,
   * never that live markup is left alone.
   */
  function codeSpansByLine(lines) {
    const spansByLine = lines.map(function () {
      return [];
    });
    let fence = null;
    let htmlBlock = false;
    let tableBlock = false;
    let chunk = [];

    function flush() {
      if (chunk.length === 0) return;
      const text = chunk
        .map(function (index) {
          return lines[index];
        })
        .join("\n");
      const spans = findCodeSpans(text);
      if (spans.length > 0) {
        const starts = [];
        let offset = 0;
        for (const index of chunk) {
          starts.push(offset);
          offset += lines[index].length + 1;
        }
        for (const span of spans) {
          const spanStart = span[0];
          const spanEnd = span[1];
          for (let k = 0; k < chunk.length; k += 1) {
            const lineStart = starts[k];
            const lineEnd = lineStart + lines[chunk[k]].length;
            const from = Math.max(spanStart, lineStart);
            const to = Math.min(spanEnd, lineEnd);
            if (from < to) spansByLine[chunk[k]].push([from - lineStart, to - lineStart]);
          }
        }
      }
      chunk = [];
    }

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const nextFence = nextFenceState(line, fence);
      if (fence !== null) {
        fence = nextFence;
        continue;
      }
      if (nextFence !== null) {
        flush();
        fence = nextFence;
        continue;
      }
      if (htmlBlock) {
        if (line.trim().length === 0) htmlBlock = false;
        continue;
      }
      if (HTML_BLOCK_START_RE.test(line)) {
        flush();
        htmlBlock = true;
        continue;
      }
      if (tableBlock) {
        if (line.trim().length === 0) tableBlock = false;
        continue;
      }
      if (TABLE_DELIMITER_RE.test(line)) {
        // The previous line became the table header, not paragraph text.
        if (chunk.length > 0 && chunk[chunk.length - 1] === index - 1) chunk.pop();
        flush();
        tableBlock = true;
        continue;
      }
      if (!isPlainParagraphLine(line)) {
        flush();
        continue;
      }
      chunk.push(index);
    }
    flush();
    return spansByLine;
  }

  /**
   * Parse one markdown link destination starting at the `(` at `openParen`.
   *
   * Handles angle-bracket destinations (which may contain spaces), balanced
   * parentheses, backslash escapes and an optional title. Returns
   * `{destination, end}` where `end` is the index just past the closing `)`,
   * or `null` when the construct is not a well-formed inline link.
   */
  function scanLinkDestination(text, openParen) {
    let index = openParen + 1;
    while (index < text.length && (text[index] === " " || text[index] === "\t")) index += 1;
    let destination;
    if (text[index] === "<") {
      const closeAngle = text.indexOf(">", index + 1);
      if (closeAngle === -1) return null;
      destination = text.slice(index + 1, closeAngle);
      index = closeAngle + 1;
    } else {
      const start = index;
      let depth = 0;
      while (index < text.length) {
        const char = text[index];
        if (char === "\\") {
          index += 2;
          continue;
        }
        if (char === "(") {
          depth += 1;
          index += 1;
          continue;
        }
        if (char === ")") {
          if (depth === 0) break;
          depth -= 1;
          index += 1;
          continue;
        }
        if ((char === " " || char === "\t") && depth === 0) break;
        index += 1;
      }
      destination = text.slice(start, index);
    }
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (text[index] === '"' || text[index] === "'") {
      const closeQuote = text.indexOf(text[index], index + 1);
      if (closeQuote === -1) return null;
      index = closeQuote + 1;
      while (index < text.length && /\s/.test(text[index])) index += 1;
    } else if (text[index] === "(") {
      const closeTitle = text.indexOf(")", index + 1);
      if (closeTitle === -1) return null;
      index = closeTitle + 1;
      while (index < text.length && /\s/.test(text[index])) index += 1;
    }
    if (text[index] !== ")") return null;
    return { destination: destination.trim(), end: index + 1 };
  }

  /** Index of the `[` that opens the label ending at `closeBracket`, or -1. */
  function findLabelStart(text, closeBracket) {
    let depth = 0;
    for (let i = closeBracket - 1; i >= 0; i -= 1) {
      const char = text[i];
      if (i > 0 && text[i - 1] === "\\") continue;
      if (char === "]") {
        depth += 1;
      } else if (char === "[") {
        if (depth === 0) return i;
        depth -= 1;
      }
    }
    return -1;
  }

  /** Strip angle brackets from a markdown destination before judging it. */
  function bareLinkTarget(value) {
    if (value.charAt(0) === "<" && value.charAt(value.length - 1) === ">") {
      return value.slice(1, -1);
    }
    return value;
  }

  /**
   * Keep only http(s) inline links and images. Everything else keeps its label
   * text but loses the destination, so a renderer cannot create a link from
   * `javascript:`, `data:` or a relative target. Unparseable openers lose their
   * `(` so a later parenthesis cannot revive them.
   */
  function neutralizeInlineLinks(segment) {
    let out = "";
    let cursor = 0;
    let search = 0;
    while (search < segment.length) {
      const close = segment.indexOf("](", search);
      if (close === -1) break;
      const parsed = scanLinkDestination(segment, close + 1);
      if (parsed === null) {
        // Keep the label but drop the opener so it cannot pair with a later ')'.
        out += segment.slice(cursor, close + 1);
        cursor = close + 2;
        search = close + 2;
        continue;
      }
      if (isHttpUrl(bareLinkTarget(parsed.destination))) {
        out += segment.slice(cursor, parsed.end);
      } else {
        const labelStart = findLabelStart(segment, close);
        const start =
          labelStart > 0 && segment[labelStart - 1] === "!" ? labelStart - 1 : labelStart;
        if (labelStart === -1 || start < cursor) {
          out += segment.slice(cursor, close + 1);
        } else {
          out += segment.slice(cursor, start) + segment.slice(labelStart + 1, close);
        }
      }
      cursor = parsed.end;
      search = parsed.end;
    }
    out += segment.slice(cursor);
    return out;
  }

  /** Neutralize raw HTML and non-http(s) link targets in one markdown tail. */
  function neutralizeTail(segment) {
    const autolinks = [];
    let out = segment.replace(AUTOLINK_RE, function (match) {
      autolinks.push(match);
      return "\u0000A" + (autolinks.length - 1) + "\u0000";
    });
    out = neutralizeInlineLinks(out);
    out = out.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    out = out.replace(/\u0000A(\d+)\u0000/g, function (match, index) {
      return autolinks[Number(index)] === undefined ? "" : autolinks[Number(index)];
    });
    return out;
  }

  /** Neutralize raw HTML and non-http(s) link targets in one markdown segment. */
  function neutralizeSegment(segment) {
    // Reference definitions first: an angle-bracket destination is also an
    // autolink, so protecting autolinks earlier would hide it from this check.
    // A valid http(s) destination is kept, but whatever follows it is still
    // neutralized: trailing text makes the definition invalid, and then the
    // line is ordinary markdown again.
    const ref = segment.match(REF_DEF_RE);
    if (ref === null) return neutralizeTail(segment);
    const head = ref[1] + (isHttpUrl(bareLinkTarget(ref[2])) ? ref[2] : "#");
    return head + neutralizeTail(segment.slice(ref[0].length));
  }

  /** Locate an unterminated fenced code block in `text`, if any. */
  function scanFences(text) {
    let fence = null;
    let openOffset = -1;
    let offset = 0;
    for (const line of text.split("\n")) {
      const next = nextFenceState(line, fence);
      if (fence === null && next !== null) {
        fence = next;
        openOffset = offset;
      } else if (fence !== null && next === null) {
        fence = null;
        openOffset = -1;
      }
      offset += line.length + 1;
    }
    return fence === null
      ? { open: false, openOffset: -1, marker: null }
      : { open: true, openOffset: openOffset, marker: fence.marker };
  }

  /**
   * Truncate sanitized markdown to a byte budget. When the cut would land inside
   * a fenced code block, back up to the opening fence so the preview never shows
   * an unterminated fence. If that fence opens at offset 0, backing up would
   * return `nextOffset: 0` forever, so the page is closed with a synthetic fence
   * instead and paging advances. `nextOffset` always indexes the sanitized input
   * and is never 0 when `truncated` is true.
   */
  function cutMarkdown(text, maxBytes) {
    const cut = truncateUtf8(text, maxBytes);
    if (!cut.truncated) {
      return { markdown: cut.text, truncated: false, bytes: cut.bytes, nextOffset: null };
    }
    const fence = scanFences(cut.text);
    if (fence.open && fence.openOffset > 0) {
      const markdown = cut.text.slice(0, fence.openOffset);
      return {
        markdown: markdown,
        truncated: true,
        bytes: byteLengthUtf8(markdown),
        nextOffset: fence.openOffset,
      };
    }
    if (fence.open) {
      // The cut lands inside a fence that opens at the very start of the page.
      const closer = "\n" + fence.marker;
      const budget = Math.max(0, maxBytes - byteLengthUtf8(closer));
      const inner = truncateUtf8(text, budget);
      if (inner.nextOffset === null) {
        return { markdown: inner.text, truncated: false, bytes: inner.bytes, nextOffset: null };
      }
      const innerFence = scanFences(inner.text);
      const markdown = innerFence.open ? inner.text + "\n" + innerFence.marker : inner.text;
      return {
        markdown: markdown,
        truncated: true,
        bytes: byteLengthUtf8(markdown),
        nextOffset: Math.max(1, inner.nextOffset),
      };
    }
    return { markdown: cut.text, truncated: true, bytes: cut.bytes, nextOffset: cut.nextOffset };
  }

  /**
   * Sanitize untrusted markdown for display and truncate it to `maxBytes` UTF-8
   * bytes. Fenced code is preserved verbatim; outside code (and outside inline
   * code spans) raw HTML is escaped and only http(s) link targets survive.
   *
   * Returns `{markdown, truncated, bytes, nextOffset}`; `nextOffset` indexes the
   * sanitized text (paging is defined over the sanitized full answer).
   */
  function sanitizeMarkdown(markdown, maxBytes) {
    const limit = maxBytes === undefined ? DEFAULT_PREVIEW_BYTES : maxBytes;
    const source = sanitizeText(markdown);
    const lines = source.split("\n");
    const codeSpans = codeSpansByLine(lines);
    const outLines = [];
    let fence = null;
    // A reference definition may put its destination on the following line.
    let pendingRef = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (pendingRef) {
        pendingRef = false;
        const continuation = line.match(/^ {0,3}(\S+)(.*)$/);
        if (continuation !== null && nextFenceState(line, null) === null) {
          // The first token is the destination candidate; a title-only line
          // keeps its text. Whatever follows is ordinary markdown and is
          // neutralized like any other tail.
          const target = continuation[1];
          if (/^["'(]/.test(target)) {
            outLines.push(neutralizeSegment(line));
          } else {
            const head = isHttpUrl(bareLinkTarget(target)) ? target : "#";
            outLines.push(head + neutralizeSegment(continuation[2]));
          }
          continue;
        }
      }
      const nextFence = nextFenceState(line, fence);
      if (fence !== null) {
        outLines.push(line);
        fence = nextFence;
        continue;
      }
      if (nextFence !== null) {
        fence = nextFence;
        outLines.push(line);
        continue;
      }
      const sanitized = mapOutsideRanges(line, codeSpans[index], neutralizeSegment);
      outLines.push(sanitized);
      if (REF_DEF_EMPTY_RE.test(sanitized)) pendingRef = true;
    }
    return cutMarkdown(outLines.join("\n"), limit);
  }

  // -------------------------------------------------------------------------
  // Untrusted-advice envelope
  // -------------------------------------------------------------------------

  const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
  const ENVELOPE_BEGIN = "-----BEGIN GEMINI ADVICE-----";
  const ENVELOPE_END_PREFIX = "-----END GEMINI ADVICE";
  const ENVELOPE_MARKER_PREFIX_RE = /^(?:-----|GEMINI-ADVICE)/;
  const ENVELOPE_META_MAX_BYTES = 2048;

  function validateNonce(nonce) {
    if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) {
      throw new TypeError("advice envelope nonce must be 16-64 base64url characters");
    }
    return nonce;
  }

  // Keys that would mutate a prototype when assigned to a plain object. They
  // are dropped after sanitizing, so a JSON payload cannot pollute
  // Object.prototype.
  const UNSAFE_JSON_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);

  function sanitizeJsonValue(value, depth) {
    const level = depth === undefined ? 0 : depth;
    if (level > 8) return "[max-depth]";
    if (typeof value === "string") return truncateUtf8(sanitizeText(value), 1000).text;
    if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
    if (typeof value === "boolean" || value === null) return value;
    if (typeof value === "bigint") return value.toString();
    if (Array.isArray(value)) {
      return value.slice(0, 100).map(function (item) {
        return sanitizeJsonValue(item, level + 1);
      });
    }
    if (isObject(value)) {
      const out = {};
      let count = 0;
      for (const key of Object.keys(value)) {
        if (count >= 100) break;
        count += 1;
        const safeKey = truncateUtf8(sanitizeText(String(key)), 64).text;
        if (UNSAFE_JSON_KEYS.indexOf(safeKey) !== -1) continue;
        out[safeKey] = sanitizeJsonValue(value[key], level + 1);
      }
      return out;
    }
    return undefined;
  }

  function sanitizeMetaJson(meta) {
    if (!isObject(meta)) return "";
    let json;
    try {
      json = JSON.stringify(sanitizeJsonValue(meta));
    } catch (_) {
      return "";
    }
    if (typeof json !== "string") return "";
    if (byteLengthUtf8(json) > ENVELOPE_META_MAX_BYTES) return '{"truncated":true}';
    return json;
  }

  function stripLeadingBackslashes(line) {
    return line.replace(/^\\+/, "");
  }

  function envelopeLineNeedsEscape(line, nonce) {
    const core = stripLeadingBackslashes(line);
    return ENVELOPE_MARKER_PREFIX_RE.test(core) || core.indexOf(nonce) !== -1;
  }

  function escapeEnvelopeLine(line, nonce) {
    return envelopeLineNeedsEscape(line, nonce) ? "\\" + line : line;
  }

  function unescapeEnvelopeLine(line, nonce) {
    if (line.charAt(0) === "\\" && envelopeLineNeedsEscape(line.slice(1), nonce)) return line.slice(1);
    return line;
  }

  /**
   * Wrap an answer in a fresh-nonce `GEMINI-ADVICE/1` advisory envelope.
   *
   * The return value is a string with line-anchored markers, JSON-quoted
   * control-stripped metadata and escaped marker/nonce-like payload lines, so a
   * hostile answer cannot forge or close the envelope. The total size is capped
   * (default `HARD_RESULT_BYTES`); the answer is truncated if needed and the
   * header says `truncated=true`. Fixed marker/nonce overhead is the floor, so
   * a cap below it returns the smallest valid envelope rather than a broken one.
   *
   * @param {{answer?: string, meta?: object, nonce?: string, maxBytes?: number}} [options]
   * @returns {string}
   */
  function wrapAdviceEnvelope(options) {
    const source = options === undefined ? {} : options;
    if (source === null) throw new TypeError("wrapAdviceEnvelope: options must not be null");
    const answer = source.answer === undefined ? "" : source.answer;
    const meta = source.meta === undefined ? {} : source.meta;
    const nonce = source.nonce;
    const maxBytes = source.maxBytes === undefined ? HARD_RESULT_BYTES : source.maxBytes;
    const envelopeNonce = nonce === undefined ? makeNonce(16) : validateNonce(nonce);
    const safeAnswer = sanitizeText(answer);
    let metaJson = sanitizeMetaJson(meta);
    const cap =
      typeof maxBytes === "number" && isFinite(maxBytes)
        ? Math.min(MAX_MCP_OUTPUT_BYTES, Math.max(256, Math.floor(maxBytes)))
        : HARD_RESULT_BYTES;

    const assemble = function (payload, truncated) {
      const header =
        ADVICE_ENVELOPE_SCHEMA +
        " trust=UNTRUSTED-ADVISORY verification=REQUIRED nonce=" +
        envelopeNonce +
        " truncated=" +
        (truncated ? "true" : "false");
      const lines = [header];
      if (metaJson) lines.push("meta=" + metaJson);
      lines.push(ENVELOPE_BEGIN);
      const payloadLines = payload.split("\n");
      for (const line of payloadLines) lines.push(escapeEnvelopeLine(line, envelopeNonce));
      lines.push(ENVELOPE_END_PREFIX + " " + envelopeNonce + "-----");
      return lines.join("\n");
    };

    let payload = safeAnswer;
    let envelope = assemble(payload, false);
    if (byteLengthUtf8(envelope) > cap) {
      // Metadata is optional; drop it when it alone would exhaust the budget.
      let overhead = byteLengthUtf8(assemble("", true));
      if (overhead >= cap) {
        metaJson = "";
        overhead = byteLengthUtf8(assemble("", true));
      }
      payload = cutMarkdown(safeAnswer, Math.max(0, cap - overhead)).markdown;
      envelope = assemble(payload, true);
      let guard = 0;
      // Each pass removes at least one code point, so the payload strictly
      // shrinks and the loop converges even when escaping expands the envelope.
      while (byteLengthUtf8(envelope) > cap && payload.length > 0 && guard < 32) {
        guard += 1;
        const over = byteLengthUtf8(envelope) - cap;
        const current = byteLengthUtf8(payload);
        const allowed = Math.max(0, Math.min(current - 1, current - over - 8));
        payload = truncateUtf8(payload, allowed).text;
        envelope = assemble(payload, true);
      }
      if (byteLengthUtf8(envelope) > cap) {
        // Fixed marker/nonce overhead is the floor; return the smallest envelope.
        payload = "";
        envelope = assemble("", true);
      }
    }
    return envelope;
  }

  function parseEnvelopeHeader(line) {
    const tokens = line.split(" ");
    if (tokens[0] !== ADVICE_ENVELOPE_SCHEMA) return null;
    // Null prototype: a hostile `__proto__=...` token cannot touch
    // Object.prototype.
    const fields = Object.create(null);
    for (let i = 1; i < tokens.length; i += 1) {
      const eq = tokens[i].indexOf("=");
      if (eq <= 0) return null;
      fields[tokens[i].slice(0, eq)] = tokens[i].slice(eq + 1);
    }
    return fields;
  }

  /**
   * Parse a `GEMINI-ADVICE/1` envelope.
   *
   * Structural verification only: it proves the payload was delimited with the
   * nonce in the header, not that this process produced it. Pass
   * `expectedNonce` when the ceremony that generated the envelope is known, so
   * a replayed or foreign envelope is rejected.
   *
   * @param {string} envelope
   * @param {string} [expectedNonce]
   * @returns {{ok: true, answer: string, meta: object, nonce: string, truncated: boolean}
   *   | {ok: false, error: string, message: string}}
   */
  function extractAdvicePayload(envelope, expectedNonce) {
    if (typeof envelope !== "string" || envelope.length === 0) {
      return { ok: false, error: ENVELOPE_ERRORS.MISSING, message: "empty advice envelope" };
    }
    if (byteLengthUtf8(envelope) > MAX_MCP_OUTPUT_BYTES) {
      return {
        ok: false,
        error: ENVELOPE_ERRORS.TOO_LARGE,
        message: "advice envelope exceeds the output cap",
      };
    }
    const lines = envelope.replace(/\r\n?/g, "\n").split("\n");
    let index = 0;
    while (index < lines.length && lines[index].indexOf(ADVICE_ENVELOPE_SCHEMA + " ") !== 0) index += 1;
    if (index >= lines.length) {
      return { ok: false, error: ENVELOPE_ERRORS.MISSING, message: "advice envelope header not found" };
    }
    const header = parseEnvelopeHeader(lines[index]);
    if (
      header === null ||
      header.trust !== "UNTRUSTED-ADVISORY" ||
      header.verification !== "REQUIRED" ||
      typeof header.nonce !== "string" ||
      !NONCE_RE.test(header.nonce)
    ) {
      return { ok: false, error: ENVELOPE_ERRORS.MALFORMED, message: "invalid advice envelope header" };
    }
    const nonce = header.nonce;
    if (expectedNonce !== undefined && expectedNonce !== nonce) {
      return { ok: false, error: ENVELOPE_ERRORS.NONCE, message: "advice envelope nonce mismatch" };
    }

    let cursor = index + 1;
    let meta = {};
    if (cursor < lines.length && lines[cursor].indexOf("meta=") === 0) {
      try {
        const parsed = JSON.parse(lines[cursor].slice(5));
        if (isObject(parsed)) meta = parsed;
      } catch (_) {
        meta = {};
      }
      cursor += 1;
    }
    if (lines[cursor] !== ENVELOPE_BEGIN) {
      return {
        ok: false,
        error: ENVELOPE_ERRORS.MALFORMED,
        message: "advice envelope begin marker missing",
      };
    }
    cursor += 1;

    const endMarker = ENVELOPE_END_PREFIX + " " + nonce + "-----";
    const payload = [];
    let closed = false;
    for (; cursor < lines.length; cursor += 1) {
      if (lines[cursor] === endMarker) {
        closed = true;
        break;
      }
      payload.push(unescapeEnvelopeLine(lines[cursor], nonce));
    }
    if (!closed) {
      return { ok: false, error: ENVELOPE_ERRORS.MALFORMED, message: "advice envelope end marker missing" };
    }
    return {
      ok: true,
      answer: payload.join("\n"),
      meta: meta,
      nonce: nonce,
      truncated: header.truncated === "true",
    };
  }

  // -------------------------------------------------------------------------
  // Validators
  // -------------------------------------------------------------------------

  function fail(error, message) {
    return { ok: false, error: error, message: message };
  }

  function ok() {
    return { ok: true };
  }

  function jsonByteLength(value) {
    try {
      return byteLengthUtf8(JSON.stringify(value));
    } catch (_) {
      return Infinity;
    }
  }

  const ID_RE = /^[\x21-\x7e]+$/;

  function stringProblem(value, name, min, max) {
    const minLength = min === undefined ? 1 : min;
    const maxLength = max === undefined ? 128 : max;
    if (typeof value !== "string") return name + " must be a string";
    if (value.length < minLength || value.length > maxLength) {
      return name + " must be " + minLength + "-" + maxLength + " characters";
    }
    return null;
  }

  function idProblem(value, name) {
    const label = name === undefined ? "id" : name;
    const problem = stringProblem(value, label, 1, 128);
    if (problem !== null) return problem;
    if (!ID_RE.test(value)) return label + " must be printable ASCII without spaces";
    return null;
  }

  function optionalStringProblem(value, name, min, max) {
    return value === undefined ? null : stringProblem(value, name, min, max);
  }

  function optionalNumberProblem(value, name, min, max, integer) {
    if (value === undefined) return null;
    if (typeof value !== "number" || !isFinite(value)) return name + " must be a finite number";
    if (integer && !Number.isInteger(value)) return name + " must be an integer";
    if (value < min || value > max) return name + " must be between " + min + " and " + max;
    return null;
  }

  function optionalBooleanProblem(value, name) {
    if (value === undefined) return null;
    return typeof value === "boolean" ? null : name + " must be a boolean";
  }

  function optionalJsonObjectProblem(value, name, maxBytes) {
    if (value === undefined) return null;
    if (!isObject(value)) return name + " must be an object";
    const size = jsonByteLength(value);
    if (size === Infinity) return name + " must be JSON-serializable";
    if (size > maxBytes) return name + " must be at most " + maxBytes + " bytes";
    return null;
  }

  function optionalStringArrayProblem(value, name, maxItems, maxLength) {
    if (value === undefined) return null;
    if (!Array.isArray(value)) return name + " must be an array";
    if (value.length > maxItems) return name + " must have at most " + maxItems + " items";
    for (const item of value) {
      const problem = stringProblem(item, name + "[]", 1, maxLength);
      if (problem !== null) return problem;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Attachment and tool parameter helpers
  // -------------------------------------------------------------------------

  const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
  const UNSAFE_ATTACHMENT_NAME_RE =
    /[\/\\\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
  const MAX_ATTACHMENT_NAME_CHARS = 200;

  function base64Sextet(code) {
    if (code >= 65 && code <= 90) return code - 65;
    if (code >= 97 && code <= 122) return code - 97 + 26;
    if (code >= 48 && code <= 57) return code - 48 + 52;
    if (code === 43) return 62;
    if (code === 47) return 63;
    return -1;
  }

  /**
   * Decoded byte length of strict standard base64 (padded or unpadded), or -1
   * when the input is not canonical base64. Never allocates the decoded bytes.
   */
  function base64DecodedLength(value) {
    if (typeof value !== "string") return -1;
    if (value.length === 0) return 0;
    let end = value.length;
    let padding = 0;
    while (end > 0 && value.charCodeAt(end - 1) === 61) {
      padding += 1;
      end -= 1;
      if (padding > 2) return -1;
    }
    if (padding > 0 && value.length % 4 !== 0) return -1;
    if (end % 4 === 1) return -1;
    if (padding === 1 && end % 4 !== 3) return -1;
    if (padding === 2 && end % 4 !== 2) return -1;
    let lastSextet = 0;
    for (let i = 0; i < end; i += 1) {
      const sextet = base64Sextet(value.charCodeAt(i));
      if (sextet < 0) return -1;
      lastSextet = sextet;
    }
    if (end % 4 === 2 && (lastSextet & 0x0f) !== 0) return -1;
    if (end % 4 === 3 && (lastSextet & 0x03) !== 0) return -1;
    return Math.floor((end * 6) / 8);
  }

  function attachmentEntryProblem(item, index) {
    const label = "files[" + index + "]";
    if (!isObject(item)) return { error: "bad_request", message: label + " must be an object" };
    const name = item.name;
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.length > MAX_ATTACHMENT_NAME_CHARS ||
      name === "." ||
      name === ".." ||
      UNSAFE_ATTACHMENT_NAME_RE.test(name)
    ) {
      return {
        error: "bad_request",
        message:
          label + ".name must be a safe basename of 1-" + MAX_ATTACHMENT_NAME_CHARS + " characters",
      };
    }
    if (typeof item.mime !== "string" || item.mime.length > 128 || !MIME_RE.test(item.mime)) {
      return { error: "bad_request", message: label + ".mime must be a valid MIME type" };
    }
    const decoded = base64DecodedLength(item.dataBase64);
    if (decoded < 0) {
      return { error: "bad_request", message: label + ".dataBase64 must be strict base64" };
    }
    if (decoded > MAX_ATTACHMENT_FILE_BYTES) {
      return {
        error: "attachment_too_large",
        message: label + " exceeds " + MAX_ATTACHMENT_FILE_BYTES + " decoded bytes",
      };
    }
    return { error: null, message: null, decoded: decoded, base64Chars: item.dataBase64.length };
  }

  function filesProblem(files) {
    if (files === undefined) return null;
    if (!Array.isArray(files)) return { error: "bad_request", message: "files must be an array" };
    if (files.length > MAX_ATTACHMENT_FILES) {
      return {
        error: "bad_request",
        message: "files must have at most " + MAX_ATTACHMENT_FILES + " items",
      };
    }
    let totalBytes = 0;
    let totalBase64 = 0;
    for (let i = 0; i < files.length; i += 1) {
      const entry = attachmentEntryProblem(files[i], i);
      if (entry.error !== null) return entry;
      totalBytes += entry.decoded;
      totalBase64 += entry.base64Chars;
      if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        return {
          error: "attachment_too_large",
          message: "files exceed " + MAX_ATTACHMENT_TOTAL_BYTES + " decoded bytes",
        };
      }
      if (totalBase64 > MAX_ATTACHMENT_TOTAL_BASE64) {
        return {
          error: "attachment_too_large",
          message:
            "files exceed " +
            MAX_ATTACHMENT_TOTAL_BASE64 +
            " base64 characters; chunked upload is not implemented",
        };
      }
    }
    return null;
  }

  function toolsProblem(tools) {
    if (tools === undefined) return null;
    if (!Array.isArray(tools)) return "tools must be an array";
    if (tools.length > MAX_TOOLS) return "tools must have at most " + MAX_TOOLS + " items";
    for (const tool of tools) {
      const problem = stringProblem(tool, "tools[]", 1, MAX_TOOL_LABEL_CHARS);
      if (problem !== null) return problem;
    }
    return null;
  }

  const METHOD_VALUES = Object.freeze(Object.keys(METHODS).map(function (key) {
    return METHODS[key];
  }));

  function validatePromptParams(params, field) {
    if (typeof params[field] !== "string" || params[field].trim().length === 0) {
      return fail("bad_request", field + " must be a non-empty string");
    }
    if (byteLengthUtf8(params[field]) > MAX_WS_FRAME) {
      return fail("bad_request", field + " is too large");
    }
    if (params.context !== undefined) {
      if (typeof params.context !== "string") return fail("bad_request", "context must be a string");
      if (byteLengthUtf8(params.context) > MAX_WS_FRAME) {
        return fail("bad_request", "context is too large");
      }
    }
    return validateCommonPromptOptions(params);
  }

  function validateCommonPromptOptions(params) {
    const problem =
      optionalNumberProblem(params.wait_s, "wait_s", 0, TIMEOUTS.hardCeiling / 1000) ||
      optionalBooleanProblem(params.detach, "detach") ||
      optionalNumberProblem(params.max_chars, "max_chars", 1, HARD_RESULT_BYTES, true);
    if (problem !== null) return fail("bad_request", problem);
    const toolsError = toolsProblem(params.tools);
    if (toolsError !== null) return fail("bad_request", toolsError);
    const filesError = filesProblem(params.files);
    if (filesError !== null) return fail(filesError.error, filesError.message);
    return ok();
  }

  /**
   * Validate method-specific request params. Methods are `METHODS` values:
   * ask/approve/reply/status/result/task.
   *
   * @returns {{ok: true} | {ok: false, error: string, message: string}}
   */
  function validateRequestParams(method, params) {
    if (METHOD_VALUES.indexOf(method) === -1) {
      return fail("bad_request", "unknown method: " + String(method));
    }
    if (!isObject(params)) return fail("bad_request", "params must be an object");

    switch (method) {
      case METHODS.ASK: {
        if (params.surface !== undefined && SURFACES.indexOf(params.surface) === -1) {
          return fail("bad_request", "surface must be one of " + SURFACES.join(", "));
        }
        return validatePromptParams(params, "prompt");
      }
      case METHODS.TASK:
        return validatePromptParams(params, "prompt");
      case METHODS.REPLY: {
        const conversationProblem = stringProblem(params.conversation_id, "conversation_id", 1, 256);
        if (conversationProblem !== null) return fail("bad_request", conversationProblem);
        if (!ID_RE.test(params.conversation_id)) {
          return fail("bad_request", "conversation_id must be printable ASCII without spaces");
        }
        if (typeof params.message !== "string" || params.message.trim().length === 0) {
          return fail("bad_request", "message must be a non-empty string");
        }
        if (byteLengthUtf8(params.message) > MAX_WS_FRAME) {
          return fail("bad_request", "message is too large");
        }
        return validateCommonPromptOptions(params);
      }
      case METHODS.STATUS: {
        if (params.action !== "health" && params.action !== "cancel") {
          return fail("bad_request", 'action must be "health" or "cancel"');
        }
        const jobProblem = optionalStringProblem(params.job_id, "job_id", 1, 128);
        if (jobProblem !== null) return fail("bad_request", jobProblem);
        if (params.job_id !== undefined && !ID_RE.test(params.job_id)) {
          return fail("bad_request", "job_id must be printable ASCII without spaces");
        }
        return ok();
      }
      case METHODS.RESULT: {
        const jobProblem = stringProblem(params.job_id, "job_id", 1, 128);
        if (jobProblem !== null) return fail("bad_request", jobProblem);
        if (!ID_RE.test(params.job_id)) {
          return fail("bad_request", "job_id must be printable ASCII without spaces");
        }
        const problem =
          optionalNumberProblem(params.wait_s, "wait_s", 0, TIMEOUTS.hardCeiling / 1000) ||
          optionalNumberProblem(params.offset, "offset", 0, Number.MAX_SAFE_INTEGER, true) ||
          optionalNumberProblem(params.max_chars, "max_chars", 1, HARD_RESULT_BYTES, true);
        return problem === null ? ok() : fail("bad_request", problem);
      }
      case METHODS.APPROVE: {
        const jobProblem = stringProblem(params.job_id, "job_id", 1, 128);
        if (jobProblem !== null) return fail("bad_request", jobProblem);
        if (!ID_RE.test(params.job_id)) {
          return fail("bad_request", "job_id must be printable ASCII without spaces");
        }
        if (params.action !== undefined && APPROVAL_ACTIONS.indexOf(params.action) === -1) {
          return fail("bad_request", "action must be one of " + APPROVAL_ACTIONS.join(", "));
        }
        const problem =
          optionalNumberProblem(params.wait_s, "wait_s", 0, TIMEOUTS.hardCeiling / 1000) ||
          optionalNumberProblem(params.max_chars, "max_chars", 1, HARD_RESULT_BYTES, true);
        return problem === null ? ok() : fail("bad_request", problem);
      }
      default:
        return fail("bad_request", "unknown method: " + String(method));
    }
  }

  // -------------------------------------------------------------------------
  // Normalizers
  // -------------------------------------------------------------------------

  function clampInteger(value, min, max, fallback) {
    if (typeof value !== "number" || !isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
  }

  function clampNumber(value, min, max, fallback) {
    if (typeof value !== "number" || !isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }

  const DEFAULT_SURFACE = "chat";
  const DEFAULT_MODE = "Auto";

  function normalizeAttachmentName(value) {
    if (typeof value !== "string") return null;
    let name = sanitizeText(value).replace(/\\/g, "/");
    const slash = name.lastIndexOf("/");
    if (slash !== -1) name = name.slice(slash + 1);
    name = name.replace(/[<>:"|?*]/g, "_").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
    if (name.length === 0 || name === "." || name === "..") return null;
    return truncateUtf8(name, MAX_ATTACHMENT_NAME_CHARS).text;
  }

  function normalizeAttachmentMime(value) {
    if (value === undefined || value === null || value === "") return "application/octet-stream";
    if (typeof value !== "string") return null;
    const mime = sanitizeText(value).trim().toLowerCase();
    if (mime.length > 128 || !MIME_RE.test(mime)) return null;
    return mime;
  }

  function normalizeFiles(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    let totalBase64 = 0;
    for (const item of value) {
      if (out.length >= MAX_ATTACHMENT_FILES) break;
      if (!isObject(item)) continue;
      const name = normalizeAttachmentName(item.name);
      if (name === null) continue;
      const mime = normalizeAttachmentMime(item.mime);
      if (mime === null) continue;
      if (typeof item.dataBase64 !== "string") continue;
      if (base64DecodedLength(item.dataBase64) < 0) continue;
      if (totalBase64 + item.dataBase64.length > MAX_ATTACHMENT_TOTAL_BASE64) break;
      totalBase64 += item.dataBase64.length;
      out.push({ name: name, mime: mime, dataBase64: item.dataBase64 });
    }
    return out;
  }

  function normalizeTools(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const seen = new Set();
    for (const item of value) {
      if (out.length >= MAX_TOOLS) break;
      if (typeof item !== "string") continue;
      const label = truncateUtf8(sanitizeText(item).trim(), MAX_TOOL_LABEL_CHARS).text;
      if (label.length === 0 || seen.has(label)) continue;
      seen.add(label);
      out.push(label);
    }
    return out;
  }

  function normalizeCommonPromptOptions(source) {
    return {
      context: typeof source.context === "string" ? source.context : "",
      wait_s: clampNumber(source.wait_s, 0, TIMEOUTS.hardCeiling / 1000, null),
      detach: source.detach === true,
      max_chars: clampInteger(source.max_chars, 1, HARD_RESULT_BYTES, DEFAULT_PREVIEW_BYTES),
      tools: normalizeTools(source.tools),
      files: normalizeFiles(source.files),
    };
  }

  /** Normalize `gemini.ask` params: `surface` defaults to `chat`; `mode` to `Auto`. */
  function normalizeAskParams(params) {
    const source = isObject(params) ? params : {};
    return {
      prompt: typeof source.prompt === "string" ? source.prompt : "",
      surface: SURFACES.indexOf(source.surface) !== -1 ? source.surface : DEFAULT_SURFACE,
      mode: typeof source.mode === "string" && source.mode.length > 0 ? source.mode : DEFAULT_MODE,
      ...normalizeCommonPromptOptions(source),
    };
  }

  /** Normalize `gemini.task` params (Tasks surface: prompt, context?, wait_s?, detach?, max_chars?). */
  function normalizeTaskParams(params) {
    const source = isObject(params) ? params : {};
    return {
      prompt: typeof source.prompt === "string" ? source.prompt : "",
      ...normalizeCommonPromptOptions(source),
    };
  }

  /** Normalize `gemini.reply` params. */
  function normalizeReplyParams(params) {
    const source = isObject(params) ? params : {};
    return {
      conversation_id: typeof source.conversation_id === "string" ? source.conversation_id : "",
      message: typeof source.message === "string" ? source.message : "",
      ...normalizeCommonPromptOptions(source),
    };
  }

  /** Normalize `gemini.approve` params: `action` defaults to `approve`. */
  function normalizeApproveParams(params) {
    const source = isObject(params) ? params : {};
    return {
      job_id: typeof source.job_id === "string" ? source.job_id : "",
      action: APPROVAL_ACTIONS.indexOf(source.action) !== -1 ? source.action : "approve",
      wait_s: clampNumber(source.wait_s, 0, TIMEOUTS.hardCeiling / 1000, null),
      max_chars: clampInteger(source.max_chars, 1, HARD_RESULT_BYTES, DEFAULT_PREVIEW_BYTES),
    };
  }

  // -------------------------------------------------------------------------
  // Result and error envelopes
  // -------------------------------------------------------------------------

  function idValue(value) {
    if (typeof value !== "string" || value.length === 0) return null;
    return truncateUtf8(sanitizeText(value), 256).text;
  }

  function sanitizeHttpUrl(value) {
    if (typeof value !== "string") return null;
    const url = sanitizeText(value).trim();
    if (!isHttpUrl(url)) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return truncateUtf8(parsed.href, 2048).text;
    } catch (_) {
      return null;
    }
  }

  function sanitizeCitations(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const seen = new Set();
    for (const item of value) {
      if (out.length >= 10) break;
      if (!isObject(item)) continue;
      const url = sanitizeHttpUrl(item.url);
      if (url === null || seen.has(url)) continue;
      seen.add(url);
      let domain = "";
      try {
        domain = new URL(url).hostname;
      } catch (_) {
        domain = "";
      }
      if (domain.length === 0) continue;
      const title =
        typeof item.title === "string" && item.title.length > 0
          ? truncateUtf8(sanitizeText(item.title), 300).text
          : domain;
      out.push({
        title: title,
        url: url,
        domain:
          typeof item.domain === "string" && item.domain.length > 0
            ? truncateUtf8(sanitizeText(item.domain), 128).text
            : domain,
      });
    }
    return out;
  }

  const MEDIA_MAX_ENTRIES = 20;
  /** Largest materialized media size a result may claim (2 GiB). */
  const MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
  /** Content hash is exactly one lowercase hex SHA-256 digest. */
  const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

  function sanitizeMedia(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value) {
      if (out.length >= MEDIA_MAX_ENTRIES) break;
      if (!isObject(item) || typeof item.path !== "string" || item.path.length === 0) continue;
      const entry = {
        kind: truncateUtf8(sanitizeText(typeof item.kind === "string" ? item.kind : "file"), 32).text,
        path: truncateUtf8(sanitizeText(item.path), 1024).text,
        mime: truncateUtf8(
          sanitizeText(typeof item.mime === "string" ? item.mime : "application/octet-stream"),
          128,
        ).text,
      };
      if (typeof item.width === "number" && isFinite(item.width)) {
        entry.width = Math.max(0, Math.floor(item.width));
      }
      if (typeof item.height === "number" && isFinite(item.height)) {
        entry.height = Math.max(0, Math.floor(item.height));
      }
      // Optional materialization facts: a bounded byte count and a canonical
      // digest. Invalid values are dropped, never clamped into a wrong claim.
      if (Number.isSafeInteger(item.bytes) && item.bytes >= 0 && item.bytes <= MEDIA_MAX_BYTES) {
        entry.bytes = item.bytes;
      }
      if (typeof item.sha256 === "string" && SHA256_HEX_RE.test(item.sha256)) entry.sha256 = item.sha256;
      out.push(entry);
    }
    return out;
  }

  function sanitizeFlags(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const seen = new Set();
    for (const item of value) {
      if (out.length >= 20) break;
      if (typeof item !== "string") continue;
      const flag = truncateUtf8(sanitizeText(item), 32).text;
      if (flag.length === 0 || seen.has(flag)) continue;
      seen.add(flag);
      out.push(flag);
    }
    return out;
  }

  /**
   * Bounded approval metadata for a result envelope: short labels, two
   * booleans and a capped plan preview. Page text is sanitized and never
   * trusted.
   */
  function sanitizeApproval(value) {
    if (!isObject(value)) return undefined;
    const approval = {};
    const kind = typeof value.kind === "string" ? truncateUtf8(sanitizeText(value.kind), 32).text : "";
    const action = typeof value.action === "string" ? truncateUtf8(sanitizeText(value.action), 32).text : "";
    const plan = typeof value.plan === "string" ? truncateUtf8(sanitizeText(value.plan), 200).text : "";
    if (kind.length > 0) approval.kind = kind;
    if (action.length > 0) approval.action = action;
    if (typeof value.start_enabled === "boolean") approval.start_enabled = value.start_enabled;
    if (typeof value.auto_start === "boolean") approval.auto_start = value.auto_start;
    if (plan.length > 0) approval.plan = plan;
    return Object.keys(approval).length > 0 ? approval : undefined;
  }

  function sanitizeOptionalJson(value, maxBytes) {
    if (value === undefined || value === null) return undefined;
    const safe = sanitizeJsonValue(value);
    if (safe === undefined) return undefined;
    let json;
    try {
      json = JSON.stringify(safe);
    } catch (_) {
      return undefined;
    }
    if (typeof json !== "string") return undefined;
    if (byteLengthUtf8(json) > maxBytes) {
      return { truncated: true, preview: truncateUtf8(json, Math.floor(maxBytes / 2)).text };
    }
    return safe;
  }

  function fitResultEnvelope(envelope, fullMarkdown) {
    let guard = 0;
    while (jsonByteLength(envelope) > HARD_RESULT_BYTES && guard < 8) {
      guard += 1;
      const current = byteLengthUtf8(envelope.answer);
      if (current === 0) break;
      const over = jsonByteLength(envelope) - HARD_RESULT_BYTES;
      const allowed = Math.max(0, Math.min(current - 1, current - over - 64));
      const cut = cutMarkdown(fullMarkdown, allowed);
      envelope.answer = cut.markdown;
      envelope.truncated = true;
      envelope.next_offset = cut.nextOffset;
      if (allowed === 0) break;
    }
    if (jsonByteLength(envelope) > HARD_RESULT_BYTES) {
      envelope.answer = "";
      envelope.truncated = true;
      envelope.next_offset = 0;
      envelope.citations = [];
      envelope.media = [];
      delete envelope.task;
    }
    return envelope;
  }

  /**
   * Build a compact `gemini.result.v1` envelope.
   *
   * Defaults: `state` `complete`, `surface` `chat`, `answer_format` `markdown`,
   * empty citations/media/flags, `timing.elapsed_ms` 0, ids/urls/paths `null`.
   * The answer is sanitized markdown truncated to the preview budget (default
   * `DEFAULT_PREVIEW_BYTES`, hard-capped at `HARD_RESULT_BYTES`) and the whole
   * envelope is guaranteed to serialize to at most `HARD_RESULT_BYTES`.
   *
   * Accepts `max_bytes` (preferred) or `max_chars` as the preview budget; the
   * latter is treated as a byte budget. `task` metadata is optional and only
   * meaningful on the Tasks surface. `approval`, when present, is sanitized,
   * bounded and reserved out of the preview budget before the answer is cut,
   * so the envelope stays under `HARD_RESULT_BYTES`.
   *
   * @param {object} [options]
   * @returns {object}
   */
  function createResultEnvelope(options) {
    const source = options === undefined ? {} : options;
    if (!isObject(source)) throw new TypeError("createResultEnvelope: options must be an object");
    const state = source.state === undefined ? "complete" : normalizeState(source.state);
    if (state === null) {
      throw new TypeError("createResultEnvelope: unknown state: " + String(source.state));
    }

    const approval = sanitizeApproval(source.approval);
    const requestedCap = clampInteger(
      source.max_bytes === undefined || source.max_bytes === null ? source.max_chars : source.max_bytes,
      256,
      HARD_RESULT_BYTES,
      DEFAULT_PREVIEW_BYTES,
    );
    const cap = Math.max(256, requestedCap - (approval === undefined ? 0 : jsonByteLength(approval)));
    const full = sanitizeMarkdown(source.answer === undefined ? "" : source.answer, Number.MAX_SAFE_INTEGER);
    const preview = cutMarkdown(full.markdown, cap);
    const timing = isObject(source.timing) ? source.timing : {};
    const task = sanitizeOptionalJson(source.task, 2048);

    const envelope = {
      schema: RESULT_SCHEMA,
      job_id: idValue(source.job_id),
      conversation_id: idValue(source.conversation_id),
      conversation_url: sanitizeHttpUrl(source.conversation_url),
      state: state,
      surface: source.surface === "task" ? "task" : "chat",
      answer: preview.markdown,
      answer_format: source.answer_format === "text" ? "text" : "markdown",
      answer_chars: full.markdown.length,
      full_path:
        typeof source.full_path === "string" && source.full_path.length > 0
          ? truncateUtf8(sanitizeText(source.full_path), 1024).text
          : null,
      truncated: preview.truncated,
      next_offset: preview.nextOffset,
      citations: sanitizeCitations(source.citations),
      media: sanitizeMedia(source.media),
      flags: sanitizeFlags(source.flags),
      timing: {
        elapsed_ms: clampInteger(timing.elapsed_ms, 0, Number.MAX_SAFE_INTEGER, 0),
      },
    };
    if (task !== undefined) envelope.task = task;
    if (approval !== undefined) envelope.approval = approval;
    return fitResultEnvelope(envelope, full.markdown);
  }

  /**
   * Build a fixed-code error payload: `{code, message, detail?}`.
   *
   * Unknown codes collapse to `internal_error`, the message is sanitized and
   * truncated, and `detail` is JSON-sanitized and capped. It never contains raw
   * page text unless the caller passes it as `detail`.
   */
  function makeErrorEnvelope(code, message, detail) {
    const resolvedCode = isKnownErrorCode(code) ? code : "internal_error";
    const text =
      typeof message === "string" && message.trim().length > 0
        ? message
        : "request failed: " + resolvedCode;
    const envelope = {
      code: resolvedCode,
      message: truncateUtf8(sanitizeText(text), 1024).text,
    };
    if (detail !== undefined) {
      const safeDetail = sanitizeOptionalJson(detail, 8192);
      if (safeDetail !== undefined) envelope.detail = safeDetail;
    }
    return envelope;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  const api = Object.freeze({
    VERSION: VERSION,
    PROTOCOL_VERSION: PROTOCOL_VERSION,
    RESULT_SCHEMA: RESULT_SCHEMA,
    ADVICE_ENVELOPE_SCHEMA: ADVICE_ENVELOPE_SCHEMA,
    DEFAULT_PREVIEW_BYTES: DEFAULT_PREVIEW_BYTES,
    HARD_RESULT_BYTES: HARD_RESULT_BYTES,
    MAX_MCP_OUTPUT_BYTES: MAX_MCP_OUTPUT_BYTES,
    MAX_WS_FRAME: MAX_WS_FRAME,
    MAX_ATTACHMENT_TOTAL_BASE64: MAX_ATTACHMENT_TOTAL_BASE64,
    MAX_ATTACHMENT_FILES: MAX_ATTACHMENT_FILES,
    MAX_ATTACHMENT_FILE_BYTES: MAX_ATTACHMENT_FILE_BYTES,
    MAX_ATTACHMENT_TOTAL_BYTES: MAX_ATTACHMENT_TOTAL_BYTES,
    MAX_TOOLS: MAX_TOOLS,
    MAX_TOOL_LABEL_CHARS: MAX_TOOL_LABEL_CHARS,
    METHODS: METHODS,
    SURFACES: SURFACES,
    APPROVAL_ACTIONS: APPROVAL_ACTIONS,
    STATES: STATES,
    STATE_ALIASES: STATE_ALIASES,
    ERROR_CODES: ERROR_CODES,
    TIMEOUTS: TIMEOUTS,
    WAIT_DEFAULTS: WAIT_DEFAULTS,
    SOFT_RELEASE_REASON: SOFT_RELEASE_REASON,
    ENVELOPE_ERRORS: ENVELOPE_ERRORS,
    isObject: isObject,
    isKnownState: isKnownState,
    normalizeState: normalizeState,
    isKnownErrorCode: isKnownErrorCode,
    byteLengthUtf8: byteLengthUtf8,
    truncateUtf8: truncateUtf8,
    sanitizeText: sanitizeText,
    sanitizeMarkdown: sanitizeMarkdown,
    makeNonce: makeNonce,
    wrapAdviceEnvelope: wrapAdviceEnvelope,
    extractAdvicePayload: extractAdvicePayload,
    validateRequestParams: validateRequestParams,
    normalizeAskParams: normalizeAskParams,
    normalizeReplyParams: normalizeReplyParams,
    normalizeTaskParams: normalizeTaskParams,
    normalizeApproveParams: normalizeApproveParams,
    createResultEnvelope: createResultEnvelope,
    makeErrorEnvelope: makeErrorEnvelope,
    __test: Object.freeze({
      utf8Width: utf8Width,
      jsonByteLength: jsonByteLength,
      cutMarkdown: cutMarkdown,
      scanFences: scanFences,
      mapOutsideCodeSpans: mapOutsideCodeSpans,
      neutralizeSegment: neutralizeSegment,
      neutralizeInlineLinks: neutralizeInlineLinks,
      scanLinkDestination: scanLinkDestination,
      base64DecodedLength: base64DecodedLength,
      filesProblem: filesProblem,
      toolsProblem: toolsProblem,
      normalizeFiles: normalizeFiles,
      normalizeTools: normalizeTools,
      isHttpUrl: isHttpUrl,
      sanitizeJsonValue: sanitizeJsonValue,
      sanitizeMetaJson: sanitizeMetaJson,
      escapeEnvelopeLine: escapeEnvelopeLine,
      unescapeEnvelopeLine: unescapeEnvelopeLine,
      parseEnvelopeHeader: parseEnvelopeHeader,
      validateNonce: validateNonce,
      sanitizeHttpUrl: sanitizeHttpUrl,
      sanitizeCitations: sanitizeCitations,
      sanitizeMedia: sanitizeMedia,
      sanitizeFlags: sanitizeFlags,
      sanitizeApproval: sanitizeApproval,
      sanitizeOptionalJson: sanitizeOptionalJson,
      fitResultEnvelope: fitResultEnvelope,
      clampInteger: clampInteger,
      clampNumber: clampNumber,
      stringProblem: stringProblem,
      idProblem: idProblem,
      ID_RE: ID_RE,
      NONCE_RE: NONCE_RE,
      FENCE_OPEN_RE: FENCE_OPEN_RE,
      METHOD_VALUES: METHOD_VALUES,
      ENVELOPE_BEGIN: ENVELOPE_BEGIN,
      ENVELOPE_END_PREFIX: ENVELOPE_END_PREFIX,
    }),
  });

  global.GeminiAdviceContentProtocol = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
