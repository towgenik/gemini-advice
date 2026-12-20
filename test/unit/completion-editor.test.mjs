// Unit tests for the pure content-script modules:
//   extension/content/completion.js
//   extension/content/editor.js
//
// Both are classic scripts that attach globals, so every test loads the source
// into a fresh `vm` context instead of importing it. No browser, no processes.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");

const COMPLETION_SOURCE = fs.readFileSync(path.join(ROOT, "extension/content/completion.js"), "utf8");
const EDITOR_SOURCE = fs.readFileSync(path.join(ROOT, "extension/content/editor.js"), "utf8");

function loadCompletion(sandbox = {}) {
  const context = vm.createContext({ ...sandbox });
  vm.runInContext(COMPLETION_SOURCE, context, { filename: "completion.js" });
  return context.GeminiAdviceCompletion;
}

function loadEditor(sandbox = {}) {
  const context = vm.createContext({ ...sandbox });
  vm.runInContext(EDITOR_SOURCE, context, { filename: "editor.js" });
  return context.GeminiAdviceEditor;
}

// ---------------------------------------------------------------------------
// completion.js
// ---------------------------------------------------------------------------

function fullEvidence(overrides = {}) {
  return {
    assistantCount: 1,
    answerText: "The answer",
    footerComplete: true,
    toolbarNonEmpty: true,
    settled: true,
    generationSeen: true,
    fingerprint: "fp-1",
    ...overrides,
  };
}

test("completion exports the settle constants and a stable result shape", () => {
  const C = loadCompletion();

  assert.equal(C.VERSION, 1);
  assert.equal(C.DEFAULT_SETTLE_MS, 250);
  assert.equal(C.DEFAULT_HIDDEN_SETTLE_MS, 3000);

  const result = C.evaluateCompletion({});
  assert.deepEqual(
    Object.keys(result).sort(),
    ["complete", "confidence", "fingerprint", "partial", "reasons", "state"],
  );
  assert.equal(result.complete, false);
  assert.equal(result.state, "unknown");
  assert.equal(result.fingerprint, null);
});

test("completion: complete only when every positive condition holds", () => {
  const C = loadCompletion();

  const complete = C.evaluateCompletion(fullEvidence());
  assert.equal(complete.complete, true);
  assert.equal(complete.state, "complete");
  assert.equal(complete.confidence, "high");
  assert.equal(complete.partial, false);
  assert.equal(complete.fingerprint, "fp-1");
  for (const reason of [
    "new_assistant_turn",
    "generation_seen",
    "stop_absent",
    "answer_present",
    "footer_complete",
    "toolbar_non_empty",
    "settled",
    "tab_visible",
  ]) {
    assert.ok(complete.reasons.includes(reason), `expected reason ${reason}`);
  }

  const failing = [
    ["stop control visible", { stopVisible: true }, "streaming"],
    ["footer not complete", { footerComplete: false }, "partial"],
    ["toolbar empty", { toolbarNonEmpty: false }, "partial"],
    ["answer empty", { answerText: "" }, "unknown"],
    ["not settled", { settled: false }, "settling"],
    ["no generation evidence", { answerText: undefined, answerNonEmpty: true, generationSeen: undefined }, "unknown"],
    ["error present", { error: true }, "error"],
    ["stopped marker", { stopped: true }, "stopped"],
    ["hidden tab without final stream", { hidden: true }, "settling"],
  ];
  for (const [label, overrides, state] of failing) {
    const result = C.evaluateCompletion(fullEvidence(overrides));
    assert.equal(result.complete, false, `${label} must not complete`);
    assert.equal(result.state, state, `${label} state`);
  }

  const hiddenFinal = C.evaluateCompletion(fullEvidence({ hidden: true, networkFinal: true }));
  assert.equal(hiddenFinal.complete, true);
  assert.ok(hiddenFinal.reasons.includes("network_final"));
});

