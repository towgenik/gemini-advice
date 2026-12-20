// Unit tests for the two classic content-script modules:
//   extension/content/selectors.js
//   extension/content/extract.js
//
// Both attach globals instead of exporting modules, so each test loads the
// source into a fresh `vm` context. The DOM is a small fake document with a
// selector engine limited to the selector shapes the two modules actually use
// (tag, .class, #id, [attr], [attr="v"], [attr*=v] with an optional `i`,
// descendant/child combinators and comma lists). No browser, no jsdom.
//
// The fake DOM deliberately does not model layout or computed style: the
// modules only treat those as positive evidence, so visibility tests use the
// attributes the modules do trust (hidden, aria-hidden, isConnected). Real
// layout-dependent behavior stays untested here and is covered by browser
// runs, not by a faked pass.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SELECTORS_SOURCE = fs.readFileSync(path.join(ROOT, "extension/content/selectors.js"), "utf8");
const EXTRACT_SOURCE = fs.readFileSync(path.join(ROOT, "extension/content/extract.js"), "utf8");

// ---------------------------------------------------------------------------
// Fake DOM
// ---------------------------------------------------------------------------

const SELECTOR_GROUP_CACHE = new Map();

function splitSelectorList(selector) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "[") depth += 1;
    else if (character === "]") depth -= 1;
    else if (character === "," && depth === 0) {
      parts.push(selector.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(selector.slice(start).trim());
  return parts.filter(Boolean);
}

function parseAttributeExpression(expression) {
  const match = /^([^\s=\]~^$*|]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*)))?\s*([iIsS])?\s*$/.exec(expression);
  if (!match) return null;
  const value =
    match[3] !== undefined ? match[3] :
    match[4] !== undefined ? match[4] :
    match[5] !== undefined ? match[5] : "";
  return {
    name: match[1].toLowerCase(),
    operator: match[2] || null,
    value,
    insensitive: String(match[6] || "").toLowerCase() === "i",
  };
}

