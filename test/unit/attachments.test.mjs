// Unit tests for extension/content/attachments.js.
//
// The module is a classic content script that attaches
// `globalThis.GeminiAdviceAttachments`, so every test loads the source into a
// fresh `vm` context. The DOM is a hand-rolled fake: only the node fields the
// module reads (querySelectorAll/querySelector, attributes, contains,
// isConnected, shadowRoot, files) exist. No browser, no timers, no processes.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const ATTACHMENTS_SOURCE = fs.readFileSync(path.join(ROOT, "extension/content/attachments.js"), "utf8");

function loadAttachments(sandbox = {}) {
  const context = vm.createContext({ ...sandbox });
  vm.runInContext(ATTACHMENTS_SOURCE, context, { filename: "attachments.js" });
  return context.GeminiAdviceAttachments;
}

// ---------------------------------------------------------------------------
// Minimal fake DOM
//
// The module only speaks querySelectorAll/querySelector with the selectors it
// declares, so the fake implements that subset: type, class, attribute
// (=, *=, ^=, $=, ~=, |= with an optional `i` flag), descendant combinators and
// comma lists.
// ---------------------------------------------------------------------------

function splitClauses(selector) {
  return selector
    .split(",")
    .map((clause) => clause.trim())
    .filter(Boolean);
}

function splitDescendantParts(clause) {
  const parts = [];
  let current = "";
  let depth = 0;
  let quote = null;
  for (const char of clause) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    if (depth === 0 && /\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function matchesAttribute(element, token) {
  const match = /^([\w:-]+)\s*(?:([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]*))\s*([iIsS])?)?$/.exec(token);
  if (!match) return false;
  const name = match[1];
  const operator = match[2];
  const expected = match[3] ?? match[4] ?? match[5] ?? "";
  const insensitive = (match[6] || "").toLowerCase() === "i";
  const actual = element.getAttribute(name);
  if (actual == null) return false;
  if (!operator) return true;
  const left = insensitive ? String(actual).toLowerCase() : String(actual);
  const right = insensitive ? expected.toLowerCase() : expected;
  if (operator === "=") return left === right;
  if (operator === "*=") return left.includes(right);
  if (operator === "^=") return left.startsWith(right);
  if (operator === "$=") return left.endsWith(right);
  if (operator === "~=") return left.split(/\s+/).includes(right);
  if (operator === "|=") return left === right || left.startsWith(`${right}-`);
  return false;
}

function matchesCompound(element, compound) {
  if (!element || element.nodeType !== 1) return false;
  let rest = compound;
  const tagMatch = /^(\*|[A-Za-z][\w-]*)/.exec(rest);
  if (tagMatch) {
    const tag = tagMatch[1].toLowerCase();
    rest = rest.slice(tagMatch[0].length);
    if (tag !== "*" && String(element.localName).toLowerCase() !== tag) return false;
  }
  const classPattern = /\.([\w-]+)/g;
  let match;
  while ((match = classPattern.exec(rest))) {
    const classes = String(element.getAttribute("class") || "").split(/\s+/);
    if (!classes.includes(match[1])) return false;
  }
  const attrPattern = /\[([^\]]+)\]/g;
  while ((match = attrPattern.exec(rest))) {
    if (!matchesAttribute(element, match[1])) return false;
  }
  return true;
}

function matchesSelector(element, clause) {
  const parts = splitDescendantParts(clause);
  if (!parts.length || !matchesCompound(element, parts[parts.length - 1])) return false;
  let index = parts.length - 2;
  let ancestor = element.parentNode;
  while (index >= 0 && ancestor) {
    if (matchesCompound(ancestor, parts[index])) index -= 1;
    ancestor = ancestor.parentNode;
  }
  return index < 0;
}

function descendants(root, out = []) {
  const children = root && root.children ? root.children : [];
  for (const child of children) {
    out.push(child);
    descendants(child, out);
  }
  return out;
}

function queryAll(root, selector) {
  const results = [];
  if (!root || typeof selector !== "string" || !selector) return results;
  const clauses = splitClauses(selector);
  if (!clauses.length) return results;
  for (const element of descendants(root)) {
    if (element.nodeType !== 1) continue;
    if (clauses.some((clause) => matchesSelector(element, clause))) results.push(element);
  }
  return results;
}

function append(parent, child) {
  child.parentNode = parent;
  parent.children.push(child);
  return child;
}

function makeElement(spec = {}) {
  const element = {
    nodeType: 1,
    localName: spec.tag || "div",
    parentNode: null,
    children: [],
    attributes: {},
    isConnected: spec.isConnected !== false,
    hidden: spec.hidden === true,
    textContent: spec.textContent || "",
    events: [],
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    contains(other) {
      for (let node = other; node; node = node.parentNode) {
        if (node === this) return true;
      }
      return false;
    },
    querySelectorAll(selector) {
      return queryAll(this, selector);
    },
    querySelector(selector) {
      return queryAll(this, selector)[0] || null;
    },
    dispatchEvent(event) {
      this.events.push(event);
      return true;
    },
  };
  Object.assign(element.attributes, spec.attrs || {});
  if (spec.className) element.attributes.class = spec.className;
  if (spec.rects !== undefined) element.getClientRects = () => spec.rects;
  for (const child of spec.children || []) append(element, child);
  return element;
}