test("completion: a prior turn or prior footer is never the current complete turn", () => {
  const C = loadCompletion();

  const priorTurn = C.evaluateCompletion(fullEvidence({
    baseline: { assistantCount: 1, turnId: "turn-1" },
    assistantCount: 1,
    turnId: "turn-1",
  }));
  assert.equal(priorTurn.complete, false);
  assert.equal(priorTurn.state, "unknown");
  assert.ok(priorTurn.reasons.includes("no_new_assistant_turn"));

  // An explicit "new turn" flag never overrides baseline evidence.
  const forcedFlag = C.evaluateCompletion(fullEvidence({
    baseline: { assistantCount: 1, turnId: "turn-1" },
    assistantCount: 1,
    turnId: "turn-1",
    newAssistantTurn: true,
  }));
  assert.equal(forcedFlag.complete, false);
  assert.ok(forcedFlag.reasons.includes("no_new_assistant_turn"));

  const priorFooter = C.evaluateCompletion(fullEvidence({
    baseline: { assistantCount: 1, turnId: "turn-1" },
    assistantCount: 2,
    turnId: "turn-2",
    footerTurnId: "turn-1",
  }));
  assert.equal(priorFooter.complete, false);
  assert.equal(priorFooter.state, "partial");
  assert.ok(priorFooter.reasons.includes("footer_from_prior_turn"));
  assert.ok(priorFooter.reasons.includes("footer_incomplete"));

  const staleFooter = C.evaluateCompletion(fullEvidence({ footerFresh: false }));
  assert.equal(staleFooter.complete, false);
  assert.ok(staleFooter.reasons.includes("footer_from_prior_turn"));
});

test("completion: stop absent but an animated footer is not complete", () => {
  const C = loadCompletion();

  const animated = C.evaluateCompletion(fullEvidence({ footerAnimated: true }));
  assert.equal(animated.complete, false);
  assert.equal(animated.state, "partial");
  assert.ok(animated.reasons.includes("footer_incomplete"));

  const generating = C.evaluateCompletion(fullEvidence({ footerGenerating: true }));
  assert.equal(generating.complete, false);

  const footerNode = {
    nodeType: 1,
    className: "response-footer complete animated",
    getAttribute() { return null; },
  };
  const nodeAnimated = C.evaluateCompletion(fullEvidence({
    footerComplete: undefined,
    footer: footerNode,
  }));
  assert.equal(nodeAnimated.complete, false);
  assert.ok(nodeAnimated.reasons.includes("footer_incomplete"));
});

test("completion: a complete footer with an empty toolbar is partial", () => {
  const C = loadCompletion();

  const result = C.evaluateCompletion(fullEvidence({ toolbarNonEmpty: false }));
  assert.equal(result.complete, false);
  assert.equal(result.state, "partial");
  assert.equal(result.confidence, "low");
  assert.equal(result.partial, true);
  assert.ok(result.reasons.includes("toolbar_empty"));
});

test("completion: a stopped marker wins over a complete footer", () => {
  const C = loadCompletion();

  const result = C.evaluateCompletion(fullEvidence({
    stoppedMarker: "You stopped this response.",
  }));
  assert.equal(result.complete, false);
  assert.equal(result.state, "stopped");
  assert.equal(result.confidence, "none");
  assert.equal(result.partial, true);
  assert.ok(result.reasons.includes("stopped_marker"));

  const fromText = C.evaluateCompletion(fullEvidence({ stoppedText: "generation stopped" }));
  assert.equal(fromText.state, "stopped");

  // A stopped marker is not an error and an error is not a stopped marker.
  const notStopped = C.evaluateCompletion(fullEvidence({ stoppedMarker: "all good" }));
  assert.equal(notStopped.complete, true);
});

test("completion: a hidden tab never completes without a final network stream", () => {
  const C = loadCompletion();

  for (const hidden of [{ hidden: true }, { visibilityState: "hidden" }, { visible: false }]) {
    const result = C.evaluateCompletion(fullEvidence(hidden));
    assert.equal(result.complete, false);
    assert.equal(result.state, "settling");
    assert.ok(result.reasons.includes("tab_hidden"));
  }

  const hiddenWithFinal = C.evaluateCompletion(fullEvidence({ hidden: true, networkStreamFinal: true }));
  assert.equal(hiddenWithFinal.complete, true);
});