function parseCompound(source) {
  if (!source) throw new SyntaxError("empty selector");
  const compound = { tag: null, ids: [], classes: [], attributes: [] };
  let index = 0;
  const tagMatch = /^([A-Za-z][A-Za-z0-9-]*|\*)/.exec(source);
  if (tagMatch) {
    if (tagMatch[1] !== "*") compound.tag = tagMatch[1].toLowerCase();
    index = tagMatch[0].length;
  }
  while (index < source.length) {
    const character = source[index];
    if (character === "." || character === "#") {
      const match = /^[.#]([A-Za-z0-9_-]+)/.exec(source.slice(index));
      if (!match) throw new SyntaxError(`bad selector: ${source}`);
      if (character === ".") compound.classes.push(match[1]);
      else compound.ids.push(match[1]);
      index += match[0].length;
      continue;
    }
    if (character === "[") {
      let depth = 1;
      let quote = null;
      let end = index + 1;
      for (; end < source.length; end += 1) {
        const current = source[end];
        if (quote) {
          if (current === quote) quote = null;
          continue;
        }
        if (current === '"' || current === "'") quote = current;
        else if (current === "[") depth += 1;
        else if (current === "]") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (end >= source.length) throw new SyntaxError(`unterminated attribute selector: ${source}`);
      const attribute = parseAttributeExpression(source.slice(index + 1, end));
      if (!attribute) throw new SyntaxError(`bad attribute selector: ${source}`);
      compound.attributes.push(attribute);
      index = end + 1;
      continue;
    }
    // No pseudo-classes appear in the two modules' selector ladders.
    index += 1;
  }
  return compound;
}

function parseGroup(source) {
  const parts = [];
  let index = 0;
  let combinator = null;
  while (index < source.length) {
    let sawSpace = false;
    while (index < source.length && /\s/.test(source[index])) {
      index += 1;
      sawSpace = true;
    }
    if (index >= source.length) break;
    if (source[index] === ">") {
      combinator = ">";
      index += 1;
      continue;
    }
    if (sawSpace && parts.length && !combinator) combinator = " ";
    const start = index;
    let depth = 0;
    let quote = null;
    while (index < source.length) {
      const character = source[index];
      if (quote) {
        if (character === quote) quote = null;
        index += 1;
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        index += 1;
        continue;
      }
      if (character === "[") depth += 1;
      else if (character === "]") depth -= 1;
      else if (depth === 0 && (/\s/.test(character) || character === ">")) break;
      index += 1;
    }
    const compound = parseCompound(source.slice(start, index));
    parts.push({ compound, combinator: parts.length ? combinator || " " : null });
    combinator = null;
  }
  if (!parts.length) throw new SyntaxError(`empty selector group: ${source}`);
  if (combinator) throw new SyntaxError(`dangling combinator: ${source}`);
  return parts;
}

function matchesCompound(element, compound) {
  if (!element || element.nodeType !== 1) return false;
  if (compound.tag && element.localName !== compound.tag) return false;
  for (const id of compound.ids) {
    if (element.getAttribute("id") !== id) return false;
  }
  for (const name of compound.classes) {
    if (!element.classList.contains(name)) return false;
  }
  for (const attribute of compound.attributes) {
    let value = element.getAttribute(attribute.name);
    if (value === null) return false;
    if (!attribute.operator) continue;
    let expected = attribute.value;
    if (attribute.insensitive) {
      value = value.toLowerCase();
      expected = expected.toLowerCase();
    }
    if (attribute.operator === "=" && value !== expected) return false;
    if (attribute.operator === "~=" && !value.split(/\s+/).includes(expected)) return false;
    if (attribute.operator === "^=" && (!expected || !value.startsWith(expected))) return false;
    if (attribute.operator === "$=" && (!expected || !value.endsWith(expected))) return false;
    if (attribute.operator === "*=" && (!expected || !value.includes(expected))) return false;
    if (attribute.operator === "|=" && value !== expected && !value.startsWith(`${expected}-`)) return false;
  }
  return true;
}

function matchesPart(element, parts, index) {
  if (!element || element.nodeType !== 1) return false;
  if (!matchesCompound(element, parts[index].compound)) return false;
  if (index === 0) return true;
  const combinator = parts[index].combinator || " ";
  if (combinator === ">") return matchesPart(element.parentElement, parts, index - 1);
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (matchesPart(ancestor, parts, index - 1)) return true;
  }
  return false;
}

function selectorMatches(element, selector) {
  if (!element || element.nodeType !== 1 || typeof selector !== "string") return false;
  let groups = SELECTOR_GROUP_CACHE.get(selector);
  if (!groups) {
    groups = splitSelectorList(selector).map(parseGroup);
    SELECTOR_GROUP_CACHE.set(selector, groups);
  }
  return groups.some((group) => matchesPart(element, group, group.length - 1));
}

function classListOf(element) {
  const tokens = () => (element.getAttribute("class") || "").split(/\s+/).filter(Boolean);
  return {
    contains(name) {
      return tokens().includes(name);
    },
    add(name) {
      const list = tokens();
      if (!list.includes(name)) list.push(name);
      element.setAttribute("class", list.join(" "));
    },
    remove(name) {
      element.setAttribute("class", tokens().filter((token) => token !== name).join(" "));
    },
    toggle(name, force) {
      const wanted = force === undefined ? !tokens().includes(name) : Boolean(force);
      if (wanted) this.add(name);
      else this.remove(name);
      return wanted;
    },
    get length() {
      return tokens().length;
    },
    item(index) {
      return tokens()[index] ?? null;
    },
    toString() {
      return tokens().join(" ");
    },
  };
}

function elementDescendants(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 1) {
        out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function flatOrder(root) {
  const out = [];
  const walk = (node) => {
    out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function treeRoot(node) {
  let current = node;
  while (current.parentNode) current = current.parentNode;
  return current;
}

class FakeNode {
  constructor(nodeType, ownerDocument = null) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    return siblings[siblings.indexOf(this) + 1] || null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    return siblings[siblings.indexOf(this) - 1] || null;
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  insertBefore(child, reference) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    if (index === -1) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    if (!child.ownerDocument) {
      child.ownerDocument = this.ownerDocument || (this.nodeType === 9 ? this : null);
    }
    return child;
  }

  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  replaceChild(replacement, child) {
    this.insertBefore(replacement, child);
    this.removeChild(child);
    return child;
  }

  contains(other) {
    for (let node = other; node; node = node.parentNode) {
      if (node === this) return true;
    }
    return false;
  }

  get textContent() {
    let out = "";
    for (const child of this.childNodes) out += child.textContent;
    return out;
  }

  set textContent(value) {
    this.childNodes = [];
    const text = String(value == null ? "" : value);
    if (text) this.appendChild(new FakeText(text, this.ownerDocument));
  }

  compareDocumentPosition(other) {
    if (other === this) return 0;
    if (this.contains(other)) return 20; // CONTAINED_BY | FOLLOWING
    if (other.contains(this)) return 10; // CONTAINS | PRECEDING
    const root = treeRoot(this);
    if (treeRoot(other) !== root) return 1; // disconnected
    const order = flatOrder(root);
    return order.indexOf(this) < order.indexOf(other) ? 4 : 2;
  }
}

class FakeText extends FakeNode {
  constructor(data, ownerDocument = null) {
    super(3, ownerDocument);
    this.nodeValue = String(data);
  }

  get textContent() {
    return this.nodeValue;
  }

  set textContent(value) {
    this.nodeValue = String(value == null ? "" : value);
  }

  cloneNode() {
    return new FakeText(this.nodeValue, this.ownerDocument);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, ownerDocument = null) {
    super(1, ownerDocument);
    this.tagName = String(tagName).toUpperCase();
    this.localName = String(tagName).toLowerCase();
    this.attributes = new Map();
    this.hidden = false;
    this.disabled = false;
    this.isConnected = true;
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get nextElementSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    return siblings[siblings.indexOf(this) + 1] || null;
  }

  get classList() {
    return classListOf(this);
  }

  get className() {
    return this.getAttribute("class") || "";
  }

  set className(value) {
    this.setAttribute("class", value);
  }

  get id() {
    return this.getAttribute("id") || "";
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(String(name).toLowerCase(), String(value));
  }

  hasAttribute(name) {
    return this.attributes.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    this.attributes.delete(String(name).toLowerCase());
  }

  matches(selector) {
    return selectorMatches(this, selector);
  }

  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    return elementDescendants(this).filter((element) => selectorMatches(element, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  get rows() {
    if (this.localName !== "table") return undefined;
    return this.querySelectorAll("tr").filter((row) => row.closest("table") === this);
  }

  cloneNode(deep) {
    const copy = new FakeElement(this.localName, this.ownerDocument);
    copy.hidden = this.hidden;
    copy.disabled = this.disabled;
    copy.isConnected = this.isConnected;
    for (const [name, value] of this.attributes) copy.attributes.set(name, value);
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }
}

class FakeDocument extends FakeNode {
  constructor(options = {}) {
    super(9, null);
    this.location = Object.prototype.hasOwnProperty.call(options, "location")
      ? options.location
      : pageLocation("https://gemini.google.com/app");
    this.title = options.title || "";
    this.defaultView = options.defaultView || null;
    this.isConnected = true;
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  createTextNode(data) {
    return new FakeText(data, this);
  }

  createDocumentFragment() {
    return new FakeNode(11, this);
  }

  querySelectorAll(selector) {
    return elementDescendants(this).filter((element) => selectorMatches(element, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  get documentElement() {
    return this.childNodes.find((node) => node.nodeType === 1 && node.localName === "html") || null;
  }

  get body() {
    return this.querySelector("body");
  }
}

function pageLocation(href) {
  const url = new URL(href);
  return { href: url.href, pathname: url.pathname, search: url.search };
}

function createDom(options = {}) {
  const doc = new FakeDocument(options);

  const append = (parent, ...children) => {
    for (const child of children) {
      if (child == null) continue;
      if (Array.isArray(child)) append(parent, ...child);
      else parent.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
    }
    return parent;
  };

  const element = (tagName, attributes = {}, children = []) => {
    const node = doc.createElement(tagName);
    for (const [name, value] of Object.entries(attributes)) {
      if (name === "hidden") node.hidden = Boolean(value);
      else if (name === "disabled") node.disabled = Boolean(value);
      else if (name === "isConnected") node.isConnected = Boolean(value);
      else node.setAttribute(name, value);
    }
    append(node, children);
    return node;
  };

  const text = (value) => doc.createTextNode(value);

  return { doc, element, text, append };
}

// ---------------------------------------------------------------------------
// Loading the classic scripts
// ---------------------------------------------------------------------------

function loadSelectors(sandbox = {}) {
  const context = vm.createContext({ ...sandbox });
  vm.runInContext(SELECTORS_SOURCE, context, { filename: "selectors.js" });
  return context.GeminiAdviceSelectors;
}

function extractSandbox(doc, extra = {}) {
  return {
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob: (value) => Buffer.from(String(value), "base64").toString("binary"),
    Blob,
    document: doc,
    ...extra,
  };
}

function loadExtract(doc, extra = {}) {
  const context = vm.createContext(extractSandbox(doc, extra));
  vm.runInContext(EXTRACT_SOURCE, context, { filename: "extract.js" });
  return context.GeminiAdviceExtract;
}

function loadBoth(doc, extra = {}) {
  const context = vm.createContext(extractSandbox(doc, extra));
  vm.runInContext(SELECTORS_SOURCE, context, { filename: "selectors.js" });
  vm.runInContext(EXTRACT_SOURCE, context, { filename: "extract.js" });
  return { S: context.GeminiAdviceSelectors, E: context.GeminiAdviceExtract };
}

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function renderExtract(build, options = {}, sandboxExtra = {}) {
  const dom = createDom();
  const host = dom.element("div");
  build(host, dom);
  const E = loadExtract(dom.doc, sandboxExtra);
  return { E, dom, host, result: E.extractAnswer(host, options) };
}

function extractMarkdown(build, options = {}, sandboxExtra = {}) {
  return renderExtract(build, options, sandboxExtra).result.markdown;
}

// ---------------------------------------------------------------------------
// selectors.js
// ---------------------------------------------------------------------------

test("selectors: exposes a frozen catalogue of selector ladders", () => {
  const S = loadSelectors();
  assert.equal(S.version, 1);
  assert.ok(Object.isFrozen(S.SELECTORS));
  assert.ok(Object.isFrozen(S.SELECTORS.userQuery));
  assert.ok(S.SELECTORS.userQuery.includes("user-query"));
  assert.ok(S.SELECTORS.assistantResponse.includes("model-response"));
  assert.ok(S.SELECTORS.editorQuill.includes("rich-textarea .ql-editor"));
  assert.ok(S.SELECTORS.surfaceOptions.includes("gem-segmented-button button"));
  assert.throws(() => {
    S.SELECTORS.userQuery.push("mutated");
  }, { name: "TypeError" });
});

test("selectors: queryAll dedupes matches and skips invalid selectors", () => {
  const { doc, element } = createDom();
  const target = element("div", { class: "answer" });
  const other = element("div", { class: "other" });
  doc.appendChild(target);
  doc.appendChild(other);

  const S = loadSelectors();
  const found = S.queryAll(doc, [".answer", ".answer", "", "[", "[data-x='1'", ".other"]);
  assert.equal(found.length, 2);
  assert.equal(found[0], target);
  assert.equal(found[1], other);
  assert.equal(S.queryAll(null, [".answer"]).length, 0);
});

test("selectors: queryFirst walks the fallback ladder", () => {
  const { doc, element } = createDom();
  const target = element("div", { class: "answer" });
  doc.appendChild(target);

  const S = loadSelectors();
  assert.equal(S.queryFirst(doc, ["[", ".missing", ".answer"]), target);
  assert.equal(S.queryFirst(doc, []), null);
  assert.equal(S.queryFirst(null, [".answer"]), null);
});

test("selectors: detectFrontend scores React and Angular markers", () => {
  const S = loadSelectors();

  const react = createDom();
  react.doc.appendChild(react.element("section", { "data-test-id": "model-response" }));
  assert.equal(S.detectFrontend(react.doc), "react");

  const angular = createDom();
  angular.doc.appendChild(angular.element("model-response"));
  assert.equal(S.detectFrontend(angular.doc), "angular");

  const tie = createDom();
  tie.doc.appendChild(tie.element("div", { "data-chat-scrollport": "" }));
  tie.doc.appendChild(tie.element("model-response"));
  assert.equal(S.detectFrontend(tie.doc), "react", "a tie prefers the React frontend");

  const generic = createDom();
  assert.equal(S.detectFrontend(generic.doc), "generic");
  assert.equal(S.detectFrontend(), "generic");
});

test("selectors: editor detection prefers Quill, then Lexical, then generic", () => {
  const quill = createDom();
  quill.doc.appendChild(quill.element("rich-textarea", {}, [
    quill.element("div", { class: "ql-editor", contenteditable: "true" }, ["hello"]),
  ]));
  const quillInfo = loadSelectors().findEditorInfo(quill.doc);
  assert.equal(quillInfo.kind, "quill");
  assert.equal(quillInfo.el, quill.doc.querySelector(".ql-editor"));

  const lexical = createDom();
  lexical.doc.appendChild(lexical.element("div", {
    "data-test-id": "prompt-input",
    "data-lexical-editor": "true",
    contenteditable: "true",
  }));
  assert.equal(loadSelectors().findEditorInfo(lexical.doc).kind, "lexical");

  const generic = createDom();
  generic.doc.appendChild(generic.element("div", { contenteditable: "true" }));
  assert.equal(loadSelectors().findEditorInfo(generic.doc).kind, "generic");

  const hidden = createDom();
  hidden.doc.appendChild(hidden.element("div", { contenteditable: "true", hidden: true }));
  assert.equal(loadSelectors().findEditor(hidden.doc), null);
});

test("selectors: isEditable understands contenteditable values and textarea", () => {
  const S = loadSelectors();
  const { element } = createDom();
  assert.equal(S.isEditable(element("div", { contenteditable: "true" })), true);
  assert.equal(S.isEditable(element("div", { contenteditable: "" })), true);
  assert.equal(S.isEditable(element("div", { contenteditable: "plaintext-only" })), true);
  assert.equal(S.isEditable(element("div", { contenteditable: "false" })), false);
  assert.equal(S.isEditable(element("textarea")), true);
  assert.equal(S.isEditable(element("div")), false);
  assert.equal(S.isEditable(null), false);
});

test("selectors: send and stop controls follow their ladders and prefer visible buttons", () => {
  const { doc, element } = createDom();
  const hiddenSend = element("button", { "aria-label": "Send message", hidden: true });
  const visibleSend = element("button", { "aria-label": "Send message now" });
  const iconButton = element("button", { "aria-label": "icon send" }, [
    element("mat-icon", { fonticon: "send" }),
  ]);
  const hiddenStop = element("button", { "aria-label": "Stop response", hidden: true });
  const visibleStop = element("button", { "aria-label": "Stop generating" });
  for (const node of [hiddenSend, visibleSend, iconButton, hiddenStop, visibleStop]) doc.appendChild(node);

  const S = loadSelectors();
  const sends = S.findSendControls(doc);
  assert.equal(sends.length, 3);
  assert.equal(sends[0], visibleSend, "visible controls sort first");
  assert.ok(Array.from(sends).includes(iconButton), "icon buttons resolve through closest(button)");

  assert.equal(S.findStopButton(doc), visibleStop);
  assert.equal(S.isVisible(hiddenStop), false);
  assert.equal(S.isVisible(visibleStop), true);
  assert.equal(S.isVisible(element("div", { "aria-hidden": "true" })), false);
  assert.equal(S.isVisible(element("div", { isConnected: false })), false);
});

test("selectors: turn hosts are deduped and sorted into document order", () => {
  const { doc, element } = createDom();
  const reactUser = element("section", { "data-test-id": "user-query" }, ["first"]);
  const angularUser = element("user-query", {}, ["second"]);
  doc.appendChild(reactUser);
  doc.appendChild(angularUser);

  const article = element("article", {}, ["turn"]);
  const scrollport = element("div", { "data-chat-scrollport": "" }, [article]);
  doc.appendChild(scrollport);

  const S = loadSelectors();
  const users = S.getUserQueryHosts(doc);
  assert.equal(users.length, 2);
  assert.equal(users[0], reactUser, "document order, not ladder order");
  assert.equal(users[1], angularUser);
  assert.equal(S.getTurnArticles(doc)[0], article);
  assert.equal(S.getConversationRoot(doc), scrollport);
});

test("selectors: captureBaseline records counts, text, assignment ids and url", () => {
  const { doc, element } = createDom({ location: pageLocation("https://gemini.google.com/app/conv-1") });
  const user1 = element("user-query", { id: "u1" }, ["first question"]);
  const user2 = element("user-query", { id: "u2", "data-turn-id": "t2" }, ["second question"]);
  const assistant = element("model-response", { id: "a1" }, ["answer"]);
  for (const node of [user1, user2, assistant]) doc.appendChild(node);

  const S = loadSelectors();
  const baseline = S.captureBaseline(doc, 1234);
  assert.equal(baseline.userCount, 2);
  assert.equal(baseline.assistantCount, 1);
  assert.equal(baseline.lastUserText, "second question");
  assert.deepEqual(Array.from(baseline.lastAssignmentIds), ["id=u2", "data-turn-id=t2", "id=a1"]);
  assert.equal(baseline.url, "https://gemini.google.com/app/conv-1");
  assert.equal(baseline.startedAt, 1234);
  assert.equal(S.getConversationId(baseline.url), "conv-1");
  assert.equal(S.getConversationId("https://gemini.google.com/other"), null);
  assert.equal(S.getConversationId(null), null);

  const empty = S.captureBaseline(null, 7);
  assert.equal(empty.userCount, 0);
  assert.equal(empty.url, null);
  assert.equal(empty.startedAt, 7);
});

test("selectors: findByTurnBaseline slices the new turn and names it", () => {
  const { doc, element } = createDom({ location: pageLocation("https://gemini.google.com/app/conv-1") });
  const user1 = element("user-query", { id: "u1" }, ["first question"]);
  const user2 = element("user-query", { id: "u2" }, ["second question"]);
  const assistant1 = element("model-response", { id: "a1" }, ["first answer"]);
  for (const node of [user1, user2, assistant1]) doc.appendChild(node);

  const S = loadSelectors();
  const baseline = S.captureBaseline(doc, 0);

  const user3 = element("user-query", { id: "u3" }, ["third question"]);
  const assistant2 = element("model-response", { id: "a2" }, ["second answer"]);
  doc.appendChild(user3);
  doc.appendChild(assistant2);

  const found = S.findByTurnBaseline(doc, baseline);
  assert.equal(found.newUserHosts.length, 1);
  assert.equal(found.newUserHosts[0], user3);
  assert.equal(found.newAssistantHosts.length, 1);
  assert.equal(found.newAssistantHosts[0], assistant2);
  assert.equal(found.turnId, "conv-1#3:2:id=a2");

  const other = createDom({ location: pageLocation("https://gemini.google.com/app/conv-2") });
  other.doc.appendChild(other.element("user-query", { id: "u9" }, ["elsewhere"]));
  const mismatched = S.findByTurnBaseline(other.doc, baseline);
  assert.equal(mismatched.newUserHosts.length, 0);
  assert.equal(mismatched.turnId, null);

  assert.equal(S.findByTurnBaseline(doc, null).newUserHosts.length, 0);
});

test("selectors: findByTurnBaseline re-anchors by id and by last user text", () => {
  const S = loadSelectors();
  const { doc, element } = createDom({ location: pageLocation("https://gemini.google.com/app/conv-7") });
  const oldUser = element("user-query", { id: "old" }, ["hello there"]);
  doc.appendChild(oldUser);
  const baseline = S.captureBaseline(doc, 0);

  // The DOM was re-rendered: the old host kept its id but moved after a new one.
  const newNode = element("user-query", { id: "new" }, ["new question"]);
  const movedOld = element("user-query", { id: "old" }, ["hello there"]);
  doc.removeChild(oldUser);
  doc.appendChild(newNode);
  doc.appendChild(movedOld);
  const moved = S.findByTurnBaseline(doc, baseline);
  assert.equal(moved.newUserHosts.length, 0, "the anchor host is not new");

  // Same count, but ids are gone: the last user text finds the anchor.
  const textDoc = createDom({ location: pageLocation("https://gemini.google.com/app/conv-7") });
  const anchor = textDoc.element("user-query", { id: "anchor" }, ["hello there"]);
  textDoc.doc.appendChild(anchor);
  const textBaseline = S.captureBaseline(textDoc.doc, 0);
  const before = textDoc.element("user-query", {}, ["unrelated"]);
  const after = textDoc.element("user-query", {}, ["follow up"]);
  textDoc.doc.insertBefore(before, anchor);
  textDoc.doc.appendChild(after);
  anchor.removeAttribute("id");
  const byText = S.findByTurnBaseline(textDoc.doc, textBaseline);
  assert.equal(byText.newUserHosts.length, 1);
  assert.equal(byText.newUserHosts[0], after);
});

test("selectors: assistant body skips thoughts and footer/toolbar resolve", () => {
  const { doc, element } = createDom();
  const host = element("model-response", {}, [
    element("model-thoughts", {}, [element("message-content", {}, ["hidden thought"])]),
    element("message-content", {}, ["the answer"]),
    element("div", { class: "response-footer" }, ["footer"]),
  ]);
  doc.appendChild(host);

  const S = loadSelectors();
  const bodies = host.querySelectorAll("message-content");
  assert.equal(S.getAssistantBody(host), bodies[1]);
  assert.equal(S.getAssistantFooter(host), host.querySelector(".response-footer"));

  const toolbarHost = element("model-response", {}, [
    element("message-actions", {}, [element("button", {}, ["copy"])]),
  ]);
  const toolbar = S.getAssistantToolbar(toolbarHost);
  assert.equal(toolbar, toolbarHost.querySelector("message-actions"));
  assert.equal(S.isToolbarNonEmpty(toolbar), true);

  const disabled = element("model-response", {}, [
    element("message-actions", {}, [element("button", { disabled: true }, ["copy"])]),
  ]);
  assert.equal(S.isToolbarNonEmpty(S.getAssistantToolbar(disabled)), false);

  const footerOnly = element("model-response", {}, [
    element("div", { class: "response-footer" }, [element("button", {}, ["more"])]),
  ]);
  assert.equal(S.getAssistantToolbar(footerOnly), footerOnly.querySelector(".response-footer"));
});

test("selectors: getAssistantFooter prefers the explicit response-footer even when hidden", () => {
  const { doc, element } = createDom();
  const hiddenExplicit = element("div", { class: "response-footer complete", hidden: true }, ["done"]);
  const visibleFallback = element("message-actions", {}, [element("button", {}, ["copy"])]);
  const host = element("model-response", {}, [hiddenExplicit, visibleFallback]);
  doc.appendChild(host);

  const S = loadSelectors();
  assert.equal(S.getAssistantFooter(host), hiddenExplicit);
  assert.equal(S.footerIsComplete(S.getAssistantFooter(host)), true);

  // No explicit footer: the visible action container is still the fallback.
  const fallbackOnly = element("model-response", {}, [visibleFallback]);
  doc.appendChild(fallbackOnly);
  assert.equal(S.getAssistantFooter(fallbackOnly), visibleFallback);

  // A hidden explicit footer with a visible sibling fallback must never be
  // replaced by the sibling (live P5 finding: the fallback lacks .complete).
  const hiddenIncomplete = element("div", { class: "response-footer animated", hidden: true }, ["thinking"]);
  const host2 = element("model-response", {}, [hiddenIncomplete, element("message-actions", {}, [
    element("button", {}, ["copy"]),
  ])]);
  doc.appendChild(host2);
  assert.equal(S.getAssistantFooter(host2), hiddenIncomplete);
  assert.equal(S.footerIsComplete(S.getAssistantFooter(host2)), false);
});

test("selectors: footerIsComplete requires complete and rejects streaming states", () => {
  const { element } = createDom();
  const S = loadSelectors();
  assert.equal(S.footerIsComplete(element("div", { class: "response-footer complete" })), true);
  assert.equal(S.footerIsComplete(element("div", { class: "response-footer complete animated" })), false);
  assert.equal(S.footerIsComplete(element("div", { class: "response-footer complete generating" })), false);
  assert.equal(S.footerIsComplete(element("div", { class: "message-actions" }, [
    element("span", { class: "complete" }),
  ])), true);
  assert.equal(S.footerIsComplete(element("div", { class: "message-actions" })), false);
  assert.equal(S.footerIsComplete(element("div", { class: "response-footer" }, [
    element("span", { "data-complete": "true" }),
  ])), true);
  assert.equal(S.footerIsComplete(null), false);
});

test("selectors: hasStoppedMarker reads the stopped class and the stopped sentence", () => {
  const { element } = createDom();
  const S = loadSelectors();
  assert.equal(S.hasStoppedMarker(element("model-response", { class: "stopped" })), true);
  assert.equal(S.hasStoppedMarker(element("model-response", {}, [
    element("div", { class: "response-footer" }, ["You stopped this response."]),
  ])), true);
  assert.equal(S.hasStoppedMarker(element("model-response", {}, [
    element("div", { class: "response-footer" }, ["Regenerate"]),
  ])), false);
  assert.equal(S.hasStoppedMarker(element("model-response", {}, [
    element("div", { class: "response-status stopped" }),
  ])), true);
  assert.equal(S.hasStoppedMarker(null), false);
});

test("selectors: Chat/Task surface toggle classifies, selects and fails closed", () => {
  const { doc, element } = createDom();
  const chat = element("button", { "aria-pressed": "true" }, ["Chat"]);
  const task = element("button", { "aria-pressed": "false" }, ["Task"]);
  let clicks = 0;
  task.click = () => {
    clicks += 1;
    task.setAttribute("aria-pressed", "true");
    chat.setAttribute("aria-pressed", "false");
  };
  const toggle = element("gem-segmented-button", {}, [chat, task]);
  doc.appendChild(toggle);

  const S = loadSelectors();
  const buttons = S.getSurfaceButtons(doc);
  assert.equal(buttons.chat, chat);
  assert.equal(buttons.task, task);
  assert.equal(buttons.active, "chat");
  assert.equal(S.isTaskSurfaceActive(doc), false);
  assert.equal(S.findSurfaceToggle(doc), toggle);
  assert.equal(S.findSurfaceSwitch(doc), toggle);
  assert.equal(S.findSurfaceButton(doc, "TASK"), task);

  assert.equal(S.selectSurface(doc, "Task"), true);
  assert.equal(clicks, 1);
  assert.equal(S.isTaskSurfaceActive(doc), true);
  assert.equal(S.selectSurface(doc, "task"), true);
  assert.equal(clicks, 1, "an already-pressed button is not clicked again");

  const state = S.getSurfaceSwitchState(doc);
  assert.equal(state.surface, "task");
  assert.equal(state.activeEl, task);
  assert.equal(state.options.length, 2);
  assert.deepEqual(
    Array.from(state.options, (option) => [option.label, option.surface, option.pressed]),
    [["chat", "chat", false], ["task", "task", true]],
  );

  task.setAttribute("aria-pressed", "true");
  chat.setAttribute("aria-pressed", "true");
  assert.equal(S.getSurfaceButtons(doc).active, null, "both pressed is ambiguous");
  assert.equal(S.isTaskSurfaceActive(doc), false);

  chat.setAttribute("aria-pressed", "false");
  task.disabled = true;
  assert.equal(S.selectSurface(doc, "task"), false);
  assert.equal(S.selectSurface(doc, "unknown"), false);

  const bare = createDom();
  assert.deepEqual({ ...S.getSurfaceButtons(bare.doc) }, { chat: null, task: null, active: null });
  assert.equal(S.findSurfaceToggle(bare.doc), null);
  assert.equal(S.getSurfaceSwitchState(bare.doc).surface, "unknown");
});

test("selectors: Temporary Chat and scheduled-page detection fail closed", () => {
  const S = loadSelectors({ URLSearchParams });

  const indicator = createDom();
  indicator.doc.appendChild(indicator.element("div", { "data-test-id": "temporary-chat-banner" }));
  assert.equal(S.isTemporaryChat(indicator.doc), true);

  const query = createDom({ location: pageLocation("https://gemini.google.com/app?temporary=1") });
  assert.equal(S.isTemporaryChat(query.doc), true);

  const appWithComposer = createDom({ location: pageLocation("https://gemini.google.com/app") });
  appWithComposer.doc.appendChild(appWithComposer.element("div", { contenteditable: "true" }));
  assert.equal(S.isTemporaryChat(appWithComposer.doc), true);

  const conversation = createDom({ location: pageLocation("https://gemini.google.com/app/abc123") });
  conversation.doc.appendChild(conversation.element("div", { contenteditable: "true" }));
  assert.equal(S.isTemporaryChat(conversation.doc), false);

  const withToggle = createDom({ location: pageLocation("https://gemini.google.com/app") });
  withToggle.doc.appendChild(withToggle.element("div", { contenteditable: "true" }));
  withToggle.doc.appendChild(withToggle.element("gem-segmented-button", {}, [
    withToggle.element("button", {}, ["Chat"]),
    withToggle.element("button", {}, ["Task"]),
  ]));
  assert.equal(S.isTemporaryChat(withToggle.doc), false);

  assert.equal(S.isScheduledPage(createDom({ location: pageLocation("https://gemini.google.com/scheduled") }).doc), true);
  assert.equal(S.isScheduledPage(createDom({ location: pageLocation("https://gemini.google.com/app") }).doc), false);
});

// ---------------------------------------------------------------------------
// extract.js
// ---------------------------------------------------------------------------

test("extract: headings and paragraphs serialize to markdown", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("h1", {}, ["Title"]),
      element("h3", {}, ["Sub"]),
      element("p", {}, ["Hello ", element("strong", {}, ["world"]), "."]),
      element("p", {}, ["Second", element("br"), "line"]),
      element("h2", {}, [" "]),
    ]));
  });
  assert.equal(result.markdown, "# Title\n\n### Sub\n\nHello world.\n\nSecond\nline");
  assert.equal(result.text, "Title\n\nSub\n\nHello world.\n\nSecond\nline");
  assert.equal(result.truncated, false);
});

test("extract: code blocks keep their language and escalate fences", () => {
  const js = extractMarkdown((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("pre", {}, [element("code", { class: "language-js" }, ["const a = 1;\nconst b = 2;"])]),
    ]));
  });
  assert.equal(js, "```js\nconst a = 1;\nconst b = 2;\n```");

  const labelled = extractMarkdown((host, { element, append }) => {
    append(host, element("div", { class: "code-block" }, [
      element("div", { class: "code-block-label" }, ["python"]),
      element("pre", {}, [element("code", {}, ["print(1)"])]),
    ]));
  });
  assert.equal(labelled, "```python\nprint(1)\n```");

  const fenced = extractMarkdown((host, { element, append }) => {
    append(host, element("pre", {}, [element("code", {}, ["one\n```\ntwo"])]));
  });
  assert.equal(fenced, "````\none\n```\ntwo\n````");

  const inline = extractMarkdown((host, { element, append }) => {
    append(host, element("p", {}, [
      "Use ",
      element("code", {}, ["npm test"]),
      " and ",
      element("code", {}, ["a`b"]),
      ".",
    ]));
  });
  assert.equal(inline, "Use `npm test` and ``a`b``.");
});