function makeShadowRoot(host, children = []) {
  const root = {
    nodeType: 11,
    host,
    children: [],
    querySelectorAll(selector) {
      return queryAll(this, selector);
    },
    querySelector(selector) {
      return queryAll(this, selector)[0] || null;
    },
  };
  for (const child of children) append(root, child);
  host.shadowRoot = root;
  return root;
}

function makeDocument(spec = {}) {
  const html = makeElement({ tag: "html", children: spec.children || [] });
  const doc = {
    nodeType: 9,
    documentElement: html,
    defaultView: spec.defaultView || {},
    children: [],
    querySelectorAll(selector) {
      return queryAll(this, selector);
    },
    querySelector(selector) {
      return queryAll(this, selector)[0] || null;
    },
  };
  append(doc, html);
  return doc;
}

function makeFileInput(spec = {}) {
  const input = makeElement({
    tag: "input",
    className: spec.className,
    isConnected: spec.isConnected,
    attrs: { type: spec.type ?? "file" },
  });
  input.type = spec.type ?? "file";
  input.disabled = spec.disabled === true;
  const mode = spec.files ?? "accept";
  let stored = [];
  Object.defineProperty(input, "files", {
    configurable: true,
    get() {
      return stored;
    },
    set(value) {
      if (mode === "throw") throw new Error("cross-realm FileList rejected");
      if (mode === "ignore") return;
      stored = value;
    },
  });
  return input;
}

// ---------------------------------------------------------------------------
// Browser constructors the module resolves from the sandbox or defaultView
// ---------------------------------------------------------------------------

class FakeFile {
  constructor(parts, name, options = {}) {
    this.parts = parts;
    this.name = name;
    this.type = options.type || "";
    this.size = parts.reduce((total, part) => total + (part.byteLength ?? part.length ?? 0), 0);
  }
}

class FakeDataTransfer {
  constructor() {
    const files = [];
    files.item = (index) => files[index] ?? null;
    this.items = {
      add(file) {
        files.push(file);
      },
    };
    this.files = files;
  }
}

class DroppingDataTransfer {
  constructor() {
    this.items = { add() {} };
    this.files = [];
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.composed = init.composed === true;
  }
}

class FakeMutationObserver {
  static instances = [];

  constructor(callback) {
    this.callback = callback;
    this.observed = [];
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }

  observe(target, options) {
    if (this.failObserve) throw new Error("cannot observe");
    this.observed.push({ target, options });
  }

  disconnect() {
    this.disconnected = true;
  }

  takeRecords() {
    return [];
  }

  emit(mutations = []) {
    this.callback(mutations, this);
  }
}

function resetObservers() {
  FakeMutationObserver.instances = [];
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

test("attachments exports a frozen API surface with fixed limits and error codes", () => {
  const A = loadAttachments();

  assert.equal(A.VERSION, 1);
  assert.ok(Object.isFrozen(A));
  assert.ok(Object.isFrozen(A.LIMITS));
  assert.ok(Object.isFrozen(A.ERRORS));
  assert.ok(Object.isFrozen(A.SELECTORS));

  assert.equal(A.LIMITS.MAX_FILES, 10);
  assert.equal(A.LIMITS.MAX_FILE_BYTES, 100 * 1024 * 1024);
  assert.equal(A.LIMITS.MAX_TOTAL_BYTES, 200 * 1024 * 1024);
  assert.equal(A.LIMITS.MAX_FILENAME_CHARS, 200);
  assert.equal(A.LIMITS.MAX_CHIPS, 100);
  assert.equal(A.LIMITS.MAX_SHADOW_DEPTH, 12);

  assert.equal(A.ERRORS.UNSUPPORTED, "attachment_unsupported");
  assert.equal(A.ERRORS.MAIN_WORLD, "main_world_required");
  assert.equal(A.ERRORS.INVALID_ATTACHMENT, "invalid_attachment");
  assert.equal(A.ERRORS.INVALID_FILENAME, "invalid_filename");
  assert.equal(A.ERRORS.INVALID_MIME, "invalid_mime");
  assert.equal(A.ERRORS.UNSUPPORTED_TYPE, "unsupported_type");
  assert.equal(A.ERRORS.INVALID_BASE64, "invalid_base64");
  assert.equal(A.ERRORS.TOO_MANY_FILES, "too_many_files");
  assert.equal(A.ERRORS.FILE_TOO_LARGE, "file_too_large");
  assert.equal(A.ERRORS.TOTAL_TOO_LARGE, "total_too_large");
  assert.equal(A.ERRORS.REJECTED, "attachment_rejected");

  assert.ok(A.SELECTORS.fileInputs.includes("input[type=file]"));
  assert.ok(A.SELECTORS.attachmentChips.includes("uploaded-file-chip"));
});

// ---------------------------------------------------------------------------
// Strict base64
// ---------------------------------------------------------------------------

test("base64ToBytes decodes strict standard base64, padded and unpadded", () => {
  const A = loadAttachments();

  assert.deepEqual([...A.base64ToBytes("")], []);
  assert.deepEqual([...A.base64ToBytes("aGVsbG8=")], [...Buffer.from("hello")]);
  assert.deepEqual([...A.base64ToBytes("aGVsbG8")], [...Buffer.from("hello")]);
  assert.deepEqual([...A.base64ToBytes("AA==")], [0]);
  assert.deepEqual([...A.base64ToBytes("AAA=")], [0, 0]);
  assert.deepEqual([...A.base64ToBytes("AQID")], [1, 2, 3]);

  const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  assert.deepEqual([...A.base64ToBytes(Buffer.from(allBytes).toString("base64"))], [...allBytes]);

  for (let length = 0; length <= 20; length++) {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + length) & 0xff);
    assert.deepEqual([...A.base64ToBytes(Buffer.from(bytes).toString("base64"))], [...bytes], `length ${length}`);
  }
});