test("completion: settle window is 250ms foreground and 3000ms hidden", () => {
  const C = loadCompletion();

  const foreground = (stableForMs) =>
    C.evaluateCompletion(fullEvidence({ settled: undefined, stableForMs }));
  assert.equal(foreground(249).complete, false);
  assert.ok(foreground(249).reasons.includes("settling"));
  assert.equal(foreground(250).complete, true);

  const hidden = (stableForMs) =>
    C.evaluateCompletion(fullEvidence({ settled: undefined, hidden: true, stableForMs, networkFinal: true }));
  assert.equal(hidden(2999).complete, false);
  assert.ok(hidden(2999).reasons.includes("settling"));
  assert.equal(hidden(250).complete, false, "250ms is not enough while hidden");
  assert.equal(hidden(3000).complete, true);

  // Explicit overrides win over the visibility default (per-job settleMs /
  // hiddenSettleMs and the lower-level settleWindow field).
  const overriddenHidden = C.evaluateCompletion(fullEvidence({
    settled: undefined,
    hidden: true,
    networkFinal: true,
    hiddenSettleMs: 500,
    stableForMs: 500,
  }));
  assert.equal(overriddenHidden.complete, true);

  const foregroundOverride = C.evaluateCompletion(fullEvidence({
    settled: undefined,
    settleMs: 600,
    stableForMs: 599,
  }));
  assert.equal(foregroundOverride.complete, false);
  assert.equal(
    C.evaluateCompletion(fullEvidence({ settled: undefined, settleMs: 600, stableForMs: 600 })).complete,
    true,
  );

  const overridden = C.evaluateCompletion(fullEvidence({
    settled: undefined,
    hidden: true,
    networkFinal: true,
    settleWindow: 500,
    stableForMs: 500,
  }));
  assert.equal(overridden.complete, true);
});

test("completion: error signals are detected, benign values are ignored", () => {
  const C = loadCompletion();

  for (const overrides of [
    { error: true },
    { hasError: 1 },
    { errorText: "Something went wrong." },
    { error: "Rate limit reached" },
    { error: { message: "request failed" } },
  ]) {
    const result = C.evaluateCompletion(fullEvidence(overrides));
    assert.equal(result.complete, false);
    assert.equal(result.state, "error");
    assert.equal(result.confidence, "none");
    assert.ok(result.reasons.includes("error_latched"));
  }

  for (const overrides of [
    { error: false },
    { error: "no error" },
    { error: 0 },
    { error: { ok: true } },
  ]) {
    const result = C.evaluateCompletion(fullEvidence(overrides));
    assert.equal(result.state, "complete", JSON.stringify(overrides));
  }
});

test("completion: an error latches across later clean observations", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ now: 0 });

  tracker.observe(0, { answerText: "x", error: true });
  const later = tracker.observe(1200, {
    answerText: "x",
    settled: true,
    footerComplete: true,
    toolbarNonEmpty: true,
  });
  assert.equal(later.state, "error");
  assert.equal(later.complete, false);
  assert.equal(tracker.errorLatched, true);
});

test("completion: text growth latches and never regresses on a shorter snapshot", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ now: 0 });

  const first = tracker.observe(0, { answerText: "abc" });
  assert.ok(first.reasons.includes("generation_seen"));
  assert.equal(tracker.maxTextLen, 3);

  const shorter = tracker.observe(100, { answerText: "a" });
  assert.ok(shorter.reasons.includes("generation_seen"));
  assert.equal(tracker.maxTextLen, 3);
  assert.equal(tracker.textGrew, true);

  const empty = C.createTurnTracker({ now: 0 }).observe(0, { textLen: 0 });
  assert.ok(empty.reasons.includes("generation_unseen"));
});

test("completion: fingerprint stability re-anchors on every mutation", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ now: 0 });
  const observe = (now, fingerprint) => tracker.observe(now, { fingerprint, answerText: "x" });

  observe(0, "a");
  assert.ok(observe(249, "a").reasons.includes("settling"));
  assert.ok(observe(250, "a").reasons.includes("settled"));

  observe(300, "b");
  assert.ok(observe(549, "b").reasons.includes("settling"), "249ms after mutation");
  assert.ok(observe(550, "b").reasons.includes("settled"), "250ms after mutation");
});

test("completion: tracker supports per-job settleMs and hiddenSettleMs overrides", () => {
  const C = loadCompletion();
  const fields = {
    answerText: "x",
    fingerprint: "fp",
    footerComplete: true,
    toolbarNonEmpty: true,
  };

  const visible = C.createTurnTracker({ settleMs: 600, now: 0 });
  visible.observe(0, fields);
  assert.ok(visible.observe(599, fields).reasons.includes("settling"));
  assert.ok(visible.observe(600, fields).reasons.includes("settled"));

  const hidden = C.createTurnTracker({ hidden: true, hiddenSettleMs: 1200, now: 0 });
  hidden.observe(0, { ...fields, networkFinal: true });
  assert.ok(hidden.observe(1199, { ...fields, networkFinal: true }).reasons.includes("settling"));
  const settled = hidden.observe(1200, { ...fields, networkFinal: true });
  assert.ok(settled.reasons.includes("settled"));
  assert.equal(settled.complete, true);
});