test("extract: tables serialize header, alignment and escaped cells; tfoot is dropped", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("table", {}, [
        element("thead", {}, [
          element("tr", {}, [
            element("th", {}, ["Name"]),
            element("th", { align: "right" }, ["Score"]),
          ]),
        ]),
        element("tbody", {}, [
          element("tr", {}, [
            element("td", {}, ["Ada"]),
            element("td", {}, ["10"]),
          ]),
          element("tr", {}, [
            element("td", {}, ["a|b"]),
            element("td", {}, ["line1", element("br"), "line2"]),
          ]),
        ]),
        element("tfoot", {}, [
          element("tr", {}, [
            element("td", {}, ["Total"]),
            element("td", {}, ["30"]),
          ]),
        ]),
      ]),
    ]));
  });
  assert.equal(
    result.markdown,
    "| Name | Score |\n| --- | ---: |\n| Ada | 10 |\n| a\\|b | line1<br>line2 |",
  );
  assert.ok(!result.markdown.includes("Total"));
});

test("extract: nested and ordered lists serialize with indentation", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("ul", {}, [
        element("li", {}, ["one"]),
        element("li", {}, [
          "two",
          element("ul", {}, [
            element("li", {}, ["nested"]),
            element("li", {}, [
              "deep",
              element("ul", {}, [element("li", {}, ["deeper"])]),
            ]),
          ]),
        ]),
      ]),
      element("ol", { start: "3" }, [
        element("li", {}, ["three"]),
        element("li", {}, ["four"]),
      ]),
    ]));
  });
  assert.equal(result.markdown, "- one\n- two\n  - nested\n  - deep\n    - deeper\n\n3. three\n4. four");
});