test("base64ToBytes rejects non-canonical or non-standard input", () => {
  const A = loadAttachments();

  const rejected = [
    "aGVs bG8=", // whitespace
    "aGVsbG8=\n", // trailing newline
    " aGVsbG8=", // leading space
    "_-_-", // base64url alphabet
    "ab=c", // '=' in the middle
    "A", // one sextet cannot form a byte
    "abc==", // padding on a non-multiple of four
    "====", // padding only
    "AB==", // non-canonical trailing bits
    "AAB=", // non-canonical trailing bits
    "aGVsbG8==", // wrong padding count
  ];
  for (const value of rejected) {
    assert.equal(A.base64ToBytes(value), null, JSON.stringify(value));
  }

  for (const value of [null, undefined, 42, {}, [], new Uint8Array(1)]) {
    assert.equal(A.base64ToBytes(value), null, String(value));
  }
});

test("bytesToBase64 encodes every accepted byte input", () => {
  const A = loadAttachments();

  assert.equal(A.bytesToBase64(new Uint8Array(0)), "");

  const bytes = Uint8Array.from({ length: 40 }, (_, index) => (index * 53) & 0xff);
  const expected = Buffer.from(bytes).toString("base64");
  assert.equal(A.bytesToBase64(bytes), expected);
  assert.equal(A.bytesToBase64([...bytes]), expected, "plain byte array");
  assert.equal(A.bytesToBase64(bytes.buffer), expected, "ArrayBuffer");
  assert.equal(A.bytesToBase64(new DataView(bytes.buffer)), expected, "DataView");
  assert.equal(A.bytesToBase64(bytes.subarray(0, 3)), Buffer.from(bytes.slice(0, 3)).toString("base64"));
});

test("bytesToBase64 rejects values that are not bytes", () => {
  const A = loadAttachments();

  for (const value of [null, undefined, "aGVsbG8=", {}, [256], [-1], [1.5], ["x"], [null]]) {
    assert.equal(A.bytesToBase64(value), null, String(value));
  }
});