test("completion: an explicit response-footer node wins over fallback footer fields", () => {
  const C = loadCompletion();
  const explicitComplete = {
    nodeType: 1,
    className: "response-footer complete",
    getAttribute() { return null; },
  };
  const fallbackNode = {
    nodeType: 1,
    className: "message-actions",
    getAttribute() { return null; },
  };

  // Explicit footer is complete even when a lower-priority fallback field is
  // not complete; and an incomplete explicit footer is not rescued by a
  // later fallback node claiming complete.
  const complete = C.evaluateCompletion(fullEvidence({
    footerComplete: undefined,
    footer: explicitComplete,
    messageFooter: fallbackNode,
    messageActions: { complete: false },
  }));
  assert.equal(complete.complete, true);

  const explicitIncomplete = {
    nodeType: 1,
    className: "response-footer generating",
    getAttribute() { return null; },
  };
  const incomplete = C.evaluateCompletion(fullEvidence({
    footerComplete: undefined,
    footer: fallbackNode,
    responseFooter: explicitIncomplete,
    messageFooter: { nodeType: 1, className: "complete" },
  }));
  assert.equal(incomplete.complete, false);
  assert.ok(incomplete.reasons.includes("footer_incomplete"));

  const dataTestNode = {
    nodeType: 1,
    className: "",
    getAttribute(name) { return name === "data-test-id" ? "response-footer" : null; },
  };
  const byAttr = C.evaluateCompletion(fullEvidence({
    footerComplete: undefined,
    responseFooter: dataTestNode,
    messageFooter: fallbackNode,
  }));
  assert.equal(byAttr.complete, false);
  dataTestNode.className = "complete";
  assert.equal(
    C.evaluateCompletion(fullEvidence({
      footerComplete: undefined,
      responseFooter: dataTestNode,
      messageFooter: fallbackNode,
    })).complete,
    true,
  );

  const tagNode = {
    nodeType: 1,
    className: "complete",
    tagName: "RESPONSE-FOOTER",
    getAttribute() { return null; },
  };
  assert.equal(
    C.evaluateCompletion(fullEvidence({
      footerComplete: undefined,
      messageFooter: fallbackNode,
      footer: tagNode,
    })).complete,
    true,
  );
});

test("completion: tracker uses the hidden settle window while the tab is hidden", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ hidden: true, now: 0 });
  const observe = (now, extra = {}) => tracker.observe(now, { fingerprint: "a", answerText: "x", ...extra });

  observe(0);
  assert.ok(observe(1200).reasons.includes("settling"), "foreground window does not apply");
  assert.ok(observe(2999).reasons.includes("settling"));
  const settled = observe(3000, {
    footerComplete: true,
    toolbarNonEmpty: true,
    networkFinal: true,
  });
  assert.ok(settled.reasons.includes("settled"));
  assert.equal(settled.complete, true);
});

test("completion: createTurnTracker reset starts a clean follow-up turn", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ baseline: { assistantCount: 0 }, now: 0 });

  tracker.observe(0, {
    assistantCount: 1,
    answerText: "first",
    fingerprint: "a",
    footerComplete: true,
    toolbarNonEmpty: true,
  });
  tracker.observe(250, {
    assistantCount: 1,
    answerText: "first",
    fingerprint: "a",
    footerComplete: true,
    toolbarNonEmpty: true,
  });
  assert.equal(tracker.lastEvaluation.complete, true);

  const returned = tracker.reset({ baseline: { assistantCount: 1 }, now: 1300 });
  assert.equal(returned, tracker);
  assert.equal(tracker.baseline.assistantCount, 1);
  assert.equal(tracker.lastEvaluation, null);
  assert.equal(tracker.lastSnapshot, null);
  assert.equal(tracker.observeCount, 0);
  assert.equal(tracker.sawStop, false);
  assert.equal(tracker.textGrew, false);
  assert.equal(tracker.maxTextLen, 0);
  assert.equal(tracker.errorLatched, false);
  assert.equal(tracker.lastFingerprint, null);
  assert.equal(tracker.fingerprintSince, null);

  const followUp = tracker.observe(1300, {
    assistantCount: 2,
    answerText: "second",
    fingerprint: "b",
    footerComplete: true,
    toolbarNonEmpty: true,
    settled: true,
  });
  assert.equal(followUp.complete, true);
  assert.ok(followUp.reasons.includes("new_assistant_turn"));
});