test("extract: links sanitize URLs, unwrap Google redirects and keep unsafe hrefs as text", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("p", {}, [
      element("a", { href: "https://example.com/page?utm_source=chat&ved=abc#frag" }, ["Example"]),
      " ",
      element("a", { href: "https://www.google.com/url?q=https%3A%2F%2Fexample.org%2Fdeep%3Fa%3D1" }, ["Redirect"]),
      " ",
      element("a", { href: "javascript:alert(1)" }, ["Unsafe"]),
      " ",
      element("a", { href: "https://example.net/a(b)" }, ["Paren"]),
      " ",
      element("a", { href: "https://example.com/empty" }),
    ]));
  });
  assert.equal(
    result.markdown,
    "[Example](https://example.com/page#frag) [Redirect](https://example.org/deep?a=1) Unsafe " +
      "[Paren](<https://example.net/a(b)>) https://example.com/empty",
  );
  assert.deepEqual(plain(result.citations).map((citation) => citation.url), [
    "https://example.com/page#frag",
    "https://example.org/deep?a=1",
    "https://example.net/a(b)",
    "https://example.com/empty",
  ]);
});

test("extract: KaTeX serializes from the TeX annotation and data-math, never the visual HTML", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("p", {}, [
        "Inline ",
        element("span", { class: "katex" }, [
          element("span", { class: "katex-mathml" }, [
            element("math", {}, [
              element("semantics", {}, [
                element("annotation", { encoding: "application/x-tex" }, ["x^2"]),
              ]),
            ]),
          ]),
          element("span", { class: "katex-html" }, ["x^2 visual"]),
        ]),
        " end.",
      ]),
      element("p", {}, [
        element("span", { class: "katex-display" }, [
          element("span", { class: "katex" }, [
            element("annotation", { encoding: "application/x-tex" }, ["E = mc^2"]),
          ]),
        ]),
      ]),
      element("p", {}, [element("span", { "data-math": "a+b" })]),
    ]));
  });
  assert.equal(result.markdown, "Inline $x^2$ end.\n\n$$E = mc^2$$\n\n$a+b$");

  assert.equal(extractMarkdown((host, { element, append }) => {
    append(host, element("span", { class: "katex-html" }, ["visual only"]));
  }), "");

  assert.equal(extractMarkdown((host, { element, append }) => {
    append(host, element("annotation", { encoding: "application/x-tex" }, ["y = 1"]));
  }), "y = 1");
});

test("extract: thoughts, footer, toolbar and action chips are excluded from markdown", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("model-response", { id: "r1" }, [
      element("model-thoughts", {}, ["hidden reasoning"]),
      element("message-content", {}, [
        element("div", { class: "markdown-main-panel" }, [
          element("p", {}, ["Visible answer"]),
          element("div", { class: "response-footer" }, ["footer text"]),
          element("message-actions", {}, [element("button", {}, ["copy"])]),
          element("suggestions", {}, [element("button", {}, ["Follow up?"])]),
          element("span", { class: "sr-only" }, ["screen reader only"]),
          element("mat-icon", {}, ["thumb_up"]),
          element("source-inline-chip", {}, ["1"]),
        ]),
      ]),
    ]));
  });
  assert.equal(result.markdown, "Visible answer");
  for (const excluded of ["hidden reasoning", "footer text", "Follow up?", "screen reader only", "thumb_up"]) {
    assert.ok(!result.markdown.includes(excluded), `expected ${excluded} to be excluded`);
  }
  assert.equal(result.thoughtsExcluded, true);
});

test("extract: footnote citations become markers, dedupe by URL and honor the cap", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("p", {}, [
        "Fact one",
        element("source-footnote", {}, [
          element("sup", { "data-turn-source-index": "1" }, [
            element("a", { href: "https://example.com/a" }, ["Alpha"]),
          ]),
        ]),
        " and fact two",
        element("source-footnote", {}, [
          element("sup", { "data-turn-source-index": "2" }, [
            element("a", { href: "https://example.com/b" }, ["Beta"]),
          ]),
        ]),
        " and repeat",
        element("source-footnote", {}, [
          element("sup", { "data-turn-source-index": "3" }, [
            element("a", { href: "https://example.com/a" }, ["Alpha again"]),
          ]),
        ]),
        ".",
      ]),
    ]));
  });
  assert.equal(result.markdown, "Fact one[s1] and fact two[s2] and repeat[s1].");
  const citations = plain(result.citations);
  assert.equal(citations.length, 2);
  assert.deepEqual(citations[0], {
    title: "Alpha",
    url: "https://example.com/a",
    domain: "example.com",
    index: 1,
  });
  assert.equal(citations[1].title, "Beta");
  assert.equal(citations[1].index, 2);

  const many = renderExtract((host, { element, append }) => {
    const paragraph = element("p", {}, ["A"]);
    for (let index = 1; index <= 12; index += 1) {
      append(paragraph, element("source-footnote", {}, [
        element("sup", {}, [element("a", { href: `https://example.com/${index}` }, [`S${index}`])]),
      ]));
    }
    append(host, paragraph);
  }, { maxCitations: 50 });
  assert.equal(plain(many.result.citations).length, 10, "the cap clamps to ten");
  assert.equal(plain(many.result.citations)[9].index, 10);
  assert.ok(many.result.markdown.startsWith("A[s1][s2]"));

  const two = renderExtract((host, { element, append }) => {
    const paragraph = element("p", {}, ["A"]);
    for (let index = 1; index <= 3; index += 1) {
      append(paragraph, element("source-footnote", {}, [
        element("sup", {}, [element("a", { href: `https://example.com/${index}` }, [`S${index}`])]),
      ]));
    }
    append(host, paragraph);
  }, { maxCitations: 2 });
  assert.equal(plain(two.result.citations).length, 2);
  assert.equal(two.result.markdown, "A[s1][s2]");
});

test("extract: jslog citations decode base64 and fail open", () => {
  const jslog = Buffer.from(JSON.stringify([
    "https://example.org/jslog-source",
    "Jslog title",
  ])).toString("base64");

  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("p", {}, [
        "Claim",
        element("source-footnote", {}, [element("sup", { jslog })]),
        " direct",
        element("source-footnote", {}, [
          element("sup", { jslog: '{"url":"https://example.net/direct"}' }, ["2"]),
        ]),
        " broken",
        element("source-footnote", {}, [
          element("sup", { jslog: "!!!not-base64!!!" }, ["3"]),
        ]),
        ".",
      ]),
    ]));
  });

  assert.equal(result.markdown, "Claim[s1] direct[s2] broken.");
  const citations = plain(result.citations);
  assert.equal(citations.length, 2);
  assert.deepEqual(citations[0], {
    title: "Jslog title",
    url: "https://example.org/jslog-source",
    domain: "example.org",
    index: 1,
  });
  assert.equal(citations[1].url, "https://example.net/direct");
});

test("extract: sources-panel citations are collected explicitly or with includeSourcesPanel", () => {
  const dom = createDom();
  const host = dom.element("div", {}, [
    dom.element("p", {}, [dom.element("a", { href: "https://example.com/page" }, ["Page"])]),
  ]);
  const panel = dom.element("sources-carousel", {}, [
    dom.element("browse-item", {}, [dom.element("a", { href: "https://source.example/one" }, ["One"])]),
    dom.element("a", { href: "https://source.example/two?utm_source=x" }, ["Two"]),
  ]);
  const panelHost = dom.element("div", {}, [panel]);
  const E = loadExtract(dom.doc);

  const withInclude = E.extractAnswer(host, { sourcesHost: panelHost, includeSourcesPanel: true });
  assert.deepEqual(plain(withInclude.citations).map((citation) => citation.url), [
    "https://example.com/page",
    "https://source.example/one",
    "https://source.example/two",
  ]);

  const explicitOnly = E.extractAnswer(host, { sourcesPanel: panelHost });
  assert.deepEqual(plain(explicitOnly.citations).map((citation) => citation.url), [
    "https://example.com/page",
    "https://source.example/one",
    "https://source.example/two",
  ]);

  const ignored = E.extractAnswer(host);
  assert.deepEqual(plain(ignored.citations).map((citation) => citation.url), ["https://example.com/page"]);
});