test("bytesToBase64 chunking matches the oracle across the chunk boundary", () => {
  const A = loadAttachments();

  // Two full 3 * 4096 chunks plus a five-byte tail: the tail is the only
  // partial group, so a chunking bug would corrupt the boundary.
  const size = 3 * 4096 * 2 + 5;
  const bytes = Uint8Array.from({ length: size }, (_, index) => (index * 31 + 7) & 0xff);
  assert.equal(A.bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
});

// ---------------------------------------------------------------------------
// Filenames and MIME types
// ---------------------------------------------------------------------------

test("sanitizeFilename reduces paths to a safe basename", () => {
  const A = loadAttachments();

  assert.equal(A.sanitizeFilename("/etc/passwd"), "passwd");
  assert.equal(A.sanitizeFilename("C:\\Users\\me\\report.pdf"), "report.pdf");
  assert.equal(A.sanitizeFilename("dir/sub\\file.txt"), "file.txt");
  assert.equal(A.sanitizeFilename("résumé.pdf"), "résumé.pdf");
  assert.equal(A.sanitizeFilename("  a   b  "), "a b");
  assert.equal(A.sanitizeFilename("name.txt. . "), "name.txt");

  for (const empty of ["", "   ", ".", "..", null, undefined]) {
    assert.equal(A.sanitizeFilename(empty), "attachment");
  }
  assert.equal(A.sanitizeFilename(42), "42");
});

test("sanitizeFilename strips controls, bidi and reserved characters", () => {
  const A = loadAttachments();

  assert.equal(A.sanitizeFilename("a\u0000b\u001fc\u007fd"), "abcd");
  assert.equal(A.sanitizeFilename("a\u202eb\u200fc\u2066d"), "abcd");
  assert.equal(A.sanitizeFilename('a<b>c:d"e|f?g*h'), "a_b_c_d_e_f_g_h");
});

test("sanitizeFilename caps length and keeps a short extension", () => {
  const A = loadAttachments();
  const max = A.LIMITS.MAX_FILENAME_CHARS;

  const withExtension = A.sanitizeFilename(`${"a".repeat(250)}.pdf`);
  assert.equal(withExtension.length, max);
  assert.ok(withExtension.endsWith(".pdf"));

  const withoutExtension = A.sanitizeFilename("b".repeat(300));
  assert.equal(withoutExtension.length, max);
  assert.equal(withoutExtension, "b".repeat(max));
});

test("normalizeMime keeps a lower-case type/subtype only", () => {
  const A = loadAttachments();

  assert.equal(A.normalizeMime(" Text/Plain; charset=utf-8 "), "text/plain");
  assert.equal(A.normalizeMime("IMAGE/PNG"), "image/png");
  assert.equal(A.normalizeMime("application/json"), "application/json");
  assert.equal(
    A.normalizeMime("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );

  for (const invalid of ["", "nonsense", "text/", "/plain", "te xt/plain", "text/pl ain", "text//plain", "text/plain,text/html", 42, null]) {
    assert.equal(A.normalizeMime(invalid), "", String(invalid));
  }
});

// ---------------------------------------------------------------------------
// File records and limits
// ---------------------------------------------------------------------------

test("makeFileRecord validates names, MIME types, bytes and size", () => {
  const A = loadAttachments();

  const noMime = A.makeFileRecord({ name: "report.pdf", bytes: Uint8Array.from([1, 2, 3]) });
  assert.equal(noMime.ok, true);
  assert.equal(noMime.record.name, "report.pdf");
  assert.equal(noMime.record.mime, "application/octet-stream");
  assert.equal(noMime.record.size, 3);
  assert.deepEqual([...noMime.record.bytes], [1, 2, 3]);

  const explicit = A.makeFileRecord({ name: " a.txt ", mime: "Text/Plain", bytes: [4, 5] });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.record.name, "a.txt");
  assert.equal(explicit.record.mime, "text/plain");
  assert.equal(explicit.record.size, 2);

  for (const value of [null, undefined, 42, "record", []]) {
    assert.equal(A.makeFileRecord(value).error, "invalid_attachment", String(value));
  }

  const badNames = ["", "  ", ".", "..", "a/b.txt", "a\\b.txt", "a\u0000b.txt", "x".repeat(201)];
  for (const name of badNames) {
    assert.equal(A.makeFileRecord({ name, bytes: [1] }).error, "invalid_filename", JSON.stringify(name));
  }

  assert.equal(A.makeFileRecord({ name: "a.txt", mime: "nope", bytes: [1] }).error, "invalid_mime");
  assert.equal(A.makeFileRecord({ name: "a.txt", bytes: null }).error, "invalid_attachment");
  assert.equal(A.makeFileRecord({ name: "a.txt", bytes: [256] }).error, "invalid_attachment");
  assert.equal(A.makeFileRecord({ name: "a.txt", bytes: [1.5] }).error, "invalid_attachment");
});

test("makeFileRecord rejects unsupported top-level MIME types", () => {
  const A = loadAttachments();

  for (const mime of ["font/woff2", "message/rfc822", "model/gltf+json", "multipart/form-data"]) {
    assert.equal(A.makeFileRecord({ name: "a.bin", mime, bytes: [1] }).error, "unsupported_type", mime);
  }
  for (const mime of ["text/plain", "image/png", "audio/mpeg", "video/mp4", "application/pdf"]) {
    assert.equal(A.makeFileRecord({ name: "a.bin", mime, bytes: [1] }).ok, true, mime);
  }
});

test("makeFileRecord enforces the per-file byte limit", () => {
  const A = loadAttachments();
  const max = A.LIMITS.MAX_FILE_BYTES;

  // One backing allocation: the at-limit view and the over-limit view.
  const backing = new Uint8Array(max + 1);
  const atLimit = backing.subarray(0, max);

  const allowed = A.makeFileRecord({ name: "big.bin", bytes: atLimit });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.record.size, max);

  assert.equal(A.makeFileRecord({ name: "big.bin", bytes: backing }).error, "file_too_large");
});

test("validateFileRecords normalizes records and totals bytes", () => {
  const A = loadAttachments();

  assert.equal(A.validateFileRecords(null).error, "invalid_attachment");
  assert.equal(A.validateFileRecords([]).error, "invalid_attachment");
  assert.equal(A.validateFileRecords("records").error, "invalid_attachment");

  const verdict = A.validateFileRecords([
    { name: "a.txt", mime: "text/plain", bytes: [1, 2] },
    { name: "b.bin", bytes: Uint8Array.from([3]) },
  ]);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.totalBytes, 3);
  assert.equal(verdict.records.length, 2);
  assert.equal(verdict.records[0].mime, "text/plain");
  assert.equal(verdict.records[1].mime, "application/octet-stream");

  const ten = Array.from({ length: 10 }, (_, index) => ({ name: `f${index}.txt`, bytes: [index] }));
  assert.equal(A.validateFileRecords(ten).ok, true);
  const eleven = [...ten, { name: "f10.txt", bytes: [10] }];
  assert.equal(A.validateFileRecords(eleven).error, "too_many_files");

  assert.equal(
    A.validateFileRecords([{ name: "ok.txt", bytes: [1] }, { name: "bad/name", bytes: [1] }]).error,
    "invalid_filename",
  );
});

test("validateFileRecords rejects a collection over the total byte cap", () => {
  const A = loadAttachments();

  // Ten records share one view: the cap counts each record, not the buffer.
  const shared = new Uint8Array(21 * 1024 * 1024);
  const records = Array.from({ length: 10 }, () => ({ name: "chunk.bin", bytes: shared }));
  const verdict = A.validateFileRecords(records);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.error, "total_too_large");
});

// ---------------------------------------------------------------------------
// File input selection
// ---------------------------------------------------------------------------

test("selectFileInput follows the selector ladder", () => {
  const A = loadAttachments();
  const generic = makeFileInput();
  const hidden = makeFileInput({ className: "hidden-file-input" });
  const uploader = makeFileInput();
  const uploaderHost = makeElement({ tag: "images-files-uploader", children: [uploader] });

  assert.equal(A.selectFileInput(makeDocument({ children: [generic, hidden, uploaderHost] })), uploader);
  assert.equal(A.selectFileInput(makeDocument({ children: [generic, hidden] })), hidden);
  assert.equal(A.selectFileInput(makeDocument({ children: [generic] })), generic);
});