test("completion: reset clears a latched error", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ now: 0 });

  tracker.observe(0, { answerText: "x", error: true });
  assert.equal(tracker.errorLatched, true);

  tracker.reset({ now: 100 });
  assert.equal(tracker.errorLatched, false);

  const clean = tracker.observe(100, {
    answerText: "x",
    settled: true,
    footerComplete: true,
    toolbarNonEmpty: true,
  });
  assert.notEqual(clean.state, "error");
  assert.equal(clean.complete, true);
});

test("completion: observe accepts a snapshot with now and clamps time monotonicity", () => {
  const C = loadCompletion();
  const tracker = C.createTurnTracker({ now: 1000 });

  const result = tracker.observe({ now: 500, fingerprint: "a", answerText: "x" });
  assert.equal(tracker.lastNow, 1000, "time never moves backwards");
  assert.equal(result.complete, false);
});

test("completion: fingerprintTurn is deterministic and changes with answer text", () => {
  const answerNode = { textContent: "Hello world" };
  const host = {
    querySelectorAll(selector) {
      return selector === ".answer" ? [answerNode] : [];
    },
  };

  const C = loadCompletion({
    GeminiAdviceSelectors: { answer: ".answer", thoughts: ".thoughts", media: ["img"] },
  });
  const first = C.fingerprintTurn(host);
  assert.match(first, /^ga1:11:0:0:[0-9a-f]{8}:[0-9a-f]{8}$/);
  assert.equal(C.fingerprintTurn(host), first);

  const changedHost = {
    querySelectorAll(selector) {
      return selector === ".answer" ? [{ textContent: "Hello there" }] : [];
    },
  };
  assert.notEqual(C.fingerprintTurn(changedHost), first);

  assert.equal(C.fingerprintTurn({}), null, "host must query");
  assert.equal(loadCompletion().fingerprintTurn(host), null, "selectors are required");
});

// ---------------------------------------------------------------------------
// editor.js
// ---------------------------------------------------------------------------

// Minimal DOM stubs: just the node fields editor.js reads.

function textNode(data) {
  return { nodeType: 3, data, parentElement: null };
}

function appendChild(parent, child) {
  child.parentElement = parent;
  if (!parent.firstChild) {
    parent.firstChild = child;
  } else {
    let last = parent.firstChild;
    while (last.nextSibling) last = last.nextSibling;
    last.nextSibling = child;
  }
  return child;
}

function element(localName, options = {}) {
  const node = {
    nodeType: 1,
    localName,
    className: options.className ?? "",
    hidden: options.hidden === true,
    parentElement: null,
    firstChild: null,
    nextSibling: null,
    attributes: { ...(options.attributes || {}) },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    closest(selector) {
      let current = this;
      while (current) {
        if (current.localName === selector) return current;
        current = current.parentElement;
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  for (const child of options.children || []) appendChild(node, child);
  return node;
}

function fakeDocument(overrides = {}) {
  const selection = {
    rangesRemoved: 0,
    rangesAdded: 0,
    removeAllRanges() { this.rangesRemoved += 1; },
    addRange() { this.rangesAdded += 1; },
  };
  return {
    nodeType: 9,
    defaultView: {},
    selection,
    getSelection() { return selection; },
    createRange() {
      return { selectedNode: null, selectNodeContents(node) { this.selectedNode = node; } };
    },
    ...overrides,
  };
}

function eventAwareEditor(options = {}) {
  const editor = {
    nodeType: 1,
    localName: options.tag || "textarea",
    value: options.value || "",
    ownerDocument: options.doc || fakeDocument(),
    focused: false,
    selected: false,
    events: [],
    focus() { this.focused = true; },
    select() { this.selected = true; },
    dispatchEvent(event) {
      this.events.push(event);
      if (event.type === "beforeinput") return true;
      if (event.type === "input" && event.inputType === "insertText") {
        this.value = event.data;
        return true;
      }
      if (event.type === "paste" && event.clipboardData) {
        this.value = event.clipboardData.getData("text/plain");
        return true;
      }
      return true;
    },
    querySelectorAll() { return []; },
    getAttribute() { return null; },
  };
  return editor;
}

class FakeInputEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.cancelable = init.cancelable === true;
    this.composed = init.composed === true;
    this.inputType = init.inputType;
    this.data = init.data;
  }
}

class FakeDataTransfer {
  constructor() { this.data = {}; }
  setData(type, value) { this.data[type] = value; }
  getData(type) { return this.data[type] || ""; }
}

class FakeClipboardEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.cancelable = init.cancelable === true;
    this.composed = init.composed === true;
    this.clipboardData = init.clipboardData || null;
  }
}