test("extract: media metadata is collected, deduped and filtered", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", { class: "markdown-main-panel" }, [
      element("figure", {}, [
        element("img", { src: "https://cdn.example/cat.png", alt: "A cat", width: "640", height: "480" }),
        element("button", { "aria-label": "Download full size image" }, ["download"]),
      ]),
      element("img", { src: "https://cdn.example/dup.png", alt: "dup" }),
      element("img", { src: "https://cdn.example/dup.png", alt: "dup" }),
      element("img", { src: "https://cdn.example/icon.png", class: "icon", width: "16", height: "16" }),
      element("img", { src: "data:image/png;base64,AAAA", alt: "inline" }),
      element("img", {
        src: "blob:https://gemini.google.com/123",
        alt: "preview",
        srcset: "https://cdn.example/full.png 2x",
      }),
      element("video", { src: "https://cdn.example/clip.mp4", title: "Clip", width: "320", height: "240" }),
      element("audio", { src: "https://cdn.example/tune.mp3", "aria-label": "Tune" }),
      element("model-thoughts", {}, [
        element("img", { src: "https://cdn.example/thought.png", alt: "thought" }),
      ]),
    ]));
  });
  const media = plain(result.media);
  assert.deepEqual(media.map((item) => item.kind), ["image", "image", "image", "video", "audio"]);
  const cat = media.find((item) => item.url === "https://cdn.example/cat.png");
  assert.deepEqual(cat, {
    kind: "image",
    url: "https://cdn.example/cat.png",
    alt: "A cat",
    width: 640,
    height: 480,
    downloadSelector: 'button[aria-label="Download full size image"]',
  });
  assert.equal(media.filter((item) => item.url === "https://cdn.example/dup.png").length, 1);
  assert.ok(media.some((item) => item.url === "https://cdn.example/full.png"), "srcset https wins over blob preview");
  assert.ok(!media.some((item) => item.url.startsWith("data:")));
  assert.ok(!media.some((item) => item.url.includes("icon")));
  assert.ok(!media.some((item) => item.url.includes("thought")));
  assert.deepEqual(media.find((item) => item.kind === "video"), {
    kind: "video",
    url: "https://cdn.example/clip.mp4",
    alt: "Clip",
    width: 320,
    height: 240,
  });
  assert.deepEqual(media.find((item) => item.kind === "audio"), {
    kind: "audio",
    url: "https://cdn.example/tune.mp3",
    alt: "Tune",
    width: 0,
    height: 0,
  });

  const withoutMedia = renderExtract((host, { element, append }) => {
    append(host, element("img", { src: "https://cdn.example/x.png", alt: "x" }));
  }, { includeMedia: false });
  assert.deepEqual(plain(withoutMedia.result.media), []);
});

test("extract: the active draft root is chosen over sibling drafts", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", {}, [
      element("div", { class: "response-draft" }, [element("p", {}, ["Draft A"])]),
      element("div", { class: "response-draft selected" }, [
        element("p", {}, ["Draft B ", element("strong", {}, ["active"])]),
      ]),
    ]));
  });
  assert.equal(result.markdown, "Draft B active");

  const hidden = renderExtract((host, { element, append }) => {
    append(host, element("div", {}, [
      element("div", { class: "response-draft" }, [element("p", {}, ["Draft A"])]),
      element("div", { class: "response-draft selected", hidden: true }, [element("p", {}, ["Draft B"])]),
    ]));
  });
  assert.equal(hidden.result.markdown, "Draft A");
});

test("extract: multiple answer bodies without draft markers are all serialized", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("div", {}, [
      element("div", { class: "markdown-main-panel" }, [element("p", {}, ["Part one"])]),
      element("div", { class: "markdown-main-panel" }, [element("p", {}, ["Part two"])]),
    ]));
  });
  assert.equal(result.markdown, "Part one\n\nPart two");
});

test("extract: maxBytes truncates on UTF-8 boundaries and reports it", () => {
  const { result } = renderExtract((host, { element, append }) => {
    append(host, element("p", {}, ["é".repeat(100)]));
  }, { maxBytes: 51 });
  assert.equal(result.truncated, true);
  assert.equal(result.markdown.length, 25);
  assert.ok(Buffer.byteLength(result.markdown, "utf8") <= 51);

  const emoji = renderExtract((host, { element, append }) => {
    append(host, element("p", {}, ["😀😀"]));
  }, { maxBytes: 5 });
  assert.equal(emoji.result.markdown, "😀");
  assert.equal(emoji.result.truncated, true);

  const uncapped = renderExtract((host, { element, append }) => {
    append(host, element("p", {}, ["é".repeat(100)]));
  }, { maxBytes: 0 });
  assert.equal(uncapped.result.truncated, false);
  assert.equal(uncapped.result.markdown.length, 100);
});

test("extract: empty input returns the documented empty result", () => {
  const dom = createDom();
  const E = loadExtract(dom.doc);
  const empty = {
    markdown: "",
    text: "",
    citations: [],
    media: [],
    thoughtsExcluded: true,
    truncated: false,
  };
  assert.deepEqual(plain(E.extractAnswer(null)), empty);
  assert.deepEqual(plain(E.extractAnswer({})), empty);
  assert.deepEqual(plain(E.extractAnswer(dom.element("div"))), empty);
});

test("extract: selector overrides take precedence over the fallback ladders", () => {
  const build = (host, { element, append }) => {
    append(host, element("div", {}, [
      element("div", { class: "my-draft" }, [element("p", {}, ["Draft A"])]),
      element("div", { class: "my-draft chosen" }, [element("p", {}, ["Draft B"])]),
    ]));
  };

  const override = renderExtract(build, {
    selectors: { draft: ".my-draft", activeDraft: ".chosen" },
  });
  assert.equal(override.result.markdown, "Draft B");

  // Without the override neither element is a draft, so both serialize.
  const fallback = renderExtract(build);
  assert.equal(fallback.result.markdown, "Draft A\n\nDraft B");
});

test("extract: the shared selectors catalogue beats the internal fallback ladder", () => {
  const build = (host, { element, append }) => {
    append(host, element("div", {}, [
      element("div", { class: "buttons-container" }, ["toolbar text"]),
      element("p", {}, ["Keep me"]),
    ]));
  };

  const fallback = renderExtract(build);
  assert.equal(fallback.result.markdown, "toolbar text\n\nKeep me");

  const dom = createDom();
  const host = dom.element("div");
  build(host, dom);
  const { E } = loadBoth(dom.doc);
  assert.equal(E.extractAnswer(host).markdown, "Keep me");
});

test("extract: normalizeWhitespace and toPlainText helpers", () => {
  const E = loadExtract(createDom().doc);
  assert.equal(E.normalizeWhitespace(" a\r\n b\u00a0 \n\n\n c "), "a\nb\n\nc");
  assert.equal(
    E.toPlainText(
      "# Title\n\nSome **bold** and [link](https://example.com).\n\n" +
        "- item one\n- item two\n\n```js\nconst x = 1;\n```",
    ),
    "Title\n\nSome bold and link.\n\nitem one\nitem two\n\nconst x = 1;",
  );
});

// ---------------------------------------------------------------------------
// selectors.js - tool identity, checked state, Temporary Chat and approvals
// ---------------------------------------------------------------------------

test("selectors: tool menu button resolves by label, data-test-id and icon", () => {
  const labelled = createDom();
  const direct = labelled.element("button", { "aria-label": "Upload & tools" });
  labelled.doc.appendChild(direct);
  assert.equal(loadSelectors().toolMenuButton(labelled.doc), direct);

  const iconOnly = createDom();
  const iconButton = iconOnly.element("button", {}, [iconOnly.element("mat-icon", { fonticon: "add" })]);
  iconOnly.doc.appendChild(iconButton);
  assert.equal(loadSelectors().toolMenuButton(iconOnly.doc), iconButton, "an icon-only + resolves to its button");

  const testId = createDom();
  const byTestId = testId.element("button", { "data-test-id": "tool-menu-button" });
  testId.doc.appendChild(byTestId);
  assert.equal(loadSelectors().toolMenuButton(testId.doc), byTestId);

  assert.equal(loadSelectors().toolMenuButton(createDom().doc), null);
});

test("selectors: tool items resolve by label, alias, test id and jslog", () => {
  const { doc, element, append } = createDom();
  const menu = element("div", { role: "menu" });
  append(doc, menu);
  const deep = element("gem-menu-item", {}, ["Deep research"]);
  append(menu, deep);
  const S = loadSelectors();

  assert.equal(S.resolveToolSpec("Deep Research").id, "deep_research");
  assert.equal(S.resolveToolSpec("deep-research").id, "deep_research");
  assert.equal(S.resolveToolSpec("DEEP  RESEARCH").id, "deep_research");
  assert.equal(S.resolveToolSpec("More").id, "more_tools");
  assert.equal(S.resolveToolSpec("not a tool"), null);
  assert.equal(S.toolRequiresNewChat("Deep research"), true);
  assert.equal(S.toolRequiresNewChat("Canvas"), false);

  let resolved = S.resolveToolMenuItem(doc, "Deep research");
  assert.equal(resolved.status, "ok");
  assert.equal(resolved.item, deep);

  // An icon ligature before the label must not hide the real label line.
  const withIcon = element("gem-menu-item", {}, [
    element("mat-icon", {}, ["science"]),
    element("span", {}, ["Deep research"]),
  ]);
  append(menu, withIcon);
  deep.setAttribute("hidden", "true");
  resolved = S.resolveToolMenuItem(doc, "Deep research");
  assert.equal(resolved.status, "ok");
  assert.equal(resolved.item, withIcon);
  withIcon.setAttribute("hidden", "true");

  const byTestId = element("gem-menu-item", { "data-test-id": "guided-learning" });
  append(menu, byTestId);
  assert.equal(S.resolveToolMenuItem(doc, "Guided learning").item, byTestId);

  const byJslog = element("gem-menu-item", { jslog: "251250" }, ["Something else"]);
  append(menu, byJslog);
  assert.equal(S.resolveToolMenuItem(doc, "Deep research").item, byJslog, "raw jslog code is a last-resort identity");

  const byNestedJslog = element("gem-menu-item", {}, [
    element("span", {}, ["Another row"]),
    element("span", { jslog: "271906" }),
  ]);
  append(menu, byNestedJslog);
  assert.equal(S.resolveToolMenuItem(doc, "Create image").item, byNestedJslog, "descendant jslog is read too");
});

test("selectors: disabled, hidden and upsell tool items are reported, never clickable", () => {
  const { doc, element, append } = createDom();
  const menu = element("div", { role: "menu" });
  append(doc, menu);
  const disabled = element("gem-menu-item", { "aria-disabled": "true" }, ["Deep research"]);
  append(menu, disabled);
  const S = loadSelectors();
  assert.equal(S.resolveToolMenuItem(doc, "Deep research").status, "disabled");
  assert.equal(S.clickToolMenuItem(doc, "Deep research").reason, "item_disabled");

  disabled.setAttribute("aria-disabled", "false");
  const upsell = element("gem-menu-item", { "aria-label": "Upgrade to Deep research Pro" }, ["Deep research"]);
  append(menu, upsell);
  disabled.setAttribute("hidden", "true");
  assert.equal(S.resolveToolMenuItem(doc, "Deep research").status, "upsell");
  assert.equal(S.clickToolMenuItem(doc, "Deep research").reason, "item_upsell");

  upsell.setAttribute("hidden", "true");
  const template = element("div", { "aria-hidden": "true" }, [element("gem-menu-item", {}, ["Canvas"])]);
  append(doc, template);
  assert.equal(S.resolveToolMenuItem(doc, "Canvas").status, "missing", "aria-hidden templates never count");
});