test("selectFileInput skips unusable inputs and falls back to the generic one", () => {
  const A = loadAttachments();

  const detached = makeFileInput({ isConnected: false });
  const disabled = makeFileInput({ disabled: true });
  const notAFile = makeFileInput({ type: "text" });
  const good = makeFileInput();
  const doc = makeDocument({ children: [detached, disabled, notAFile, good] });

  assert.equal(A.selectFileInput(doc), good);
  assert.equal(A.selectFileInput(makeDocument()), null);
  assert.equal(A.selectFileInput(null), null);
});

test("selectFileInput searches open shadow roots", () => {
  const A = loadAttachments();
  const input = makeFileInput();
  const host = makeElement({ tag: "div" });
  makeShadowRoot(host, [input]);
  const doc = makeDocument({ children: [host] });

  assert.equal(A.selectFileInput(doc), input);
});

test("selectFileInput respects the shadow depth limit", () => {
  const A = loadAttachments();

  function nestedInput(levels) {
    const input = makeFileInput();
    let current = input;
    for (let level = 0; level < levels; level++) {
      const host = makeElement({ tag: "div" });
      makeShadowRoot(host, [current]);
      current = host;
    }
    return { doc: makeDocument({ children: [current] }), input };
  }

  const allowed = nestedInput(A.LIMITS.MAX_SHADOW_DEPTH);
  assert.equal(A.selectFileInput(allowed.doc), allowed.input);

  const tooDeep = nestedInput(A.LIMITS.MAX_SHADOW_DEPTH + 1);
  assert.equal(A.selectFileInput(tooDeep.doc), null);
});

test("selectFileInput merges sibling selector ladders", () => {
  const A = loadAttachments({
    GeminiAdviceSelectors: { SELECTORS: { fileInputs: ["custom-uploader input[type=file]"] } },
  });
  const generic = makeFileInput();
  const custom = makeFileInput();
  const host = makeElement({ tag: "custom-uploader", children: [custom] });
  const doc = makeDocument({ children: [generic, host] });

  assert.equal(A.selectFileInput(doc), custom);
});

test("selectFileInput falls back to the global document", () => {
  const doc = makeDocument({ children: [makeFileInput()] });
  const A = loadAttachments({ document: doc });
  assert.equal(A.selectFileInput(), doc.querySelector("input[type=file]"));
});

test("selectFileInput uses the parent/host chain when isConnected is absent", () => {
  const A = loadAttachments();

  const attached = makeFileInput();
  delete attached.isConnected;
  const host = makeElement({ tag: "div" });
  makeShadowRoot(host, [attached]);
  assert.equal(A.selectFileInput(makeDocument({ children: [host] })), attached);

  const orphan = makeFileInput();
  delete orphan.isConnected;
  const orphanDoc = {
    querySelectorAll(selector) {
      return selector === "input[type=file]" ? [orphan] : [];
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
  };
  assert.equal(A.selectFileInput(orphanDoc), null);
});

// ---------------------------------------------------------------------------
// Attachment chips
// ---------------------------------------------------------------------------

test("readAttachmentChips describes chips with label priority, filename and remove control", () => {
  const A = loadAttachments();

  const aria = makeElement({
    tag: "uploaded-file-chip",
    attrs: { "aria-label": "Attached file", title: "Ignored title" },
    textContent: "  File uploaded ",
  });
  const title = makeElement({
    tag: "uploaded-file-chip",
    attrs: { title: "Report PDF" },
    textContent: "file.txt",
  });
  const textOnly = makeElement({ tag: "uploaded-file-chip", textContent: "  notes\n.txt  " });
  const remove = makeElement({ tag: "button", attrs: { "aria-label": "Remove file" } });
  const withRemove = makeElement({
    tag: "uploaded-file-chip",
    attrs: { "data-filename": " report.pdf " },
    textContent: "report",
    children: [remove],
  });

  const doc = makeDocument({ children: [aria, title, textOnly, withRemove] });
  const chips = A.readAttachmentChips(doc);
  assert.equal(chips.length, 4);

  assert.equal(chips[0].label, "Attached file");
  assert.equal(chips[0].text, "File uploaded");
  assert.equal(chips[0].filename, null);
  assert.equal(chips[0].removable, false);
  assert.equal(chips[0].element, aria);

  assert.equal(chips[1].label, "Report PDF");
  assert.equal(chips[1].text, "file.txt");

  assert.equal(chips[2].label, "notes .txt");
  assert.equal(chips[2].text, "notes .txt");

  assert.equal(chips[3].label, "report");
  assert.equal(chips[3].filename, "report.pdf");
  assert.equal(chips[3].removable, true);
  assert.equal(chips[3].element, withRemove);
});

test("readAttachmentChips can omit elements and skips invisible or empty chips", () => {
  const A = loadAttachments();

  const visible = makeElement({ tag: "uploaded-file-chip", textContent: "File uploaded" });
  const hidden = makeElement({ tag: "uploaded-file-chip", hidden: true, textContent: "hidden" });
  const ariaHidden = makeElement({
    tag: "uploaded-file-chip",
    attrs: { "aria-hidden": "true" },
    textContent: "aria hidden",
  });
  const withoutRects = makeElement({ tag: "uploaded-file-chip", textContent: "no rects", rects: [] });
  const empty = makeElement({ tag: "uploaded-file-chip" });
  const doc = makeDocument({ children: [visible, hidden, ariaHidden, withoutRects, empty] });

  const plain = A.readAttachmentChips(doc, { includeElements: false });
  assert.equal(plain.length, 1);
  assert.equal(plain[0].label, "File uploaded");
  assert.equal("element" in plain[0], false);

  assert.equal(A.readAttachmentChips(doc).length, 1);
  assert.equal(A.readAttachmentChips(doc)[0].element, visible);
  assert.equal(A.readAttachmentChips(null).length, 0);
});

test("readAttachmentChips keeps the innermost match and caps the count", () => {
  const A = loadAttachments();

  const inner = makeElement({ className: "file-chip", textContent: "inner" });
  const outer = makeElement({ className: "file-chip-wrapper", textContent: "outer", children: [inner] });
  const deduped = A.readAttachmentChips(makeDocument({ children: [outer] }));
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].text, "inner");

  const many = Array.from({ length: 130 }, (_, index) =>
    makeElement({ tag: "uploaded-file-chip", textContent: `chip ${index}` }),
  );
  const capped = A.readAttachmentChips(makeDocument({ children: many }));
  assert.equal(capped.length, A.LIMITS.MAX_CHIPS);
  assert.equal(capped[0].text, "chip 0");

  const longText = makeElement({ tag: "uploaded-file-chip", textContent: "x".repeat(400) });
  assert.equal(A.readAttachmentChips(makeDocument({ children: [longText] }))[0].text.length, 300);
});