test("editor: normalizeText canonicalizes line endings, NBSP, zero-width and trailing blank lines", () => {
  const E = loadEditor();

  assert.equal(E.normalizeText(null), "");
  assert.equal(E.normalizeText(undefined), "");
  assert.equal(E.normalizeText(12), "12");
  assert.equal(E.normalizeText("a\r\nb\rc"), "a\nb\nc");
  assert.equal(E.normalizeText("\u00a0x\u200b\ufeff"), " x");
  assert.equal(E.normalizeText("a\n\nb\n \n"), "a\n\nb");
  assert.equal(E.normalizeText("keep  trailing spaces"), "keep  trailing spaces");
});

test("editor: readText serializes blocks, inline text, br and textarea values", () => {
  const E = loadEditor();

  assert.equal(E.readText(null), "");

  const paragraphs = element("div", {
    children: [element("p", { children: [textNode("Hello")] }), element("p", { children: [textNode("World")] })],
  });
  assert.equal(E.readText(paragraphs), "Hello\nWorld");

  const withBreak = element("div", {
    children: [textNode("Line one"), element("br"), textNode("Line two")],
  });
  assert.equal(E.readText(withBreak), "Line one\nLine two");

  const inline = element("div", {
    children: [textNode("Hello"), textNode(" "), textNode("World")],
  });
  assert.equal(E.readText(inline), "Hello World");

  const textarea = { localName: "textarea", value: "a\r\nb" };
  assert.equal(E.readText(textarea), "a\nb");
});

test("editor: readText skips hidden helpers, scripts and pretty-print whitespace but keeps pre", () => {
  const E = loadEditor();

  const hiddenHelpers = element("div", {
    children: [
      element("span", { attributes: { "aria-hidden": "true" }, children: [textNode("secret")] }),
      element("span", { className: "sr-only", children: [textNode("also secret")] }),
      element("span", { attributes: { style: "color: red; display: none" }, children: [textNode("gone")] }),
      textNode("visible"),
    ],
  });
  assert.equal(E.readText(hiddenHelpers), "visible");

  const withScript = element("div", {
    children: [element("script", { children: [textNode("var x = 1;")] }), textNode("Hello")],
  });
  assert.equal(E.readText(withScript), "Hello");

  const prettyPrinted = element("div", {
    children: [
      textNode("\n  "),
      element("p", { children: [textNode("A")] }),
      textNode("\n  "),
      element("p", { children: [textNode("B")] }),
      textNode("\n"),
    ],
  });
  assert.equal(E.readText(prettyPrinted), "A\nB");

  const pre = element("pre", { children: [textNode("  a\n  b")] });
  assert.equal(E.readText(pre), "  a\n  b");

  const hiddenRoot = element("div", { hidden: true, children: [textNode("nope")] });
  assert.equal(E.readText(hiddenRoot), "");
});

test("editor: verifyReadback compares exactly after normalization", () => {
  const E = loadEditor();

  // NBSP becomes a space, the zero-width space is removed (joining b and c).
  const matching = E.verifyReadback({ localName: "textarea", value: "a\u00a0b\u200bc\r\nd" }, "a bc\nd");
  assert.deepEqual({ ...matching }, { ok: true, readback: "a bc\nd", expected: "a bc\nd" });

  const trailing = E.verifyReadback({ localName: "textarea", value: "line\n\n  " }, "line");
  assert.equal(trailing.ok, true);

  const mismatch = E.verifyReadback({ localName: "textarea", value: "one" }, "two");
  assert.deepEqual({ ...mismatch }, { ok: false, readback: "one", expected: "two" });
});

test("editor: insertPrompt refuses a non-empty draft without focusing", () => {
  const E = loadEditor();
  const editor = eventAwareEditor({ value: "draft text" });

  const result = E.insertPrompt(editor, "new prompt");
  assert.equal(result.ok, false);
  assert.equal(result.method, "none");
  assert.equal(result.error, "editor_not_empty");
  assert.equal(result.readback, "draft text");
  assert.equal(result.expected, "new prompt");
  assert.equal(editor.focused, false);
  assert.equal(editor.value, "draft text");
});