test("selectors: tool chips are matched per tool, not by family", () => {
  const { doc, element, append } = createDom();
  const chip = element("button", { "aria-label": "Deselect Videos" });
  append(doc, chip);
  const S = loadSelectors();

  assert.deepEqual(Array.from(S.toolChipLabels(doc)), ["Videos"]);
  assert.equal(S.isToolActive(doc, "Create video"), true);
  assert.equal(S.isToolActive(doc, "Create image"), false, "Deselect Videos must not verify Create image");
  assert.equal(S.isToolActive(doc, "Create music"), false);
  assert.equal(S.isToolActive(doc, "Deep research"), false);

  chip.setAttribute("aria-label", "Deselect Images");
  assert.equal(S.isToolActive(doc, "Create image"), true);
  assert.equal(S.isToolActive(doc, "Create video"), false, "Deselect Images must not verify Create video");

  const nested = element("gem-chip", { "aria-label": "Deselect Music" });
  chip.setAttribute("hidden", "true");
  append(doc, nested);
  assert.equal(S.isToolActive(doc, "Create music"), true);

  nested.setAttribute("hidden", "true");
  assert.equal(S.isToolActive(doc, "Create music"), false, "no chip means no chip evidence");
});

test("selectors: checked menu state is positive evidence only", () => {
  const { doc, element, append } = createDom();
  const menu = element("div", { role: "menu" });
  append(doc, menu);
  const checkedItem = element("gem-menu-item", { role: "menuitemcheckbox", "aria-checked": "true" }, ["Deep research"]);
  append(menu, checkedItem);
  const S = loadSelectors();

  assert.deepEqual({ ...S.toolMenuItemState(doc, "Deep research") }, { found: true, checked: true });

  const nested = element("gem-menu-item", {}, [element("div", { role: "menuitemcheckbox", "aria-checked": "true" }, ["Canvas"])]);
  append(menu, nested);
  assert.equal(S.toolMenuItemState(doc, "Canvas").checked, true);

  const byIcon = element("gem-menu-item", {}, ["Guided learning", element("mat-icon", { fonticon: "check" })]);
  append(menu, byIcon);
  assert.equal(S.toolMenuItemState(doc, "Guided learning").checked, true);

  const hover = element("gem-menu-item", { class: "active" }, ["Search Google"]);
  append(menu, hover);
  assert.deepEqual({ ...S.toolMenuItemState(doc, "Search Google") }, { found: true, checked: false }, ".active is hover, not checked");

  const plain = element("gem-menu-item", {}, ["Create music"]);
  append(menu, plain);
  assert.deepEqual({ ...S.toolMenuItemState(doc, "Create music") }, { found: true, checked: false });

  assert.deepEqual({ ...S.toolMenuItemState(doc, "Create video") }, { found: false, checked: false });
});

test("selectors: Canvas resolves only after the More tools submenu exists", () => {
  const { doc, element, append } = createDom();
  const menu = element("div", { role: "menu" });
  append(doc, menu);
  const more = element("gem-menu-item", {}, ["More tools"]);
  append(menu, more);
  const S = loadSelectors();

  assert.equal(S.resolveToolMenuItem(doc, "Canvas").status, "missing");
  assert.equal(S.resolveToolMenuItem(doc, "More tools").item, more);

  const canvas = element("gem-menu-item", {}, ["Canvas"]);
  append(menu, canvas);
  const resolved = S.resolveToolMenuItem(doc, "Canvas");
  assert.equal(resolved.status, "ok");
  assert.equal(resolved.item, canvas);

  const direct = element("gem-menu-item", {}, ["Canvas"]);
  append(menu, direct);
  assert.equal(S.resolveToolMenuItem(doc, "Canvas").item, canvas, "document order keeps the first live entry");
});

test("selectors: Temporary Chat evidence distinguishes explicit, URL, heuristic and none", () => {
  const S = loadSelectors({ URLSearchParams });

  const explicit = createDom();
  explicit.doc.appendChild(explicit.element("div", { "data-test-id": "temporary-chat-banner" }));
  assert.equal(S.temporaryChatEvidence(explicit.doc), "explicit");

  const query = createDom({ location: pageLocation("https://gemini.google.com/app?temporary=1") });
  assert.equal(S.temporaryChatEvidence(query.doc), "url");

  const heuristic = createDom({ location: pageLocation("https://gemini.google.com/app") });
  heuristic.doc.appendChild(heuristic.element("div", { contenteditable: "true" }));
  assert.equal(S.temporaryChatEvidence(heuristic.doc), "heuristic");

  const conversation = createDom({ location: pageLocation("https://gemini.google.com/app/abc123") });
  conversation.doc.appendChild(conversation.element("div", { contenteditable: "true" }));
  assert.equal(S.temporaryChatEvidence(conversation.doc), "none");

  const withToggle = createDom({ location: pageLocation("https://gemini.google.com/app") });
  withToggle.doc.appendChild(withToggle.element("div", { contenteditable: "true" }));
  withToggle.doc.appendChild(withToggle.element("gem-segmented-button", {}, [
    withToggle.element("button", {}, ["Chat"]),
    withToggle.element("button", {}, ["Task"]),
  ]));
  assert.equal(S.temporaryChatEvidence(withToggle.doc), "none");

  assert.equal(S.temporaryChatEvidence(createDom({ location: pageLocation("https://gemini.google.com/app") }).doc), "none");
});

test("selectors: Temporary Chat exit and New chat controls are clickable, non-navigating and enabled", () => {
  const { doc, element, append } = createDom();
  const banner = element("div", { "data-test-id": "temporary-chat-banner" });
  const close = element("button", { "aria-label": "Close" });
  append(banner, close);
  append(doc, banner);
  const S = loadSelectors();

  assert.equal(S.findTemporaryChatExit(doc), close);

  close.disabled = true;
  assert.equal(S.findTemporaryChatExit(doc), null, "a disabled exit is not clickable");
  close.disabled = false;

  const anchor = element("a", { "aria-label": "Exit temporary chat", href: "/app" });
  append(doc, anchor);
  assert.equal(S.findTemporaryChatExit(doc), close, "an anchor is never returned as the exit");

  close.setAttribute("hidden", "true");
  const switchControl = element("div", { role: "switch", "aria-label": "Temporary chat", "aria-checked": "true" });
  append(doc, switchControl);
  assert.equal(S.findTemporaryChatExit(doc), switchControl);

  switchControl.setAttribute("aria-checked", "false");
  assert.equal(S.findTemporaryChatExit(doc), null);

  const newChat = element("button", { "aria-label": "New chat" });
  append(doc, newChat);
  assert.equal(S.findNewChatControl(doc), newChat);

  newChat.disabled = true;
  assert.equal(S.findNewChatControl(doc), null);
  newChat.disabled = false;

  const link = element("a", { role: "button", "aria-label": "New chat", href: "/app" });
  newChat.setAttribute("hidden", "true");
  append(doc, link);
  assert.equal(S.findNewChatControl(doc), null, "a role=button anchor still navigates and is refused");
});

test("selectors: Deep Research plan exposes start/edit/cancel/try-again and a bounded text", () => {
  const { doc, element, append } = createDom();
  const start = element("button", { "aria-label": "Start research" });
  const edit = element("button", { "aria-label": "Edit plan" });
  const cancel = element("button", { "aria-label": "Cancel" });
  const tryAgain = element("button", { "aria-label": "Try again without Deep research" });
  append(doc, element("deep-research-confirmation-widget", {}, [
    element("gem-button", { "data-test-id": "confirm-button" }, [start]),
    edit,
    cancel,
    tryAgain,
    element("p", {}, ["Research plan with many steps ".repeat(80)]),
  ]));
  const S = loadSelectors();

  const plan = S.findDeepResearchPlan(doc);
  assert.equal(plan.present, true);
  assert.equal(plan.startButton, start);
  assert.equal(plan.startEnabled, true);
  assert.equal(plan.editButton, edit);
  assert.equal(plan.cancelButton, cancel);
  assert.equal(plan.tryAgainButton, tryAgain);
  assert.ok(plan.planText.length > 0);
  assert.ok(plan.planText.length <= 600);

  start.disabled = true;
  assert.equal(S.findDeepResearchPlan(doc).startEnabled, false);

  assert.equal(S.findDeepResearchPlan(createDom().doc).present, false);
});

test("selectors: task approval picks the start control, deny its own, and reads attention", () => {
  const { doc, element, append } = createDom();
  const chat = element("button", { "aria-pressed": "false" }, ["Chat"]);
  const task = element("button", { "aria-pressed": "true" }, ["Task"]);
  append(doc, element("gem-segmented-button", {}, [chat, task]));

  const start = element("button", { "aria-label": "Start research" });
  const cancel = element("button", { "aria-label": "Cancel" });
  const edit = element("button", { "aria-label": "Edit plan" });
  const tryAgain = element("button", { "aria-label": "Try again without Deep research" });
  const disabledApprove = element("button", { "aria-label": "Approve", disabled: true });
  const host = element("div", { "data-test-id": "approval-card" }, [
    start,
    cancel,
    edit,
    tryAgain,
    disabledApprove,
  ]);
  append(doc, host);
  const S = loadSelectors();

  assert.equal(S.isTaskSurfaceActive(doc), true);
  assert.equal(S.findTaskApprovalButton(doc), start);
  assert.equal(S.findTaskDenyButton(doc), cancel, "deny never returns the start control");

  const attention = S.getTaskAttention(doc);
  assert.equal(attention.approvalHosts, 1);
  assert.equal(attention.approvalButton, start);
  assert.equal(attention.needsUser, true);
  assert.equal(attention.parked, false);

  append(doc, element("div", { "data-test-id": "parked" }));
  assert.equal(S.getTaskAttention(doc).parked, true);

  append(doc, element("button", { "aria-label": "Stop response" }));
  assert.equal(S.getTaskAttention(doc).running, true);
});

test("selectors: a disabled approval start never falls through to Cancel", () => {
  const { doc, element, append } = createDom();
  append(doc, element("gem-segmented-button", {}, [
    element("button", { "aria-pressed": "false" }, ["Chat"]),
    element("button", { "aria-pressed": "true" }, ["Task"]),
  ]));
  const start = element("button", { "aria-label": "Start research" });
  append(doc, element("div", { "data-test-id": "approval-card" }, [
    start,
    element("button", { "aria-label": "Cancel" }),
    element("button", { "aria-label": "Edit plan" }),
    element("button", { "aria-label": "Try again without Deep research" }),
  ]));
  const S = loadSelectors();
  assert.equal(S.findTaskApprovalButton(doc), start);
  start.disabled = true;
  assert.equal(S.findTaskApprovalButton(doc), null, "no approval button may be replaced by a cancel/edit control");
});