test("readAttachmentChips searches shadow roots", () => {
  const A = loadAttachments();
  const chip = makeElement({ tag: "uploaded-file-chip", textContent: "in shadow" });
  const host = makeElement({ tag: "div" });
  makeShadowRoot(host, [chip]);

  const chips = A.readAttachmentChips(makeDocument({ children: [host] }));
  assert.equal(chips.length, 1);
  assert.equal(chips[0].text, "in shadow");
});

test("readAttachmentState combines the input and the chips", () => {
  const A = loadAttachments();
  const input = makeFileInput();
  const chip = makeElement({ tag: "uploaded-file-chip", textContent: "File uploaded" });
  const doc = makeDocument({ children: [input, chip] });

  const state = A.readAttachmentState(doc);
  assert.equal(state.hasInput, true);
  assert.equal(state.input, input);
  assert.equal(state.chipCount, 1);
  assert.equal(state.chips.length, 1);
  assert.equal(state.chips[0].text, "File uploaded");

  const empty = A.readAttachmentState(null);
  assert.equal(empty.hasInput, false);
  assert.equal(empty.input, null);
  assert.equal(empty.chipCount, 0);
  assert.equal(empty.chips.length, 0);
});

// ---------------------------------------------------------------------------
// attachFiles
// ---------------------------------------------------------------------------

const sampleRecords = () => [
  { name: "a.txt", mime: "text/plain", bytes: Uint8Array.from([1, 2, 3]) },
  { name: "b.bin", bytes: Uint8Array.from([4]) },
];

test("attachFiles assigns the FileList and dispatches input and change", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer, Event: FakeEvent });
  const input = makeFileInput();
  const chip = makeElement({ tag: "uploaded-file-chip", textContent: "File uploaded" });
  const doc = makeDocument({ children: [input, chip] });

  const result = A.attachFiles(doc, sampleRecords());
  assert.equal(result.ok, true);
  assert.equal(result.input, input);
  assert.equal(result.filesAttached, 2);
  assert.equal("error" in result, false);
  assert.equal(input.files.length, 2);
  assert.equal(input.files[0].name, "a.txt");
  assert.equal(input.files[0].type, "text/plain");
  assert.equal(input.files[1].type, "application/octet-stream");
  assert.deepEqual(input.events.map((event) => event.type), ["input", "change"]);
  assert.equal(input.events[0].bubbles, true);
  assert.equal(input.events[0].composed, true);
  assert.equal(result.chips.length, 1);
  assert.equal(result.chips[0].text, "File uploaded");
});

test("attachFiles honors targetInput over the discovered input", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer, Event: FakeEvent });
  const discovered = makeFileInput();
  const target = makeFileInput();
  const doc = makeDocument({ children: [discovered] });

  const result = A.attachFiles(doc, sampleRecords(), { targetInput: target });
  assert.equal(result.ok, true);
  assert.equal(result.input, target);
  assert.equal(target.files.length, 2);
  assert.equal(discovered.files.length, 0);
});

test("attachFiles constructs files from document.defaultView when the sandbox lacks the constructors", () => {
  const A = loadAttachments({ Event: FakeEvent });
  const input = makeFileInput();
  const doc = makeDocument({
    children: [input],
    defaultView: { File: FakeFile, DataTransfer: FakeDataTransfer },
  });

  const result = A.attachFiles(doc, sampleRecords());
  assert.equal(result.ok, true);
  assert.equal(result.filesAttached, 2);
});