test("editor: insertPrompt reports missing editor, empty prompt and already-present text", () => {
  const E = loadEditor();

  const missing = E.insertPrompt(null, "hello");
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "editor_missing");
  assert.equal(missing.readback, "");
  assert.equal(missing.expected, "hello");

  const empty = E.insertPrompt(eventAwareEditor({ value: "" }), "");
  assert.equal(empty.ok, false);
  assert.equal(empty.error, "empty_prompt");

  const presentEditor = eventAwareEditor({ value: "same prompt" });
  const present = E.insertPrompt(presentEditor, "same prompt");
  assert.deepEqual({ ...present }, {
    ok: true,
    method: "already_present",
    readback: "same prompt",
    expected: "same prompt",
  });
  assert.equal(presentEditor.focused, false);
});

test("editor: insertPrompt reports selection_failed when no reliable range exists", () => {
  const E = loadEditor();

  const textarea = eventAwareEditor({ value: "" });
  textarea.select = () => { throw new Error("selection refused"); };
  const noSelect = E.insertPrompt(textarea, "hello");
  assert.equal(noSelect.ok, false);
  assert.equal(noSelect.error, "selection_failed");

  const contenteditable = eventAwareEditor({
    tag: "div",
    doc: fakeDocument({ getSelection: undefined, createRange: undefined }),
  });
  const noRange = E.insertPrompt(contenteditable, "hello");
  assert.equal(noRange.ok, false);
  assert.equal(noRange.error, "selection_failed");
});

test("editor: insertPrompt uses execCommand first when it succeeds", () => {
  const E = loadEditor();
  const doc = fakeDocument();
  const editor = eventAwareEditor({ value: "", doc });
  const commands = [];
  doc.execCommand = (command, ui, value) => {
    commands.push([command, ui, value]);
    editor.value = value;
    return true;
  };

  const result = E.insertPrompt(editor, "hello world");
  assert.equal(result.ok, true);
  assert.equal(result.method, "execCommand");
  assert.equal(result.readback, "hello world");
  assert.equal(editor.focused, true);
  assert.equal(editor.selected, true);
  assert.deepEqual(commands, [["insertText", false, "hello world"]]);
});

test("editor: insertPrompt falls back to input events when execCommand does not", () => {
  const E = loadEditor();
  const doc = fakeDocument({ defaultView: { InputEvent: FakeInputEvent } });
  const editor = eventAwareEditor({ value: "", doc });

  const result = E.insertPrompt(editor, "typed via event");
  assert.equal(result.ok, true);
  assert.equal(result.method, "inputEvent");
  assert.equal(result.readback, "typed via event");
  assert.deepEqual(editor.events.map((event) => event.type), ["beforeinput", "input"]);
  assert.equal(editor.events[1].data, "typed via event");
});

test("editor: insertPrompt falls back to paste when input events are unavailable", () => {
  const E = loadEditor();
  const doc = fakeDocument({
    defaultView: { DataTransfer: FakeDataTransfer, ClipboardEvent: FakeClipboardEvent },
  });
  const editor = eventAwareEditor({ value: "", doc });

  const result = E.insertPrompt(editor, "pasted text");
  assert.equal(result.ok, true);
  assert.equal(result.method, "paste");
  assert.equal(result.readback, "pasted text");
  assert.deepEqual(editor.events.map((event) => event.type), ["paste"]);
  assert.equal(editor.events[0].clipboardData.getData("text/plain"), "pasted text");
});

test("editor: insertPrompt reports readback_mismatch when the editor changed to wrong text", () => {
  const E = loadEditor();
  const doc = fakeDocument();
  const editor = eventAwareEditor({ value: "", doc });
  doc.execCommand = () => {
    editor.value = "wrong text";
    return true;
  };

  const result = E.insertPrompt(editor, "wanted text");
  assert.equal(result.ok, false);
  assert.equal(result.method, "none");
  assert.equal(result.error, "readback_mismatch");
  assert.equal(result.readback, "wrong text");
  assert.equal(result.expected, "wanted text");
});

test("editor: insertPrompt reports main_world_required when nothing changes", () => {
  const E = loadEditor();
  const doc = fakeDocument();
  const editor = eventAwareEditor({ value: "", doc });
  doc.execCommand = () => false;

  const result = E.insertPrompt(editor, "wanted text");
  assert.equal(result.ok, false);
  assert.equal(result.error, "main_world_required");
  assert.equal(result.readback, "");
});

