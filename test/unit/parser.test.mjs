/*
 * Unit tests for extension/content/gemini-parser.js.
 *
 * The parser is a classic content script, so it is loaded as a classic script
 * into a vm context and its public API is read from the context global. The
 * context is given TextDecoder/TextEncoder because a browser content script
 * always has them and the byte-stream tests exercise the streaming decoder.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PARSER_PATH = resolve(ROOT, "extension/content/gemini-parser.js");
const PARSER_SOURCE = readFileSync(PARSER_PATH, "utf8");

function loadParser() {
  const context = vm.createContext({ TextDecoder, TextEncoder });
  vm.runInContext(PARSER_SOURCE, context, { filename: PARSER_PATH });
  return context.GeminiAdviceParser;
}

const P = loadParser();

const json = JSON.stringify;

// Values created inside the vm realm have that realm's prototypes, which
// deepStrictEqual rejects. Copy them into this realm before comparing.
function plain(value) {
  return value === undefined ? undefined : JSON.parse(json(value));
}

// stream-generate: length counts UTF-16 units after the digits INCLUDING the LF.
function sgFrame(body) {
  return `${body.length + 1}\n${body}`;
}

// web-channel: length EXCLUDES the LF.
function wcFrame(body) {
  return `${body.length}\n${body}`;
}

// Build a sparse array from { index: value } pairs.
function element(fields) {
  const result = [];
  for (const [index, value] of Object.entries(fields)) result[Number(index)] = value;
  return result;
}

function wrbRow(inner, fields = {}) {
  const row = ["wrb.fr", null, typeof inner === "string" ? inner : json(inner)];
  for (const [index, value] of Object.entries(fields)) row[Number(index)] = value;
  return row;
}

function wrbFrame(inner, fields) {
  return json([wrbRow(inner, fields)]);
}

// A StreamGenerate inner array carrying one text chunk at [4][0][1][0].
function textInner(text, fields = {}) {
  return element({ 4: [[null, [text]]], ...fields });
}

function errorRow(code, inner) {
  return wrbRow(inner === undefined ? element({}) : inner, {
    5: [null, null, [[null, [code]]]]
  });
}

function split(input, options = {}) {
  const errors = [];
  const result = P.splitFrames(input, {
    ...options,
    onError: (detail) => errors.push(detail)
  });
  return {
    frames: plain(result.frames),
    rest: result.rest,
    convention: result.convention,
    errors: plain(errors)
  };
}

function makeStream(overrides = {}) {
  const events = { frames: [], texts: [], completes: [], errors: [], events: [] };
  const parser = P.createStreamParser({
    onFrame: (frame) => events.frames.push(plain(frame)),
    onText: (text) => events.texts.push(text),
    onComplete: (frame) => events.completes.push(plain(frame)),
    onError: (detail) => events.errors.push(plain(detail)),
    onEvent: (event) => events.events.push(plain(event)),
    ...overrides
  });
  return { parser, events };
}

const INITIAL_STATE = {
  convention: "auto",
  buffered: 0,
  frames: 0,
  errors: 0,
  ended: false,
  complete: false,
  text: "",
  textLength: 0,
  thoughts: "",
  terminalMarker: null,
  lastFrame: null
};

// A JSON body that is invalid when its final character is removed, so the
// shorter stream-generate interpretation can never win by accident.
const BODY = json([1, "abc", true, null]);

describe("API surface", () => {
  it("exposes the documented constants", () => {
    assert.equal(P.VERSION, "1.0.0");
    assert.equal(P.XSSI_PREFIX, ")]}'");
    assert.equal(P.CONVENTIONS.AUTO, "auto");
    assert.equal(P.CONVENTIONS.STREAM_GENERATE, "stream-generate");
    assert.equal(P.CONVENTIONS.WEB_CHANNEL, "web-channel");
    assert.equal(P.CONVENTION_AUTO, P.CONVENTIONS.AUTO);
    assert.equal(P.CONVENTION_STREAM_GENERATE, P.CONVENTIONS.STREAM_GENERATE);
    assert.equal(P.CONVENTION_WEB_CHANNEL, P.CONVENTIONS.WEB_CHANNEL);
  });

  it("exposes the limits and known error codes", () => {
    assert.equal(P.LIMITS.MAX_FRAME_CHARS, 8 * 1024 * 1024);
    assert.equal(P.LIMITS.MAX_BUFFER_CHARS, 16 * 1024 * 1024);
    assert.equal(P.LIMITS.MAX_DIGITS, 10);
    assert.deepEqual(plain(P.ERROR_CODES), [1013, 1037, 1050, 1052, 1060]);
  });

  it("freezes the API and its constant tables", () => {
    assert.ok(Object.isFrozen(P));
    assert.ok(Object.isFrozen(P.CONVENTIONS));
    assert.ok(Object.isFrozen(P.ERROR_CODES));
    assert.ok(Object.isFrozen(P.LIMITS));
  });

  it("exposes every public helper", () => {
    for (const name of [
      "getField",
      "createTextAccumulator",
      "splitFrames",
      "parseStreamGenerateFrame",
      "parseWebChannelFrame",
      "parseFrame",
      "createStreamParser"
    ]) {
      assert.equal(typeof P[name], "function", name);
    }
  });
});

describe("getField", () => {
  it("walks nested array and object paths", () => {
    const value = { a: { b: [10, { c: "deep" }] } };
    assert.equal(P.getField(value, ["a", "b", 1, "c"], null), "deep");
    assert.equal(P.getField(value, "a.b.0", null), 10);
    assert.equal(P.getField(value, "a..b.1.c", null), "deep");
  });

  it("returns the value itself for empty paths", () => {
    const value = { a: 1 };
    assert.equal(P.getField(value, [], null), value);
    assert.equal(P.getField(value, "", null), value);
    assert.equal(P.getField(value, null, null), value);
  });

  it("returns the fallback when a step is missing or not a container", () => {
    assert.equal(P.getField({ a: 1 }, ["a", "b"], "fb"), "fb");
    assert.equal(P.getField({ a: null }, ["a", "b"], "fb"), "fb");
    assert.equal(P.getField({ a: "text" }, ["a", "length"], "fb"), "fb");
    assert.equal(P.getField({ a: 42 }, ["a", "b"], "fb"), "fb");
    assert.equal(P.getField(undefined, ["a"], "fb"), "fb");
    assert.equal(P.getField(null, "a", "fb"), "fb");
  });

  it("only follows own properties", () => {
    assert.equal(P.getField({}, ["toString"], "fb"), "fb");
    assert.equal(P.getField(Object.create({ inherited: 1 }), ["inherited"], "fb"), "fb");
    assert.equal(P.getField({ own: 1 }, ["own"], "fb"), 1);
  });

  it("treats an explicit undefined as missing", () => {
    assert.equal(P.getField({ a: undefined }, ["a"], "fb"), "fb");
    assert.equal(P.getField({ a: 0 }, ["a"], "fb"), 0);
    assert.equal(P.getField({ a: false }, ["a"], "fb"), false);
  });

  it("accepts numeric path steps", () => {
    assert.deepEqual(plain(P.getField([["x"]], 0, null)), ["x"]);
    assert.equal(P.getField([["x"]], [0, 0], null), "x");
  });
});

describe("createTextAccumulator", () => {
  it("starts empty", () => {
    const acc = P.createTextAccumulator();
    assert.equal(acc.get(), "");
    assert.equal(acc.value, "");
    assert.equal(acc.length, 0);
    assert.equal(acc.source, "none");
    assert.equal(acc.updates, 0);
  });

  it("keeps the longest pushed value", () => {
    const acc = P.createTextAccumulator();
    assert.equal(acc.push("abc"), "abc");
    assert.equal(acc.push("ab"), "abc");
    assert.equal(acc.push("abcd"), "abcd");
    assert.equal(acc.push("wxyz"), "wxyz"); // equal length replaces
    assert.equal(acc.get(), "wxyz");
    assert.equal(acc.source, "longest");
    // updates counts every non-empty push, even one that is not adopted.
    assert.equal(acc.updates, 4);
  });

  it("ignores non-strings and empty pushes", () => {
    const acc = P.createTextAccumulator();
    for (const value of [null, undefined, 5, false, {}, []]) acc.push(value);
    acc.push("");
    assert.equal(acc.updates, 0);
    assert.equal(acc.get(), "");
  });

  it("lets override force a shorter or empty value", () => {
    const acc = P.createTextAccumulator();
    acc.push("a long answer");
    assert.equal(acc.override("short"), "short");
    assert.equal(acc.get(), "short");
    assert.equal(acc.source, "override");
    assert.equal(acc.updates, 2);
    assert.equal(acc.override(""), "");
    assert.equal(acc.length, 0);
    assert.equal(acc.override(42), "");
    assert.equal(acc.updates, 3);
  });

  it("resets to the initial state", () => {
    const acc = P.createTextAccumulator();
    acc.push("text");
    acc.override("forced");
    acc.reset();
    assert.equal(acc.get(), "");
    assert.equal(acc.source, "none");
    assert.equal(acc.updates, 0);
  });
});

describe("splitFrames framing conventions", () => {
  it("returns an idle result for empty input", () => {
    assert.deepEqual(split(""), { frames: [], rest: "", convention: "auto", errors: [] });
  });

  it("coerces non-string input", () => {
    assert.equal(split(null).rest, "");
    assert.equal(split(undefined).rest, "");
    assert.equal(split(123).rest, "123");
    assert.deepEqual(split(123).frames, []);
  });

  it("parses a web-channel frame whose length excludes the LF", () => {
    const result = split(wcFrame(BODY));
    assert.deepEqual(result.frames, [BODY]);
    assert.equal(result.rest, "");
    assert.equal(result.convention, "web-channel");
    assert.deepEqual(result.errors, []);
  });

  it("parses a stream-generate frame whose length includes the LF", () => {
    const result = split(sgFrame(BODY), { convention: "stream-generate" });
    assert.deepEqual(result.frames, [BODY]);
    assert.equal(result.rest, "");
    assert.equal(result.convention, "stream-generate");
  });

  it("detects stream-generate framing without a hint", () => {
    const result = split(sgFrame(BODY));
    assert.deepEqual(result.frames, [BODY]);
    assert.equal(result.convention, "stream-generate");
  });

  it("treats a convention hint as a preference, not a hard requirement", () => {
    const wcUnderSgHint = split(wcFrame(BODY), { convention: "stream-generate" });
    assert.deepEqual(wcUnderSgHint.frames, [BODY]);
    assert.equal(wcUnderSgHint.convention, "web-channel");

    const sgUnderWcHint = split(sgFrame(BODY), { convention: "web-channel" });
    assert.deepEqual(sgUnderWcHint.frames, [BODY]);
    assert.equal(sgUnderWcHint.convention, "stream-generate");
  });

  it("normalizes unknown convention hints to auto", () => {
    for (const convention of ["bogus", 42, null, undefined, "", "AUTO"]) {
      assert.equal(P.splitFrames("", { convention }).convention, "auto", String(convention));
    }
  });

  it("does not confuse the two conventions for a body ending in a digit", () => {
    const numeric = "12345";
    assert.deepEqual(split(wcFrame(numeric)).frames, [numeric]);
    assert.deepEqual(split(sgFrame(numeric), { convention: "stream-generate" }).frames, [numeric]);
  });

  it("accepts base64 bodies in web-channel framing", () => {
    const payload = "QUJDREVGR0g=";
    assert.deepEqual(split(wcFrame(payload)).frames, [payload]);
  });

  it("understands CRLF separators in both conventions", () => {
    const wc = split(`${BODY.length}\r\n${BODY}`);
    assert.deepEqual(wc.frames, [BODY]);
    assert.equal(wc.convention, "web-channel");

    const sg = split(`${BODY.length + 2}\r\n${BODY}`);
    assert.deepEqual(sg.frames, [BODY]);
    assert.equal(sg.convention, "stream-generate");
  });

  it("parses multiple frames and keeps the unconsumed tail", () => {
    const second = json([2]);
    const tail = "12\n[1";
    const result = split(wcFrame(BODY) + wcFrame(second) + tail);
    assert.deepEqual(result.frames, [BODY, second]);
    assert.equal(result.rest, tail);
    assert.equal(result.convention, "web-channel");
  });

  it("switches conventions when a later frame uses the other convention", () => {
    const result = split(sgFrame(BODY) + wcFrame(BODY));
    assert.deepEqual(result.frames, [BODY, BODY]);
    assert.equal(result.convention, "web-channel");
  });

  it("skips leading whitespace before the first frame", () => {
    const result = split(" \t\r\n" + wcFrame(BODY));
    assert.deepEqual(result.frames, [BODY]);
  });
});

describe("splitFrames XSSI guard", () => {
  it("strips the guard with any line ending and switches to stream-generate", () => {
    for (const separator of ["\n", "\r\n", "\r", ""]) {
      const result = split(")]}'" + separator + sgFrame(BODY));
      assert.deepEqual(result.frames, [BODY], json(separator));
      assert.equal(result.convention, "stream-generate", json(separator));
    }
  });

  it("strips a BOM and whitespace before the guard", () => {
    const result = split("\uFEFF \n\t)]}'\n" + sgFrame(BODY));
    assert.deepEqual(result.frames, [BODY]);
    assert.equal(result.convention, "stream-generate");
  });

  it("buffers a split guard until it is complete", () => {
    const first = split(")]");
    assert.deepEqual(first.frames, []);
    assert.equal(first.rest, ")]");
    assert.equal(first.convention, "auto");

    const second = split(first.rest + "}'\n" + sgFrame(BODY));
    assert.deepEqual(second.frames, [BODY]);
    assert.equal(second.convention, "stream-generate");
  });

  it("strips the guard only once", () => {
    const result = split(")]}'\n" + sgFrame(BODY) + ")]}'\n" + sgFrame(BODY));
    assert.deepEqual(result.frames, [BODY, BODY]);
    assert.deepEqual(
      result.errors.map((error) => error.code),
      ["unexpected_data", "unexpected_data", "unexpected_data", "unexpected_data"]
    );
  });
});

describe("splitFrames chunk boundaries", () => {
  // Feed two chunks at `cut`, carrying the detected convention like the
  // stream parser does.
  function feed(input, cut) {
    const first = split(input.slice(0, cut));
    const second = split(first.rest + input.slice(cut), { convention: first.convention });
    return {
      frames: [...first.frames, ...second.frames],
      rest: second.rest,
      convention: second.convention
    };
  }

  it("waits when the chunk ends inside the length digits", () => {
    const frame = wcFrame(BODY);
    const first = split(frame.slice(0, 1));
    assert.deepEqual(first.frames, []);
    assert.equal(first.rest, frame.slice(0, 1));
    assert.equal(first.convention, "auto");
    assert.deepEqual(feed(frame, 1).frames, [BODY]);
  });

  it("waits between the length digits and the separator", () => {
    const frame = wcFrame(BODY);
    const cut = String(BODY.length).length;
    const first = split(frame.slice(0, cut));
    assert.deepEqual(first.frames, []);
    assert.equal(first.rest, String(BODY.length));
    assert.deepEqual(feed(frame, cut).frames, [BODY]);
  });

  it("waits between CR and LF", () => {
    const frame = `${BODY.length}\r\n${BODY}`;
    const cut = String(BODY.length).length + 1;
    const first = split(frame.slice(0, cut));
    assert.deepEqual(first.frames, []);
    assert.equal(first.rest, `${BODY.length}\r`);
    assert.deepEqual(feed(frame, cut).frames, [BODY]);
  });

  it("reassembles web-channel frames split at every boundary", () => {
    const bodies = [BODY, '[1,\r\n2]', json(["😀hé"])];
    for (const body of bodies) {
      for (const frame of [wcFrame(body), `${body.length}\r\n${body}`]) {
        for (let cut = 1; cut < frame.length; cut += 1) {
          const result = feed(frame, cut);
          assert.deepEqual(result.frames, [body], `cut ${cut} of ${json(frame)}`);
          assert.equal(result.rest, "", `cut ${cut} of ${json(frame)}`);
          assert.equal(result.convention, "web-channel", `cut ${cut} of ${json(frame)}`);
        }
      }
    }
  });

  it("reassembles stream-generate frames split at every boundary", () => {
    const frame = ")]}'\n" + sgFrame(BODY);
    for (let cut = 1; cut < frame.length; cut += 1) {
      const result = feed(frame, cut);
      assert.deepEqual(result.frames, [BODY], `cut ${cut}`);
      assert.equal(result.rest, "", `cut ${cut}`);
      assert.equal(result.convention, "stream-generate", `cut ${cut}`);
    }
  });

  it("keeps a surrogate pair intact when the chunk splits it", () => {
    const body = json(["😀"]);
    const high = body.indexOf("\uD83D");
    assert.ok(high > 0);
    const result = feed(wcFrame(body), high + 1);
    assert.deepEqual(result.frames, [body]);
  });
});

describe("splitFrames malformed input", () => {
  it("reports garbage before a frame and recovers", () => {
    const result = split("garbage" + wcFrame(BODY));
    assert.deepEqual(result.frames, [BODY]);
    assert.deepEqual(result.errors.map((error) => error.code), Array(7).fill("unexpected_data"));
    assert.deepEqual(result.errors.map((error) => error.offset), [0, 1, 2, 3, 4, 5, 6]);
  });

  it("reports a missing separator", () => {
    const result = split("5x");
    assert.deepEqual(result.frames, []);
    assert.deepEqual(result.errors.map((error) => error.code), ["missing_separator", "unexpected_data"]);
  });

  it("reports an invalid frame body", () => {
    const result = split("5\nhello");
    assert.deepEqual(result.frames, []);
    assert.deepEqual(result.errors.map((error) => error.code), ["invalid_frame"]);
    assert.equal(result.rest, "");
  });

  it("reports empty frames in both conventions", () => {
    const wc = split("0\n");
    assert.deepEqual(wc.frames, []);
    assert.deepEqual(wc.errors.map((error) => error.code), ["empty_frame"]);
    assert.equal(wc.errors[0].convention, "web-channel");

    const sg = split("1\n", { convention: "stream-generate" });
    assert.deepEqual(sg.frames, []);
    assert.deepEqual(sg.errors.map((error) => error.code), ["empty_frame"]);
    assert.equal(sg.errors[0].convention, "stream-generate");
  });

  it("drops the buffer when a declared length exceeds the cap", () => {
    const result = split("8388609\n[]" + wcFrame(BODY));
    assert.deepEqual(result.frames, []);
    assert.equal(result.rest, "");
    assert.deepEqual(result.errors.map((error) => error.code), ["oversize_frame"]);
  });

  it("rejects more than ten length digits even when the value is small", () => {
    const result = split("00000000001\n[]");
    assert.deepEqual(result.frames, []);
    assert.deepEqual(result.errors.map((error) => error.code), ["oversize_frame"]);
  });

  it("honours a custom maxFrameChars", () => {
    const accepted = split(wcFrame(BODY), { maxFrameChars: BODY.length });
    assert.deepEqual(accepted.frames, [BODY]);

    const rejected = split(wcFrame(BODY), { maxFrameChars: BODY.length - 1 });
    assert.deepEqual(rejected.frames, []);
    assert.equal(rejected.errors[0].code, "oversize_frame");
  });

  it("falls back to the default cap for invalid option values", () => {
    for (const maxFrameChars of [0, -1, NaN, Infinity, "10", null]) {
      const result = split("8388609\n", { maxFrameChars });
      assert.equal(result.errors[0].code, "oversize_frame", String(maxFrameChars));
    }
  });

  it("waits for the rest of an incomplete frame", () => {
    const input = "5\n[1";
    const result = split(input);
    assert.deepEqual(result.frames, []);
    assert.equal(result.rest, input);
  });

  it("swallows exceptions thrown by onError", () => {
    const result = P.splitFrames("garbage" + wcFrame(BODY), {
      onError: () => {
        throw new Error("boom");
      }
    });
    assert.deepEqual(plain(result.frames), [BODY]);
  });

  it("ignores a non-function onError", () => {
    assert.doesNotThrow(() => P.splitFrames("garbage", { onError: "nope" }));
  });

  it("drops trailing whitespace after a complete frame", () => {
    const result = split(wcFrame(BODY) + "\n \t\r\n");
    assert.deepEqual(result.frames, [BODY]);
    assert.equal(result.rest, "");
  });
});

describe("parseStreamGenerateFrame", () => {
  it("fails open on invalid JSON", () => {
    const result = plain(P.parseStreamGenerateFrame("not json"));
    assert.equal(result.ok, false);
    assert.equal(result.convention, "stream-generate");
    assert.equal(result.format, "json");
    assert.equal(result.error.code, "invalid_json");
    assert.equal(result.text, "");
    assert.equal(result.thoughts, "");
    assert.equal(result.complete, false);
    assert.equal(result.terminal, false);
    assert.deepEqual(result.meta, {});
    assert.equal(result.raw, "not json");
  });

  it("extracts ids, rcid and the first text chunk", () => {
    const inner = element({
      1: ["conv-1", "resp-2"],
      4: [["rc-9", ["Hello"]]]
    });
    const result = plain(P.parseStreamGenerateFrame(wrbFrame(inner)));
    assert.equal(result.ok, true);
    assert.equal(result.text, "Hello");
    assert.equal(result.rcid, "rc-9");
    assert.equal(result.conversationId, "conv-1");
    assert.equal(result.responseId, "resp-2");
    assert.deepEqual(result.meta, {
      rowCount: 1,
      wrbCount: 1,
      innerJsonErrors: 0,
      overrides: 0,
      textSource: "longest",
      thoughtsSource: "none"
    });
  });

  it("accepts a numeric rcid and ignores empty ids", () => {
    const numeric = plain(P.parseStreamGenerateFrame(wrbFrame(element({ 4: [[7, ["x"]]] }))));
    assert.equal(numeric.rcid, 7);

    const empty = plain(P.parseStreamGenerateFrame(wrbFrame(element({ 1: ["", ""] }))));
    assert.equal(empty.conversationId, null);
    assert.equal(empty.responseId, null);
  });

  it("keeps the longest cumulative text across rows", () => {
    const rows = [wrbRow(textInner("Hel")), wrbRow(textInner("Hello world")), wrbRow(textInner("Hi"))];
    const result = plain(P.parseStreamGenerateFrame(json(rows)));
    assert.equal(result.text, "Hello world");
    assert.equal(result.meta.textSource, "longest");
  });

  it("lets a [22][0] override win over a longer chunk", () => {
    const rows = [wrbRow(textInner("A very long chunk")), wrbRow(element({ 22: ["final"] }))];
    const result = plain(P.parseStreamGenerateFrame(json(rows)));
    assert.equal(result.text, "final");
    assert.equal(result.meta.overrides, 1);
    assert.equal(result.meta.textSource, "override");
  });

  it("accumulates thoughts separately", () => {
    const rows = [wrbRow(element({ 37: [["think "]] })), wrbRow(element({ 37: [["thinking more"]] }))];
    const result = plain(P.parseStreamGenerateFrame(json(rows)));
    assert.equal(result.thoughts, "thinking more");
    assert.equal(result.text, "");
    assert.equal(result.meta.thoughtsSource, "longest");
  });

  it("joins text runs and ignores non-string runs", () => {
    const joined = plain(P.parseStreamGenerateFrame(wrbFrame(textInner(["a", 1, "b"]))));
    assert.equal(joined.text, "ab");

    const empty = plain(P.parseStreamGenerateFrame(wrbFrame(textInner([1, 2]))));
    assert.equal(empty.text, "");
    assert.equal(empty.meta.textSource, "none");
  });

  it("marks the frame complete at [8][0] === 2", () => {
    const complete = plain(P.parseStreamGenerateFrame(wrbFrame(element({ 8: [2] }))));
    assert.equal(complete.complete, true);
    assert.equal(complete.terminal, true);

    const partial = plain(P.parseStreamGenerateFrame(wrbFrame(element({ 8: [1] }))));
    assert.equal(partial.complete, false);
    assert.equal(partial.terminal, false);
  });

  it("reports Gemini application errors and keeps parsed text", () => {
    for (const code of [1013, 1037, 1050, 1052, 1060]) {
      const row = errorRow(code, textInner("partial"));
      const result = plain(P.parseStreamGenerateFrame(json([row])));
      assert.equal(result.ok, false, String(code));
      assert.equal(result.errorCode, code);
      assert.equal(result.error.code, "gemini_error");
      assert.equal(result.error.geminiCode, code);
      assert.equal(result.terminal, true);
      assert.equal(result.text, "partial");
    }
  });

  it("ignores error codes outside the known list", () => {
    const result = plain(P.parseStreamGenerateFrame(json([errorRow(9999)])));
    assert.equal(result.ok, true);
    assert.equal(result.errorCode, null);
    assert.equal(result.error, null);
    assert.equal(result.terminal, false);
  });

  it("captures [25] context only when present", () => {
    const inner = element({ 25: { marker: true } });
    const result = plain(P.parseStreamGenerateFrame(wrbFrame(inner)));
    assert.deepEqual(result.context, { marker: true });

    const absent = plain(P.parseStreamGenerateFrame(wrbFrame(element({}))));
    assert.equal(absent.context, null);
  });

  it("counts unparseable inner payloads", () => {
    const badJson = plain(P.parseStreamGenerateFrame(wrbFrame("not json")));
    assert.equal(badJson.ok, true);
    assert.equal(badJson.meta.innerJsonErrors, 1);

    const badShape = plain(P.parseStreamGenerateFrame(wrbFrame("{}")));
    assert.equal(badShape.meta.innerJsonErrors, 1);
  });

  it("accepts an inner payload that is already an array", () => {
    const row = ["wrb.fr", null, element({ 4: [[null, ["direct"]]] })];
    const result = plain(P.parseStreamGenerateFrame(json([row])));
    assert.equal(result.text, "direct");
  });

  it("handles a bare object payload as a single row", () => {
    const result = plain(P.parseStreamGenerateFrame(json({ ok: true })));
    assert.equal(result.ok, true);
    assert.equal(result.meta.rowCount, 1);
    assert.equal(result.meta.wrbCount, 0);
  });

  it("counts every top-level row, wrb or not", () => {
    const result = plain(P.parseStreamGenerateFrame(json([["other"], null, 5])));
    assert.equal(result.meta.rowCount, 3);
    assert.equal(result.meta.wrbCount, 0);
  });
});

describe("parseWebChannelFrame", () => {
  it("reads a candidate at the preferred JSPB path", () => {
    const value = element({ 1: ["Hello from Gemini"], 8: [2], 37: [[["thought"]]] });
    const root = element({ 1: element({ 6: [element({ 3: element({ 3: value }) })] }) });
    const result = plain(P.parseWebChannelFrame(json(root)));
    assert.equal(result.ok, true);
    assert.equal(result.convention, "web-channel");
    assert.equal(result.text, "Hello from Gemini");
    assert.equal(result.thoughts, "thought");
    assert.equal(result.complete, true);
    assert.equal(result.terminal, true);
    assert.equal(result.meta.candidatePath, "1.6.0.3.3");
    assert.equal(result.meta.understood, true);
  });

  it("finds a candidate anywhere through the bounded search", () => {
    const value = element({ 1: ["Deep"], 9: [2] });
    const root = element({ 2: element({ 5: [0, 0, value] }) });
    const result = plain(P.parseWebChannelFrame(json(root)));
    assert.equal(result.text, "Deep");
    assert.equal(result.complete, true);
    assert.equal(result.meta.candidatePath, "2.5.2");
  });

  it("marks response_committed as a terminal advisory", () => {
    const root = [];
    root[25] = "response_committed";
    const result = plain(P.parseWebChannelFrame(json(root)));
    assert.equal(result.terminalMarker, "response_committed");
    assert.equal(result.terminal, true);
    assert.equal(result.complete, false);
    assert.equal(result.meta.terminalMarkerPath, "25");
    assert.equal(result.meta.understood, true);
  });

  it("finds a completion flag outside the candidate", () => {
    const root = element({ 3: element({ 8: [2] }) });
    const result = plain(P.parseWebChannelFrame(json(root)));
    assert.equal(result.complete, true);
    assert.equal(result.meta.completionPath, "3");
  });

  it("accepts a long candidate node without a completion flag", () => {
    const value = element({ 1: ["long node"] });
    value.length = 10;
    const root = element({ 2: value });
    const result = plain(P.parseWebChannelFrame(json(root)));
    assert.equal(result.text, "long node");
    assert.equal(result.complete, false);
    assert.equal(result.terminal, false);
    assert.equal(result.meta.candidatePath, "2");
  });

  it("returns base64 payloads opaque instead of throwing", () => {
    const payload = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";
    const result = plain(P.parseWebChannelFrame(payload));
    assert.equal(result.ok, true);
    assert.equal(result.opaque, true);
    assert.equal(result.format, "opaque");
    assert.deepEqual(result.rawFrames, [payload]);
    assert.deepEqual(result.meta, { format: "opaque", reason: "base64_protobuf" });
    assert.equal(result.terminal, false);
  });

  it("returns invalid JSON opaque", () => {
    const result = plain(P.parseWebChannelFrame("not json at all"));
    assert.equal(result.ok, true);
    assert.equal(result.opaque, true);
    assert.equal(result.format, "opaque");
    assert.equal(result.meta.reason, "invalid_json");
  });

  it("returns a JSON string root opaque", () => {
    const result = plain(P.parseWebChannelFrame(json("payload")));
    assert.equal(result.opaque, true);
    assert.deepEqual(result.rawFrames, ["payload"]);
    assert.equal(result.meta.reason, "string_payload");
  });

  it("collects embedded base64 runs as json+protobuf", () => {
    const blob = "A".repeat(32);
    const result = plain(P.parseWebChannelFrame(json({ blob, short: "abc" })));
    assert.equal(result.format, "json+protobuf");
    assert.equal(result.meta.embeddedBase64Count, 1);
    assert.deepEqual(result.rawFrames, [blob]);
  });

  it("returns unknown shapes as understood:false without failing", () => {
    const result = plain(P.parseWebChannelFrame("{}"));
    assert.equal(result.ok, true);
    assert.equal(result.opaque, false);
    assert.equal(result.text, "");
    assert.equal(result.complete, false);
    assert.equal(result.terminal, false);
    assert.equal(result.meta.understood, false);
    assert.equal(result.meta.format, "json");
    assert.equal(result.raw, "{}");
  });
});

describe("parseFrame dispatch", () => {
  const wrb = wrbFrame(textInner("Hi"));

  function candidateRoot() {
    const value = element({ 1: ["Candidate"], 8: [2] });
    const entry = element({ 3: element({ 3: value }) });
    const root = element({ 1: element({ 6: [entry] }) });
    return json(root);
  }

  it("uses the stream-generate reader for wrb.fr payloads", () => {
    const result = plain(P.parseFrame(wrb));
    assert.equal(result.convention, "stream-generate");
    assert.equal(result.text, "Hi");
  });

  it("uses the web-channel reader otherwise", () => {
    const result = plain(P.parseFrame(json([1, 2, 3])));
    assert.equal(result.convention, "web-channel");
  });

  it("honours an explicit hint and falls back when it cannot understand the frame", () => {
    // The web reader does not understand [1,2,3], so the hinted stream result survives.
    assert.equal(plain(P.parseFrame(json([1, 2, 3]), { convention: "stream-generate" })).convention, "stream-generate");
    assert.equal(plain(P.parseFrame(wrb, { convention: "web-channel" })).convention, "stream-generate");
    assert.equal(plain(P.parseFrame(candidateRoot(), { convention: "stream-generate" })).text, "Candidate");
    assert.equal(plain(P.parseFrame(candidateRoot(), { convention: "web-channel" })).text, "Candidate");
  });

  it("falls back to the opaque web result for wrb.fr-looking garbage", () => {
    const result = plain(P.parseFrame("not wrb.fr json"));
    assert.equal(result.convention, "web-channel");
    assert.equal(result.opaque, true);
    assert.equal(result.meta.reason, "invalid_json");
  });
});

describe("createStreamParser", () => {
  it("starts with a clean state", () => {
    const { parser } = makeStream();
    assert.deepEqual(plain(parser.state()), INITIAL_STATE);
  });

  it("parses a frame pushed as a string", () => {
    const { parser, events } = makeStream();
    const state = plain(parser.push(wcFrame(wrbFrame(textInner("Hello")))));
    assert.equal(state.frames, 1);
    assert.equal(state.convention, "web-channel");
    assert.equal(state.text, "Hello");
    assert.equal(state.textLength, 5);
    assert.equal(state.ended, false);
    assert.equal(events.frames[0].text, "Hello");
    assert.deepEqual(events.texts, ["Hello"]);
  });

  it("detects stream-generate framing from an XSSI-guarded stream", () => {
    const { parser } = makeStream();
    parser.push(")]}'\n" + sgFrame(wrbFrame(textInner("Hi"))));
    assert.equal(parser.state().convention, "stream-generate");
    assert.equal(parser.state().text, "Hi");
  });

  it("buffers partial chunks and parses when the frame completes", () => {
    const { parser, events } = makeStream();
    const frame = wcFrame(wrbFrame(textInner("Hello")));
    for (let i = 0; i < frame.length - 1; i += 1) parser.push(frame[i]);
    assert.equal(parser.state().frames, 0);
    assert.equal(parser.state().buffered, frame.length - 1);
    parser.push(frame[frame.length - 1]);
    assert.equal(parser.state().frames, 1);
    assert.equal(parser.state().buffered, 0);
    assert.deepEqual(events.texts, ["Hello"]);
  });

  it("decodes UTF-8 byte chunks split inside multibyte characters", () => {
    const body = wrbFrame(textInner("héllo 😀"));
    const bytes = new TextEncoder().encode(sgFrame(body));
    const { parser, events } = makeStream();
    for (const byte of bytes) parser.push(new Uint8Array([byte]));
    parser.end();
    assert.equal(parser.state().text, "héllo 😀");
    assert.deepEqual(events.texts, ["héllo 😀"]);
    assert.deepEqual(events.errors, []);
  });

  it("accepts ArrayBuffer and Buffer input", () => {
    const bytes = new TextEncoder().encode(wcFrame(wrbFrame(textInner("Bytes"))));

    const fromArrayBuffer = makeStream();
    fromArrayBuffer.parser.push(bytes.buffer.slice(0));
    assert.equal(fromArrayBuffer.parser.state().text, "Bytes");

    const fromBuffer = makeStream();
    fromBuffer.parser.push(Buffer.from(bytes));
    assert.equal(fromBuffer.parser.state().text, "Bytes");
  });

  it("keeps the longest cumulative text and emits only on change", () => {
    const { parser, events } = makeStream();
    for (const text of ["Hello", "Hello world", "Hi"]) {
      parser.push(wcFrame(wrbFrame(textInner(text))));
    }
    assert.deepEqual(events.texts, ["Hello", "Hello world"]);
    assert.equal(parser.state().text, "Hello world");
  });

  it("lets an override frame replace accumulated text", () => {
    const { parser, events } = makeStream();
    parser.push(wcFrame(wrbFrame(textInner("A long answer"))));
    parser.push(wcFrame(wrbFrame(element({ 22: ["Short"] }))));
    assert.equal(parser.state().text, "Short");
    assert.deepEqual(events.texts, ["A long answer", "Short"]);
  });

  it("accumulates thoughts", () => {
    const { parser } = makeStream();
    parser.push(wcFrame(wrbFrame(element({ 37: [["think"]] }))));
    parser.push(wcFrame(wrbFrame(element({ 37: [["thinking more"]] }))));
    assert.equal(parser.state().thoughts, "thinking more");
  });

  it("fires onComplete once", () => {
    const { parser, events } = makeStream();
    parser.push(wcFrame(wrbFrame(element({ 8: [2] }))));
    parser.push(wcFrame(wrbFrame(element({ 8: [2] }))));
    assert.equal(events.completes.length, 1);
    assert.equal(parser.state().complete, true);
  });

  it("tracks response_committed advisories", () => {
    const root = [];
    root[25] = "response_committed";
    const { parser, events } = makeStream();
    parser.push(wcFrame(json(root)));
    assert.equal(parser.state().terminalMarker, "response_committed");
    assert.ok(events.events.some((event) => event.type === "terminal-marker" && event.marker === "response_committed"));
  });

  it("reports Gemini errors without dropping the frame", () => {
    const { parser, events } = makeStream();
    parser.push(wcFrame(json([errorRow(1013, textInner("partial"))])));
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].code, "gemini_error");
    assert.equal(events.errors[0].geminiCode, 1013);
    assert.equal(parser.state().errors, 1);
    assert.equal(parser.state().text, "partial");
    assert.equal(parser.state().frames, 1);
    assert.ok(events.events.some((event) => event.type === "error" && event.code === "gemini_error"));
  });

  it("reports framing errors", () => {
    const { parser, events } = makeStream();
    parser.push("garbage");
    assert.ok(events.errors.length > 0);
    assert.equal(events.errors[0].code, "unexpected_data");
    assert.equal(parser.state().errors, events.errors.length);
  });

  it("survives callbacks that throw", () => {
    const { parser } = makeStream({
      onFrame: () => {
        throw new Error("frame");
      },
      onText: () => {
        throw new Error("text");
      },
      onComplete: () => {
        throw new Error("complete");
      },
      onError: () => {
        throw new Error("error");
      },
      onEvent: () => {
        throw new Error("event");
      }
    });
    parser.push(wcFrame(wrbFrame(element({ 4: [[null, ["ok"]]], 8: [2] }))));
    parser.push("garbage");
    assert.equal(parser.state().frames, 1);
    assert.equal(parser.state().text, "ok");
    assert.equal(parser.state().complete, true);
    assert.ok(parser.state().errors > 0);
  });

  it("emits lifecycle events in order", () => {
    const { parser, events } = makeStream();
    parser.push(wcFrame(wrbFrame(element({ 4: [[null, ["Hi"]]], 8: [2] }))));
    parser.end();
    assert.deepEqual(
      events.events.map((event) => event.type),
      ["text", "complete", "frame", "end"]
    );
    const end = events.events[events.events.length - 1];
    assert.equal(end.frames, 1);
    assert.equal(end.complete, true);
    assert.equal(end.errors, 0);
  });

  it("flushes the decoder and reports trailing data at end", () => {
    const { parser, events } = makeStream();
    parser.push("10\n[1,");
    const state = plain(parser.end());
    assert.equal(state.ended, true);
    assert.equal(state.buffered, 0);
    assert.deepEqual(events.errors.map((error) => error.code), ["trailing_data"]);
  });

  it("does not report whitespace-only trailing data", () => {
    const { parser, events } = makeStream();
    parser.push("  \n\t ");
    parser.end();
    assert.deepEqual(events.errors, []);
  });

  it("ignores pushes after end and ends only once", () => {
    const { parser, events } = makeStream();
    parser.end();
    const after = plain(parser.push(wcFrame(wrbFrame(textInner("late")))));
    assert.equal(after.frames, 0);
    assert.equal(after.text, "");
    parser.end();
    assert.equal(events.events.filter((event) => event.type === "end").length, 1);
  });

  it("resets to a clean state and can parse again", () => {
    const { parser, events } = makeStream();
    parser.push(wcFrame(wrbFrame(element({ 4: [[null, ["one"]]], 8: [2] }))));
    assert.deepEqual(plain(parser.reset()), INITIAL_STATE);
    assert.ok(events.events.some((event) => event.type === "reset"));
    parser.push(wcFrame(wrbFrame(textInner("two"))));
    assert.equal(parser.state().text, "two");
  });

  it("drops the buffer when it exceeds the cap", () => {
    const { parser, events } = makeStream();
    parser.push("1".repeat(P.LIMITS.MAX_BUFFER_CHARS + 1));
    assert.equal(parser.state().buffered, 0);
    assert.deepEqual(events.errors.map((error) => error.code), ["buffer_overflow"]);
    assert.equal(parser.state().errors, 1);
  });
});