test("attachFiles returns attachment_unsupported without a usable input", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer });

  const noInput = A.attachFiles(makeDocument(), sampleRecords());
  assert.equal(noInput.ok, false);
  assert.equal(noInput.error, "attachment_unsupported");
  assert.equal(noInput.input, null);
  assert.equal(noInput.filesAttached, 0);
  assert.equal(noInput.chips.length, 0);

  const disabled = makeFileInput({ disabled: true });
  const doc = makeDocument({ children: [disabled] });
  assert.equal(A.attachFiles(doc, sampleRecords()).error, "attachment_unsupported");
  assert.equal(
    A.attachFiles(doc, sampleRecords(), { targetInput: makeFileInput({ type: "text" }) }).error,
    "attachment_unsupported",
  );
});

test("attachFiles returns main_world_required when File or DataTransfer is missing", () => {
  const input = makeFileInput();
  const doc = makeDocument({ children: [input] });

  const none = loadAttachments().attachFiles(doc, sampleRecords());
  assert.equal(none.ok, false);
  assert.equal(none.error, "main_world_required");
  assert.equal(none.input, input);

  const onlyFile = loadAttachments({ File: FakeFile }).attachFiles(doc, sampleRecords());
  assert.equal(onlyFile.error, "main_world_required");

  class NoItemsDataTransfer {
    constructor() {
      this.items = {};
      this.files = [];
    }
  }
  const noItems = loadAttachments({ File: FakeFile, DataTransfer: NoItemsDataTransfer }).attachFiles(doc, sampleRecords());
  assert.equal(noItems.error, "main_world_required");

  const dropping = loadAttachments({ File: FakeFile, DataTransfer: DroppingDataTransfer }).attachFiles(doc, sampleRecords());
  assert.equal(dropping.error, "main_world_required");
});

test("attachFiles returns main_world_required when the input rejects the FileList", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer });
  const input = makeFileInput({ files: "throw" });
  const doc = makeDocument({ children: [input] });

  const result = A.attachFiles(doc, sampleRecords());
  assert.equal(result.ok, false);
  assert.equal(result.error, "main_world_required");
  assert.equal(result.input, input);
  assert.equal(result.filesAttached, 0);
  assert.equal(input.events.length, 0, "no events after a rejected assignment");
});

test("attachFiles returns attachment_rejected when the input keeps another FileList", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer });
  const input = makeFileInput({ files: "ignore" });
  const doc = makeDocument({ children: [input] });

  const result = A.attachFiles(doc, sampleRecords());
  assert.equal(result.ok, false);
  assert.equal(result.error, "attachment_rejected");
  assert.equal(result.input, input);
  assert.equal(result.filesAttached, 0);
  assert.equal(input.events.length, 0);
});

test("attachFiles validates file records before touching the input", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer });

  // No input exists: a validation error must win over attachment_unsupported.
  const doc = makeDocument();
  assert.equal(A.attachFiles(doc, []).error, "invalid_attachment");
  assert.equal(A.attachFiles(doc, null).error, "invalid_attachment");
  assert.equal(A.attachFiles(doc, [{ name: "a/b.txt", bytes: [1] }]).error, "invalid_filename");
  assert.equal(A.attachFiles(doc, [{ name: "a.txt", mime: "nope", bytes: [1] }]).error, "invalid_mime");
});

// ---------------------------------------------------------------------------
// attachFilesFromBase64
// ---------------------------------------------------------------------------

test("attachFilesFromBase64 decodes strict base64 and attaches", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer, Event: FakeEvent });
  const input = makeFileInput();
  const doc = makeDocument({ children: [input] });

  const result = A.attachFilesFromBase64(doc, [
    { name: "hello.txt", mime: "text/plain", dataBase64: Buffer.from("hello").toString("base64") },
    { name: "empty.bin", dataBase64: "" },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.filesAttached, 2);
  assert.equal(input.files.length, 2);
  assert.deepEqual([...input.files[0].parts[0]], [...Buffer.from("hello")]);
  assert.equal(input.files[0].type, "text/plain");
  assert.equal(input.files[1].parts[0].length, 0);
  assert.equal(input.files[1].type, "application/octet-stream");
});

test("attachFilesFromBase64 reports bad input before attaching", () => {
  const A = loadAttachments({ File: FakeFile, DataTransfer: FakeDataTransfer });
  const input = makeFileInput();
  const doc = makeDocument({ children: [input] });

  assert.equal(A.attachFilesFromBase64(doc, []).error, "invalid_attachment");
  assert.equal(A.attachFilesFromBase64(doc, "records").error, "invalid_attachment");
  assert.equal(A.attachFilesFromBase64(doc, [null]).error, "invalid_attachment");

  assert.equal(A.attachFilesFromBase64(doc, [{ name: "a", dataBase64: 42 }]).error, "invalid_base64");
  assert.equal(A.attachFilesFromBase64(doc, [{ name: "a", dataBase64: "not base64!" }]).error, "invalid_base64");
  assert.equal(A.attachFilesFromBase64(doc, [{ name: "a", dataBase64: "AB==" }]).error, "invalid_base64");

  const eleven = Array.from({ length: 11 }, () => ({ name: "a.txt", dataBase64: "AQ==" }));
  assert.equal(A.attachFilesFromBase64(doc, eleven).error, "too_many_files");

  // Valid base64 but no usable input: the attachFiles error propagates.
  const emptyDoc = makeDocument();
  assert.equal(A.attachFilesFromBase64(emptyDoc, [{ name: "a.txt", dataBase64: "AQ==" }]).error, "attachment_unsupported");
  assert.equal(input.files.length, 0);
});