test("editor: insertPrompt overwrites only with allowOverwrite", () => {
  const E = loadEditor();
  const doc = fakeDocument();
  const editor = eventAwareEditor({ value: "old draft", doc });
  doc.execCommand = (command, ui, value) => {
    editor.value = value;
    return true;
  };

  const refused = E.insertPrompt(editor, "new text");
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "editor_not_empty");

  const overwritten = E.insertPrompt(editor, "new text", { allowOverwrite: true });
  assert.equal(overwritten.ok, true);
  assert.equal(overwritten.method, "execCommand");
  assert.equal(overwritten.readback, "new text");
});

test("editor: clickSend clicks exactly one enabled, connected control once", () => {
  const E = loadEditor();

  function sendControl(overrides = {}) {
    return {
      nodeType: 1,
      isConnected: true,
      disabled: false,
      clicks: 0,
      click() { this.clicks += 1; },
      getAttribute() { return null; },
      querySelectorAll() { return []; },
      ...overrides,
    };
  }

  const enabled = sendControl();
  assert.equal(E.clickSend(enabled), true);
  assert.equal(enabled.clicks, 1);

  const disabled = sendControl({ disabled: true });
  assert.equal(E.clickSend(disabled), false);
  assert.equal(disabled.clicks, 0);

  const ariaDisabled = sendControl({ getAttribute: (name) => (name === "aria-disabled" ? "true" : null) });
  assert.equal(E.clickSend(ariaDisabled), false);
  assert.equal(ariaDisabled.clicks, 0);

  const detached = sendControl({ isConnected: false });
  assert.equal(E.clickSend(detached), false);
  assert.equal(detached.clicks, 0);

  const throwing = sendControl({ click() { throw new Error("nope"); } });
  assert.equal(E.clickSend(throwing), false);

  assert.equal(E.clickSend(null), false);
});

test("editor: readAttachmentChip reads a chip element and finds one through selectors", () => {
  const E = loadEditor();

  const removeButton = { nodeType: 1 };
  const chip = {
    nodeType: 1,
    isConnected: true,
    textContent: "  report.pdf ",
    getAttribute(name) {
      if (name === "title") return "Report PDF";
      if (name === "data-filename") return "report.pdf";
      return null;
    },
    querySelector(selector) {
      return selector.includes("remove") ? removeButton : null;
    },
    querySelectorAll() { return []; },
  };

  const direct = E.readAttachmentChip(chip);
  assert.equal(direct.element, chip);
  assert.equal(direct.label, "Report PDF");
  assert.equal(direct.text, "report.pdf");
  assert.equal(direct.filename, "report.pdf");
  assert.equal(direct.removable, true);

  const plainChip = {
    ...chip,
    textContent: "notes.txt",
    getAttribute: () => null,
    querySelector: () => null,
  };
  const plain = E.readAttachmentChip(plainChip);
  assert.equal(plain.label, "notes.txt");
  assert.equal(plain.filename, null);
  assert.equal(plain.removable, false);

  const doc = fakeDocument({
    querySelectorAll(selector) {
      return selector === ".chip" ? [chip] : [];
    },
  });
  const found = E.readAttachmentChip(doc, { attachmentChip: ".chip" });
  assert.equal(found.element, chip);

  const emptyDoc = fakeDocument({ querySelectorAll: () => [] });
  assert.equal(E.readAttachmentChip(emptyDoc, { attachmentChip: ".chip" }), null);
});

test("editor: findEditor resolves an editable target and rejects hidden matches", () => {
  const E = loadEditor();

  const editable = {
    nodeType: 1,
    localName: "div",
    isConnected: true,
    parentElement: null,
    isContentEditable: true,
    getAttribute(name) { return name === "contenteditable" ? "true" : null; },
    querySelectorAll() { return []; },
  };
  const doc = fakeDocument({
    querySelectorAll(selector) {
      return selector === "#prompt" ? [editable] : [];
    },
  });

  assert.equal(E.findEditor(doc, { editor: "#prompt" }), editable);

  const hiddenEditable = {
    ...editable,
    getAttribute(name) {
      if (name === "contenteditable") return "true";
      if (name === "aria-hidden") return "true";
      return null;
    },
  };
  const hiddenDoc = fakeDocument({
    querySelectorAll(selector) {
      return selector === "#prompt" ? [hiddenEditable] : [];
    },
  });
  assert.equal(E.findEditor(hiddenDoc, { editor: "#prompt" }), null);
});