test("selectors: an upsell row is never chosen as the approval control", () => {
  const { doc, element, append } = createDom();
  append(doc, element("gem-segmented-button", {}, [
    element("button", { "aria-pressed": "false" }, ["Chat"]),
    element("button", { "aria-pressed": "true" }, ["Task"]),
  ]));
  const upsell = element("button", { "aria-label": "Upgrade to continue" });
  const start = element("button", { "aria-label": "Start research" });
  append(doc, element("div", { "data-test-id": "approval-card" }, [upsell, start]));
  const S = loadSelectors();
  assert.equal(S.findTaskApprovalButton(doc), start, "an upsell row matching 'continue' must be skipped");
});

test("selectors: live tool specs place Deep research under More tools and Canvas top-level", () => {
  const S = loadSelectors();
  const deep = S.resolveToolSpec("Deep research");
  assert.equal(deep.parent, "More tools");
  assert.equal(deep.nestedParent, null);
  const canvas = S.resolveToolSpec("Canvas");
  assert.equal(canvas.parent, null);
  assert.equal(canvas.nestedParent, "More tools");
  assert.equal(S.resolveToolSpec("Search Google").jslog, "259027");
  assert.equal(S.resolveToolSpec("Create image").jslog, "271906");
  assert.equal(S.resolveToolSpec("Create video").jslog, "255043");
  assert.equal(S.resolveToolSpec("Create music").jslog, "297655");
  assert.equal(S.resolveToolSpec("Guided learning").jslog, "272446");
  assert.equal(S.resolveToolSpec("More tools").jslog, "308513");

  // Live Search Google row: jslog 259027 is the fallback when the text differs.
  const searchDom = createDom();
  const menu = searchDom.element("div", { role: "menu" });
  searchDom.append(searchDom.doc, menu);
  const searchRow = searchDom.element(
    "gem-menu-item",
    { role: "menuitemcheckbox", jslog: "259027" },
    ["Different text"],
  );
  searchDom.append(menu, searchRow);
  const resolved = S.resolveToolMenuItem(searchDom.doc, "Search Google");
  assert.equal(resolved.status, "ok");
  assert.equal(resolved.item, searchRow);
  assert.equal(
    S.resolveToolMenuItem(searchDom.doc, "Canvas").status,
    "missing",
    "one tool's jslog never satisfies another tool",
  );

  // Normal menu: Deep research is absent top-level until More tools exists.
  const normal = createDom();
  const normalMenu = normal.element("div", { role: "menu" });
  normal.append(normal.doc, normalMenu);
  const more = normal.element(
    "gem-menu-item",
    { role: "menuitem", jslog: "308513", "aria-haspopup": "menu" },
    ["More tools"],
  );
  normal.append(normalMenu, more);
  assert.equal(S.resolveToolMenuItem(normal.doc, "Deep research").status, "missing");
  const submenu = normal.element("div", { role: "menu" });
  normal.append(normalMenu, submenu);
  const nestedDeep = normal.element(
    "gem-menu-item",
    { role: "menuitemcheckbox", jslog: "251250" },
    ["Deep research"],
  );
  normal.append(submenu, nestedDeep);
  const nestedResolved = S.resolveToolMenuItem(normal.doc, "Deep research");
  assert.equal(nestedResolved.status, "ok");
  assert.equal(nestedResolved.item, nestedDeep);

  // Canvas is top-level live; a legacy row nested under More tools still works.
  const canvasTop = createDom();
  const topMenu = canvasTop.element("div", { role: "menu" });
  canvasTop.append(canvasTop.doc, topMenu);
  const topCanvas = canvasTop.element(
    "gem-menu-item",
    { role: "menuitemcheckbox", jslog: "251249" },
    ["Canvas"],
  );
  canvasTop.append(topMenu, topCanvas);
  assert.equal(S.resolveToolMenuItem(canvasTop.doc, "Canvas").item, topCanvas);

  const legacy = createDom();
  const legacyMenu = legacy.element("div", { role: "menu" });
  legacy.append(legacy.doc, legacyMenu);
  legacy.append(legacyMenu, legacy.element("gem-menu-item", { role: "menuitem" }, ["More tools"]));
  const legacyCanvas = legacy.element("gem-menu-item", { role: "menuitemcheckbox" }, ["Canvas"]);
  legacy.append(legacyMenu, legacyCanvas);
  assert.equal(S.resolveToolMenuItem(legacy.doc, "Canvas").item, legacyCanvas);
});

test("selectors: tool menu identity prefers live exact rows and refuses mixed upsell/disabled rows", () => {
  const { doc, element, append } = createDom();
  const menu = element("div", { role: "menu" });
  append(doc, menu);
  const disabledExact = element(
    "gem-menu-item",
    { role: "menuitemcheckbox", "aria-disabled": "true" },
    ["Deep research"],
  );
  const liveExact = element("gem-menu-item", { role: "menuitemcheckbox" }, ["Deep research"]);
  let liveClicks = 0;
  liveExact.click = () => {
    liveClicks += 1;
  };
  append(menu, disabledExact, liveExact);
  const S = loadSelectors();

  let resolved = S.resolveToolMenuItem(doc, "Deep research");
  assert.equal(resolved.status, "ok");
  assert.equal(resolved.item, liveExact, "a disabled exact duplicate must not shadow a live row");
  assert.equal(S.clickToolMenuItem(doc, "Deep research").ok, true);
  assert.equal(liveClicks, 1);

  liveExact.setAttribute("hidden", "true");
  resolved = S.resolveToolMenuItem(doc, "Deep research");
  assert.equal(resolved.status, "disabled", "when only a disabled exact row exists it is reported disabled");
  assert.equal(S.clickToolMenuItem(doc, "Deep research").reason, "item_disabled");
  disabledExact.setAttribute("hidden", "true");

  // Upsell text in a second line/child classifies the whole row as upsell.
  const upsell = element("gem-menu-item", { role: "menuitemcheckbox" }, [
    element("span", {}, ["Canvas"]),
    element("span", {}, ["Try Ultra"]),
  ]);
  let upsellClicks = 0;
  upsell.click = () => {
    upsellClicks += 1;
  };
  append(menu, upsell);
  resolved = S.resolveToolMenuItem(doc, "Canvas");
  assert.equal(resolved.status, "upsell");
  assert.equal(S.clickToolMenuItem(doc, "Canvas").reason, "item_upsell");
  assert.equal(upsellClicks, 0);
  upsell.setAttribute("hidden", "true");

  // An upsell duplicate before a live exact row must not shadow the live row.
  const upsellFirst = element("gem-menu-item", { "aria-label": "Search Google" }, [
    "Search Google",
    "Upgrade to Ultra",
  ]);
  const liveSearch = element("gem-menu-item", {}, ["Search Google"]);
  append(menu, upsellFirst, liveSearch);
  assert.equal(S.resolveToolMenuItem(doc, "Search Google").item, liveSearch);

  // Search chip matching is per tool as well.
  const chipDom = createDom();
  append(chipDom.doc, chipDom.element("button", { "aria-label": "Deselect Search Google" }, ["Search Google"]));
  const chipSelectors = loadSelectors();
  assert.equal(chipSelectors.isToolActive(chipDom.doc, "Search Google"), true);
  assert.equal(chipSelectors.isToolActive(chipDom.doc, "Deep research"), false);
  assert.equal(chipSelectors.isToolActive(chipDom.doc, "Canvas"), false);
  assert.equal(chipSelectors.isToolActive(chipDom.doc, "Create image"), false);
});

test("selectors: live Temporary Chat class evidence and the normal toggle do not collide", () => {
  const S = loadSelectors({ URLSearchParams });

  const normal = createDom({ location: pageLocation("https://gemini.google.com/app") });
  normal.append(normal.doc, normal.element("div", { contenteditable: "true" }));
  const onToggle = normal.element("button", { "aria-label": "Turn on temporary chat" });
  normal.append(normal.doc, onToggle);
  assert.equal(S.findTemporaryChatOnControl(normal.doc), onToggle);
  assert.equal(S.temporaryChatEvidence(normal.doc), "none");
  assert.equal(S.isTemporaryChat(normal.doc), false, "Turn on temporary chat is normal-chat evidence");

  const temporary = createDom({ location: pageLocation("https://gemini.google.com/app") });
  temporary.append(
    temporary.doc,
    temporary.element("chat-window", { class: "center-input-layout show-lm-background is-temporary-chat" }, [
      temporary.element("rich-textarea", {}, [
        temporary.element("div", { class: "ql-editor", contenteditable: "true" }),
      ]),
      temporary.element("button", { "aria-label": "Turn off temporary chat" }),
    ]),
  );
  assert.equal(S.temporaryChatEvidence(temporary.doc), "explicit");
  assert.equal(S.isTemporaryChat(temporary.doc), true);

  // Live evidence survives after send even though the Turn off button is gone.
  const afterSend = createDom({ location: pageLocation("https://gemini.google.com/app") });
  afterSend.append(
    afterSend.doc,
    afterSend.element("chat-window", { class: "is-temporary-chat" }, [
      afterSend.element("model-response", {}, [
        afterSend.element("div", { class: "response-footer complete" }, ["Done"]),
      ]),
      afterSend.element("rich-textarea", {}, [
        afterSend.element("div", { class: "ql-editor", contenteditable: "true" }),
      ]),
    ]),
  );
  assert.equal(S.temporaryChatEvidence(afterSend.doc), "explicit");
  assert.equal(S.findTemporaryChatExit(afterSend.doc), null);
});

test("selectors: safe New chat anchor requires the opt-in option and a safe /app href", () => {
  const S = loadSelectors();
  const dom = createDom();
  const anchor = dom.element("a", { "aria-label": "New chat", href: "/app" });
  dom.append(dom.doc, anchor);
  assert.equal(S.findNewChatControl(dom.doc), null, "anchors are refused by default");
  assert.equal(S.findNewChatControl(dom.doc, { allowSafeNewChatAnchor: true }), anchor);

  const absolute = createDom();
  const abs = absolute.element("a", { "aria-label": "Start a new chat", href: "https://gemini.google.com/app?x=1" });
  absolute.append(absolute.doc, abs);
  assert.equal(S.findNewChatControl(absolute.doc, { allowSafeNewChatAnchor: true }), abs);

  for (const href of [
    "https://evil.example/app",
    "//evil.example/app",
    "/app/abc",
    "javascript:alert(1)",
    "/app/../x",
    "https://gemini.google.com.evil/app",
  ]) {
    const unsafe = createDom();
    unsafe.append(unsafe.doc, unsafe.element("a", { "aria-label": "New chat", href }));
    assert.equal(
      S.findNewChatControl(unsafe.doc, { allowSafeNewChatAnchor: true }),
      null,
      `unsafe href must be refused: ${href}`,
    );
  }

  const wrongLabel = createDom();
  wrongLabel.append(wrongLabel.doc, wrongLabel.element("a", { "aria-label": "Open settings", href: "/app" }));
  assert.equal(S.findNewChatControl(wrongLabel.doc, { allowSafeNewChatAnchor: true }), null);

  const disabled = createDom();
  const disabledAnchor = disabled.element("a", { "aria-label": "New chat", href: "/app" });
  disabledAnchor.disabled = true;
  disabled.append(disabled.doc, disabledAnchor);
  assert.equal(S.findNewChatControl(disabled.doc, { allowSafeNewChatAnchor: true }), null);
});