// ---------------------------------------------------------------------------
// MutationObserver-backed state observation
// ---------------------------------------------------------------------------

test("observeAttachmentState reports unsupported without a constructor or callback", () => {
  resetObservers();
  const doc = makeDocument();

  const noConstructor = loadAttachments();
  const unsupported = noConstructor.observeAttachmentState(doc, () => {});
  assert.equal(unsupported.supported, false);
  assert.equal(typeof unsupported.disconnect, "function");
  unsupported.disconnect();

  const A = loadAttachments({ MutationObserver: FakeMutationObserver });
  assert.equal(A.observeAttachmentState(doc, null).supported, false);
  assert.equal(A.observeAttachmentState(doc, "callback").supported, false);
  assert.equal(A.observeAttachmentState(null, () => {}).supported, false);

  // document.defaultView is the fallback constructor source.
  const viewDoc = makeDocument({ defaultView: { MutationObserver: FakeMutationObserver } });
  const viaView = noConstructor.observeAttachmentState(viewDoc, () => {});
  assert.equal(viaView.supported, true);
  viaView.disconnect();
});

test("observeAttachmentState observes the document and forwards state on mutations", () => {
  resetObservers();
  const A = loadAttachments({ MutationObserver: FakeMutationObserver });
  const input = makeFileInput();
  const chip = makeElement({ tag: "uploaded-file-chip", textContent: "File uploaded" });
  const doc = makeDocument({ children: [input, chip] });

  const seen = [];
  const handle = A.observeAttachmentState(doc, (state, mutations) => seen.push({ state, mutations }));
  assert.equal(handle.supported, true);
  assert.equal(FakeMutationObserver.instances.length, 1);

  const observer = FakeMutationObserver.instances[0];
  assert.equal(observer.observed.length, 1);
  assert.equal(observer.observed[0].target, doc.documentElement);
  const options = observer.observed[0].options;
  assert.equal(options.childList, true);
  assert.equal(options.subtree, true);
  assert.equal(options.attributes, true);
  assert.deepEqual(Array.from(options.attributeFilter), [
    "class",
    "data-test-id",
    "aria-label",
    "hidden",
    "style",
    "disabled",
  ]);

  assert.equal(seen.length, 0, "no callback before a mutation: no polling");
  const mutations = [{ type: "childList", addedNodes: [] }];
  observer.emit(mutations);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].state.hasInput, true);
  assert.equal(seen[0].state.input, input);
  assert.equal(seen[0].state.chipCount, 1);
  assert.equal(seen[0].mutations, mutations);

  handle.disconnect();
});

test("observeAttachmentState observes existing and newly added shadow roots once", () => {
  resetObservers();
  const A = loadAttachments({ MutationObserver: FakeMutationObserver });
  const existingHost = makeElement({ tag: "div" });
  const existingShadow = makeShadowRoot(existingHost, []);
  const doc = makeDocument({ children: [existingHost] });

  const handle = A.observeAttachmentState(doc, () => {});
  const targets = () => FakeMutationObserver.instances.flatMap((observer) => observer.observed.map((entry) => entry.target));

  assert.equal(FakeMutationObserver.instances.length, 2, "document plus the existing shadow root");
  assert.ok(targets().includes(doc.documentElement));
  assert.ok(targets().includes(existingShadow));

  const newHost = makeElement({ tag: "section" });
  const newShadow = makeShadowRoot(newHost, []);
  FakeMutationObserver.instances[0].emit([{ type: "childList", addedNodes: [newHost] }]);
  assert.ok(targets().includes(newShadow));

  const countBefore = FakeMutationObserver.instances.length;
  FakeMutationObserver.instances[0].emit([{ type: "childList", addedNodes: [newHost] }]);
  assert.equal(FakeMutationObserver.instances.length, countBefore, "a root is observed once");

  handle.disconnect();
});

test("observeAttachmentState honors a custom attributeFilter", () => {
  resetObservers();
  const A = loadAttachments({ MutationObserver: FakeMutationObserver });
  const handle = A.observeAttachmentState(makeDocument(), () => {}, {
    attributeFilter: ["class", "", 42, "data-x"],
  });
  const options = FakeMutationObserver.instances[0].observed[0].options;
  assert.deepEqual(Array.from(options.attributeFilter), ["class", "data-x"]);
  handle.disconnect();
});

test("observeAttachmentState disconnect stops callbacks and observers", () => {
  resetObservers();
  const A = loadAttachments({ MutationObserver: FakeMutationObserver });
  let calls = 0;
  const handle = A.observeAttachmentState(makeDocument(), () => {
    calls += 1;
  });
  const observer = FakeMutationObserver.instances[0];

  observer.emit([]);
  assert.equal(calls, 1);

  handle.disconnect();
  assert.equal(observer.disconnected, true);
  observer.emit([]);
  assert.equal(calls, 1, "no callback after disconnect");

  handle.disconnect();
  assert.equal(observer.disconnected, true, "disconnect is idempotent");
});

test("attachments.js uses no timers or polling", () => {
  for (const pattern of [/\bsetTimeout\b/, /\bsetInterval\b/, /\brequestAnimationFrame\b/, /\bsetImmediate\b/]) {
    assert.doesNotMatch(ATTACHMENTS_SOURCE, pattern);
  }
});