test("selectors: live Deep Research report prefers the immersive panel body and processing cards", () => {
  const { doc, element, append } = createDom();
  const body = element("div", { class: "presented-response-container" }, [
    element("h2", { class: "title-text gds-title-s" }, ["Arithmetic Sum of 2 + 2"]),
    element("p", {}, ["2 + 2 = 4"]),
  ]);
  const report = element("deep-research-immersive-panel", {}, [
    element("div", { class: "toolbar" }, [
      element("button", { "aria-label": "Table of contents menu" }, ["Contents"]),
      element("button", {}, ["Share & Export"]),
      element("button", {}, ["Show thinking"]),
    ]),
    element("div", { "data-test-id": "scroll-container" }, [
      element("response-container", {}, [element("response-element", {}, [body])]),
    ]),
    element("div", { class: "thinking-content" }, ["hidden scratchpad"]),
  ]);
  append(doc, element("immersive-panel", {}, [report]));
  const S = loadSelectors();

  assert.equal(S.getDeepResearchReport(doc), report);
  assert.equal(S.getDeepResearchReportContent(doc), body);
  assert.equal(S.getDeepResearchReportContent(report), body);

  const running = element("gem-processing-card", { role: "status" }, ["Creating your report..."]);
  append(doc, running);
  assert.deepEqual(plain(S.getDeepResearchReportState(doc)), {
    present: true,
    completed: false,
    running: true,
  });
  running.setAttribute("class", "selected ng-star-inserted completed");
  assert.deepEqual(plain(S.getDeepResearchReportState(doc)), {
    present: true,
    completed: true,
    running: false,
  });

  const legacy = createDom();
  const old = legacy.element("immersive-panel", {}, [legacy.element("p", {}, ["legacy"])]);
  legacy.append(legacy.doc, old);
  assert.equal(loadSelectors().getDeepResearchReport(legacy.doc), old);
  assert.equal(loadSelectors().getDeepResearchReportContent(old), old);
});

test("extract: Deep Research report body excludes toolbar/thinking and collects source anchors", () => {
  const dom = createDom();
  const body = dom.element("div", { class: "presented-response-container" }, [
    dom.element("h2", { class: "title-text gds-title-s" }, ["Arithmetic Sum of 2 + 2"]),
    dom.element("p", {}, ["The answer is 4."]),
    dom.element("model-thoughts", {}, ["inline scratchpad must not leak"]),
  ]);
  const report = dom.element("deep-research-immersive-panel", {}, [
    dom.element("button", { "aria-label": "Close panel" }, ["Close"]),
    dom.element("button", {}, ["Share & Export"]),
    dom.element("div", { "data-test-id": "scroll-container" }, [
      dom.element("response-container", {}, [dom.element("response-element", {}, [body])]),
    ]),
    dom.element("div", { class: "thinking-content" }, ["Show thinking scratchpad"]),
    dom.element("a", { "data-test-id": "browse-web-item-link", href: "https://example.org/source-a" }, ["Source A"]),
    dom.element("a", { "data-test-id": "browse-chip-link", href: "https://example.net/source-b" }, ["Source B"]),
  ]);
  dom.append(dom.doc, report);
  const { S, E } = loadBoth(dom.doc);
  const host = S.getDeepResearchReport(dom.doc);
  assert.equal(host, report);
  const result = E.extractAnswer(host, { sourcesHost: host, includeSourcesPanel: true });
  assert.match(result.markdown, /Arithmetic Sum of 2 \+ 2/);
  assert.match(result.markdown, /The answer is 4\./);
  for (const leaked of ["Share & Export", "Close panel", "Show thinking", "scratchpad"]) {
    assert.equal(result.markdown.includes(leaked), false, `report markdown leaked: ${leaked}`);
  }
  assert.deepEqual(
    plain(result.citations).map((citation) => citation.url),
    ["https://example.org/source-a", "https://example.net/source-b"],
  );
});

test("selectors: parked task resume selection stays scoped and ignores deny/upsell", () => {
  const { doc, element, append } = createDom();
  append(doc, element("gem-segmented-button", {}, [
    element("button", { "aria-pressed": "false" }, ["Chat"]),
    element("button", { "aria-pressed": "true" }, ["Task"]),
  ]));
  const resume = element("button", { "aria-label": "Resume task" });
  const cancel = element("button", { "aria-label": "Cancel task" });
  const upsell = element("button", { "aria-label": "Upgrade to resume" });
  const parked = element("div", { "data-test-id": "task-parked" }, [cancel, upsell, resume]);
  append(doc, parked);
  const S = loadSelectors();
  assert.equal(S.findTaskResumeButton(doc), resume);
  const attention = S.getTaskAttention(doc);
  assert.equal(attention.parked, true);
  assert.equal(attention.resumeButton, resume);

  const outside = createDom();
  outside.append(outside.doc, outside.element("button", { "aria-label": "Resume task" }));
  assert.equal(loadSelectors().findTaskResumeButton(outside.doc), null, "unscoped Resume buttons are ignored");

  resume.disabled = true;
  assert.equal(S.findTaskResumeButton(doc), null, "disabled resume is never returned");
  resume.disabled = false;
  resume.setAttribute("hidden", "true");
  const iconResume = element("button", { "data-test-id": "resume-task" });
  append(parked, iconResume);
  assert.equal(S.findTaskResumeButton(doc), iconResume, "an explicit resume hint inside the parked scope is accepted");
  iconResume.setAttribute("hidden", "true");
  assert.equal(S.findTaskResumeButton(doc), null, "deny and upsell controls are never returned as resume");
});

test("selectors: Create image live overflow controls and strict download labels", () => {
  const { doc, element, append } = createDom();
  const near = element("button", {
    class: "mdc-icon-button",
    "aria-label": "More options",
    "aria-haspopup": "menu",
    jslog: "357040",
  });
  const container = element("div", { class: "image-container" }, [
    element("img", { src: "blob:https://gemini.google.com/x", class: "image loaded", width: "1024", height: "1024" }),
    near,
  ]);
  const bottom = element(
    "button",
    { "aria-label": "Show more options", "aria-haspopup": "true", jslog: "305704" },
    ["Show more options"],
  );
  const single = element("single-image", { class: "generated-image large luminous-layout" }, [container]);
  append(doc, single, bottom);
  const S = loadSelectors();

  assert.equal(S.findMediaMenuButton(container), near);
  assert.equal(S.findMediaMenuButton(single), near);
  assert.equal(S.findMediaMenuButton(doc), near, "near-image More options wins over bottom toolbar");
  assert.equal(S.findMediaDownloadButton(doc), null, "live UI has no direct download button");

  const bottomOnly = createDom();
  const onlyBottom = bottomOnly.element("button", { "aria-label": "Show more options" }, ["Show more options"]);
  bottomOnly.append(bottomOnly.doc, onlyBottom);
  assert.equal(loadSelectors().findMediaMenuButton(bottomOnly.doc), onlyBottom);

  const re = S.MEDIA_DOWNLOAD_MENU_LABEL_RE;
  for (const label of ["Download", "Download image", "Download full size image", "download video", "Download audio"]) {
    assert.equal(re.test(label), true, label);
  }
  for (const label of ["Download app", "Download Gemini", "Upgrade to download", "Download all", "Try Ultra"]) {
    assert.equal(re.test(label), false, label);
  }
  assert.ok(S.SELECTORS.mediaDownloadMenuItem.some((selector) => selector.includes('jslog="185865"')));
  assert.ok(S.SELECTORS.mediaDownloadMenuItem.some((selector) => selector.includes('image-download-button')));
  assert.ok(S.SELECTORS.mediaMenuButton.includes('button[aria-label="More options"]'));
});

test("extract: media controls prefer the live overflow menu and refuse Download app", () => {
  const dom = createDom();
  const { element, append, doc } = dom;
  const near = element("button", {
    class: "mdc-icon-button",
    "aria-label": "More options",
    "aria-haspopup": "menu",
    jslog: "357040",
  });
  const img = element("img", {
    src: "blob:https://gemini.google.com/img-1",
    alt: "generated",
    width: "1024",
    height: "1024",
    class: "image loaded",
  });
  const container = element("div", { class: "image-container" }, [img, near]);
  const single = element("single-image", { class: "generated-image large luminous-layout" }, [container]);
  const host = element("div", { class: "markdown-main-panel" }, [single]);
  append(doc, host);
  const E = loadExtract(doc);

  const result = E.extractAnswer(host, { includeMediaHandles: true });
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].url, "blob:https://gemini.google.com/img-1");
  assert.equal(result.media[0].kind, "image");
  assert.equal(result.media[0].downloadSelector, undefined);
  assert.equal(result.mediaHandles.length, 1);
  assert.equal(result.mediaHandles[0].control.kind, "menu");
  assert.equal(result.mediaHandles[0].control.element, near);
  assert.match(result.mediaHandles[0].control.selector, /More options/);

  // A same-container "Download app" button is never paired with media.
  const appDom = createDom();
  const appNear = appDom.element("button", { "aria-label": "More options", "aria-haspopup": "menu" });
  const appImg = appDom.element("img", {
    src: "blob:https://gemini.google.com/img-2",
    alt: "generated",
    width: "512",
    height: "512",
  });
  const appContainer = appDom.element("div", { class: "image-container" }, [
    appImg,
    appDom.element("button", { "aria-label": "Download app" }, ["Download app"]),
    appNear,
  ]);
  const appHost = appDom.element("div", { class: "markdown-main-panel" }, [
    appDom.element("generated-image", {}, [appContainer]),
  ]);
  appDom.append(appDom.doc, appHost);
  const appResult = loadExtract(appDom.doc).extractAnswer(appHost, { includeMediaHandles: true });
  assert.equal(appResult.mediaHandles[0].control.kind, "menu");
  assert.equal(appResult.mediaHandles[0].control.element, appNear);

  // Only Download app and no safe menu: no control, never the app download.
  const refusedDom = createDom();
  const refusedContainer = refusedDom.element("div", { class: "image-container" }, [
    refusedDom.element("img", {
      src: "blob:https://gemini.google.com/img-3",
      alt: "generated",
      width: "256",
      height: "256",
    }),
    refusedDom.element("button", { "aria-label": "Download app" }, ["Download app"]),
  ]);
  const refusedHost = refusedDom.element("div", { class: "markdown-main-panel" }, [
    refusedDom.element("generated-image", {}, [refusedContainer]),
  ]);
  refusedDom.append(refusedDom.doc, refusedHost);
  const refused = loadExtract(refusedDom.doc).extractAnswer(refusedHost, { includeMediaHandles: true });
  assert.equal(refused.mediaHandles[0].control, null);

  // Legacy strict direct buttons still win when present.
  const legacy = createDom();
  const legacyButton = legacy.element("button", { "aria-label": "Download full size image" });
  const legacyHost = legacy.element("div", { class: "markdown-main-panel" }, [
    legacy.element("figure", {}, [
      legacy.element("img", { src: "https://cdn.example/legacy.png", alt: "legacy", width: "64", height: "64" }),
      legacyButton,
    ]),
  ]);
  legacy.append(legacy.doc, legacyHost);
  const legacyResult = loadExtract(legacy.doc).extractAnswer(legacyHost, { includeMediaHandles: true });
  assert.equal(legacyResult.mediaHandles[0].control.kind, "button");
  assert.equal(legacyResult.mediaHandles[0].control.element, legacyButton);
  assert.equal(legacyResult.media[0].downloadSelector, 'button[aria-label="Download full size image"]');
});
