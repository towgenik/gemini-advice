// Unit tests for the media-capture planner and the tool/approval plumbing that
// does not need a browser:
//   extension/lib/media.js          (pure path policy, URL allowlist, magic
//                                    sniffing and the capture state machine)
//   extension/lib/protocol.js       (media/approval sanitization through
//                                    createResultEnvelope)
//   extension/lib/jobs.js           (approval reducer semantics, parked guard)
//   extension/offscreen.js          (BLOBS document message handling, loaded in
//                                    a vm with fake runtime/URL/Image/crypto)
//   extension/content/gemini-isolated.js
//                                   (pure helpers plus the GA_APPROVE click
//                                    policy driven through a fake selectors API)
//
// No browser, no network, no timers that actually elapse: the capture machine
// gets an injected clock and the driver gets recorded timer functions.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  MEDIA_LIMITS,
  sanitizePathSegment,
  mimeKind,
  isAllowedBlobMime,
  extensionForMime,
  mediaRelativePath,
  isAllowedMediaUrl,
  sniffMediaBytes,
  createMediaCapture,
} from "../../extension/lib/media.js";

import { createResultEnvelope } from "../../extension/lib/protocol.js";

import { createInitialJob, reduceJob, DEFAULT_BUDGETS } from "../../extension/lib/jobs.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const MEDIA_SOURCE = fs.readFileSync(path.join(ROOT, "extension/lib/media.js"), "utf8");
const OFFSCREEN_SOURCE = fs.readFileSync(path.join(ROOT, "extension/offscreen.js"), "utf8");
const ISOLATED_SOURCE = fs.readFileSync(path.join(ROOT, "extension/content/gemini-isolated.js"), "utf8");

const GEMINI_ORIGIN = "https://gemini.google.com";
const IMAGE_URL = "https://lh3.googleusercontent.com/generated/one.png";
const VIDEO_URL = "https://lh3.googleusercontent.com/generated/two.mp4";
const AUDIO_URL = "https://lh3.googleusercontent.com/generated/three.mp3";

function fakeClock(start = 1_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
  };
}

function base64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function ascii(text) {
  return Array.from(text, (character) => character.charCodeAt(0));
}

// vm-loaded classic scripts create objects in another realm; JSON round-trip
// them back into this realm before a strict deep comparison.
function plain(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// media.js - path policy
// ---------------------------------------------------------------------------

test("media path: sanitizer keeps one safe segment", () => {
  assert.equal(sanitizePathSegment("../../etc/passwd"), "etc-passwd");
  assert.equal(sanitizePathSegment("a/b\\c"), "a-b-c");
  assert.equal(sanitizePathSegment(".."), "media");
  assert.equal(sanitizePathSegment("."), "media");
  assert.equal(sanitizePathSegment(""), "media");
  assert.equal(sanitizePathSegment(null), "media");
  assert.equal(sanitizePathSegment(undefined), "media");
  assert.equal(sanitizePathSegment(12345), "12345");
  assert.equal(sanitizePathSegment("--__--"), "media");
  assert.equal(sanitizePathSegment("CON"), "_CON");
  assert.equal(sanitizePathSegment("con"), "_con");
  assert.equal(sanitizePathSegment("COM1"), "_COM1");
  assert.equal(sanitizePathSegment("LPT9"), "_LPT9");
  assert.equal(sanitizePathSegment("CON-file"), "CON-file", "only the exact reserved name is rewritten");
  assert.equal(sanitizePathSegment("hello\u0000world\n"), "hello-world");
  assert.equal(sanitizePathSegment("  spaced  out  "), "spaced-out");
  assert.equal(sanitizePathSegment("x".repeat(100)).length, 48);
  assert.equal(sanitizePathSegment("x".repeat(47) + "-y"), "x".repeat(47), "no trailing dash after a cut");
  assert.equal(sanitizePathSegment("", { fallback: "slot" }), "slot");
  for (const value of ["../../x", "a b", "\u0000", "é", "CON"]) {
    assert.match(sanitizePathSegment(value), /^[A-Za-z0-9_-]+$/);
  }
});

test("media limits are frozen shared constants", () => {
  assert.equal(Object.isFrozen(MEDIA_LIMITS), true);
  assert.equal(Object.isFrozen(MEDIA_LIMITS.MAX_BLOB_BYTES), true);
  assert.equal(Object.isFrozen(MEDIA_LIMITS.TIMEOUT_MS), true);
  assert.equal(MEDIA_LIMITS.ROOT, "gemini-advice");
  assert.equal(MEDIA_LIMITS.MAX_ITEMS, 8);
  assert.equal(MEDIA_LIMITS.MAX_URL_LENGTH, 4096);
  assert.ok(MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_JOB >= MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_ITEM);
  assert.ok(MEDIA_LIMITS.MAX_BLOB_BYTES_PER_JOB >= MEDIA_LIMITS.MAX_BLOB_BYTES.image);
  assert.ok(MEDIA_LIMITS.TIMEOUT_MS.hard >= MEDIA_LIMITS.TIMEOUT_MS.video);
});

test("media path: MIME family, blob allowlist and extension", () => {
  assert.equal(mimeKind("image/png"), "image");
  assert.equal(mimeKind("video/mp4"), "video");
  assert.equal(mimeKind("audio/mpeg"), "audio");
  assert.equal(mimeKind("IMAGE/PNG; charset=binary"), "image");
  assert.equal(mimeKind("text/html"), null);
  assert.equal(mimeKind(""), null);
  assert.equal(mimeKind(undefined), null);

  assert.equal(isAllowedBlobMime("image/png"), true);
  assert.equal(isAllowedBlobMime("video/webm"), true);
  assert.equal(isAllowedBlobMime("audio/webm"), true);
  assert.equal(isAllowedBlobMime("text/html"), false);
  assert.equal(isAllowedBlobMime("application/pdf"), false);
  assert.equal(isAllowedBlobMime(undefined), false);

  assert.equal(extensionForMime("image/png"), "png");
  assert.equal(extensionForMime("image/jpeg"), "jpg");
  assert.equal(extensionForMime("video/mp4"), "mp4");
  assert.equal(extensionForMime("audio/mpeg"), "mp3");
  assert.equal(extensionForMime("audio/x-wav"), "wav");
  assert.equal(extensionForMime("application/octet-stream", "https://x/y.WEBP?z=1"), "webp");
  assert.equal(extensionForMime("application/octet-stream", "https://x/y.exe"), "bin");
  assert.equal(extensionForMime("application/octet-stream", "https://x/y"), "bin");
  assert.equal(extensionForMime("application/octet-stream"), "bin");
});

test("media path: fixed root, sanitized job, padded index and bounded length", () => {
  const relative = mediaRelativePath({ jobId: "../../evil job", index: 3, kind: "image", mime: "image/png" });
  assert.equal(relative, "gemini-advice/evil-job/03-image.png");
  assert.ok(relative.startsWith("gemini-advice/"));
  assert.ok(!relative.includes(".."));
  assert.ok(!relative.startsWith("/"));

  assert.equal(
    mediaRelativePath({ jobId: "gj_1", index: 0, kind: "file", mime: "application/octet-stream" }),
    "gemini-advice/gj_1/00-file.bin",
  );
  assert.equal(
    mediaRelativePath({ jobId: "", index: Number.NaN, kind: "unknown", mime: "" }),
    "gemini-advice/job/00-file.bin",
  );
  assert.equal(
    mediaRelativePath({ jobId: "gj_1", index: -5, kind: "audio", mime: "audio/ogg" }),
    "gemini-advice/gj_1/00-audio.ogg",
  );
  assert.equal(
    mediaRelativePath({ jobId: "gj_1", index: 12, kind: "video", mime: "video/mp4" }),
    "gemini-advice/gj_1/12-video.mp4",
  );
  const long = mediaRelativePath({ jobId: "j".repeat(5000), index: 0, kind: "video", mime: "video/mp4" });
  assert.ok(long.length <= MEDIA_LIMITS.MAX_PATH_LENGTH);
  assert.ok(long.startsWith("gemini-advice/"));
});

// ---------------------------------------------------------------------------
// media.js - URL allowlist
// ---------------------------------------------------------------------------

test("media URL allowlist accepts only Gemini and its media hosts", () => {
  const accepted = [
    "https://gemini.google.com/app",
    "https://gemini.google.com/app/abc123",
    "https://lh3.googleusercontent.com/generated/x.png",
    "https://googleusercontent.com/x",
    "https://contribution.usercontent.google.com/download?c=1",
    "https://a.b.googleusercontent.com/deep/path",
    "blob:https://gemini.google.com/8f4a-uuid",
    "blob:https://gemini.google.com:443/uuid",
  ];
  for (const url of accepted) assert.equal(isAllowedMediaUrl(url), true, url);

  const rejected = [
    "http://gemini.google.com/app",
    "http://lh3.googleusercontent.com/x.png",
    "data:image/png;base64,AAAA",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "chrome-extension://abcdef/x.png",
    "chrome://settings",
    "ftp://gemini.google.com/x",
    "https://evil.example/x.png",
    "https://evil-googleusercontent.com/x.png",
    "https://googleusercontent.com.evil.example/x.png",
    "https://lh3.googleusercontent.com.evil.example/x.png",
    "https://user:pass@gemini.google.com/x",
    "https://user@gemini.google.com/x",
    "https://gemini.google.com:8443/x",
    "blob:https://evil.example/uuid",
    "blob:http://gemini.google.com/uuid",
    "blob:null/uuid",
    "blob:",
    " https://gemini.google.com/app",
    "https://gemini.google.com/app\u0000",
    "https://gemini.google.com/a\\b",
    "https://gemini.google.com/" + "a".repeat(MEDIA_LIMITS.MAX_URL_LENGTH),
    "",
    null,
    undefined,
    42,
  ];
  for (const url of rejected) assert.equal(isAllowedMediaUrl(url), false, String(url));

  assert.equal(
    isAllowedMediaUrl("blob:https://example.test/uuid", { geminiOrigin: "https://example.test" }),
    true,
  );
  assert.equal(
    isAllowedMediaUrl("blob:https://gemini.google.com/uuid", { geminiOrigin: "https://example.test" }),
    false,
  );
  assert.equal(isAllowedMediaUrl("https://example.test/x", { geminiOrigin: "not a url" }), false);
});

// ---------------------------------------------------------------------------
// media.js - magic bytes
// ---------------------------------------------------------------------------

test("media sniffing identifies real media and never labels text as media", () => {
  const cases = [
    [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0], "image/png", "png"],
    [[0xff, 0xd8, 0xff, 0xe0, 0, 0], "image/jpeg", "jpg"],
    [[...ascii("GIF87a"), 0], "image/gif", "gif"],
    [[...ascii("GIF89a"), 0], "image/gif", "gif"],
    [[...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")], "image/webp", "webp"],
    [[...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVE")], "audio/wav", "wav"],
    [[...ascii("OggS"), 0, 0, 0, 0], "audio/ogg", "ogg"],
    [[0x1a, 0x45, 0xdf, 0xa3, 0, 0], "video/webm", "webm"],
    [[0x49, 0x44, 0x33, 0x03, 0, 0], "audio/mpeg", "mp3"],
    [[0xff, 0xfb, 0x90, 0x64], "audio/mpeg", "mp3"],
    [[0, 0, 0, 0x18, ...ascii("ftypavif")], "image/avif", "avif"],
    [[0, 0, 0, 0x18, ...ascii("ftypavis")], "image/avif", "avif"],
    [[0, 0, 0, 0x18, ...ascii("ftypM4A ")], "audio/mp4", "m4a"],
    [[0, 0, 0, 0x18, ...ascii("ftypisom")], "video/mp4", "mp4"],
  ];
  for (const [bytes, mime, ext] of cases) {
    assert.deepEqual(sniffMediaBytes(bytes), { mime, ext }, `${mime} ${ext}`);
  }

  assert.deepEqual(sniffMediaBytes(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), {
    mime: "image/png",
    ext: "png",
  });
  const buffer = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]).buffer;
  assert.deepEqual(sniffMediaBytes(buffer), { mime: "image/jpeg", ext: "jpg" });
  assert.deepEqual(sniffMediaBytes(new DataView(buffer)), { mime: "image/jpeg", ext: "jpg" });
  assert.deepEqual(sniffMediaBytes(Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0])), {
    mime: "video/webm",
    ext: "webm",
  });

  for (const bad of [
    ascii("hello world"),
    ascii("<!DOCTYPE html><html></html>"),
    [0x89, 0x50, 0x4e],
    [],
    null,
    undefined,
    "GIF89a",
    { length: 8 },
  ]) {
    assert.equal(sniffMediaBytes(bad), null, String(bad));
  }
});

// ---------------------------------------------------------------------------
// media.js - capture session state machine (injected clock)
// ---------------------------------------------------------------------------

test("media capture: prepare validates, dedupes, caps and expires", () => {
  const clock = fakeClock();
  const capture = createMediaCapture({ now: clock.now });

  assert.deepEqual(capture.prepare({}), { ok: false, error: "bad_token" });
  assert.deepEqual(capture.prepare({ token: "t1", slots: [] }), { ok: false, error: "bad_slots" });
  assert.deepEqual(capture.prepare({ token: "t1", slots: [null, 42] }), { ok: false, error: "bad_slots" });

  const prepared = capture.prepare({
    token: "t1",
    jobId: "gj_1",
    tabId: 7,
    slots: [
      { i: 0, url: IMAGE_URL, kind: "image", mode: "download", mime: "image/png" },
      { i: 1, url: IMAGE_URL, kind: "image", mode: "download" }, // duplicate kind+url
      { i: 1, url: VIDEO_URL, kind: "video", mode: "blob" }, // duplicate i
      { i: 2, url: AUDIO_URL, mime: "audio/mpeg", mode: "weird" }, // kind from mime, mode -> skip
    ],
  });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.token, "t1");
  assert.deepEqual(prepared.slots, [
    { i: 0, mode: "download" },
    { i: 1, mode: "blob" },
    { i: 2, mode: "skip" },
  ]);
  assert.equal(capture.prepare({ token: "t2", slots: [{ url: IMAGE_URL }] }).error, "capture_busy");

  const snapshot = capture.snapshot();
  assert.equal(snapshot.token, "t1");
  assert.equal(snapshot.tabId, 7);
  assert.equal(snapshot.slots.length, 3);
  assert.equal(snapshot.slots[2].terminal, true);
  assert.equal(snapshot.slots[2].flag, "media_unavailable");

  const outcome = capture.outcome();
  assert.equal(outcome.pending, true, "the two download slots are still pending");
  assert.equal(outcome.media.length, 3);
  assert.equal(outcome.media[2].ok, false);
  assert.equal(outcome.media[2].flag, "media_unavailable");

  clock.advance(MEDIA_LIMITS.TIMEOUT_MS.hard + 1);
  const next = capture.prepare({ token: "t2", slots: [{ i: 0, url: VIDEO_URL, kind: "video", mode: "download" }] });
  assert.equal(next.ok, true, "an expired session is discarded");
  assert.equal(next.token, "t2");
});

test("media capture: prepare caps slots at MAX_ITEMS and defaults the deadline", () => {
  const clock = fakeClock(5000);
  const capture = createMediaCapture({ now: clock.now });
  const slots = [];
  for (let index = 0; index < 20; index += 1) {
    slots.push({ i: index, url: `https://lh3.googleusercontent.com/x/${index}.png`, kind: "image", mode: "download" });
  }
  const prepared = capture.prepare({ token: "t", slots });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.slots.length, MEDIA_LIMITS.MAX_ITEMS);
  assert.equal(prepared.deadlineAt, 5000 + MEDIA_LIMITS.TIMEOUT_MS.hard);

  const explicit = capture.prepare({ token: "t2", deadlineAt: 25_000, slots: [{ url: IMAGE_URL, mode: "download" }] });
  assert.equal(explicit.ok, false, "the first session is still active");
  clock.advance(MEDIA_LIMITS.TIMEOUT_MS.hard + 1);
  const second = capture.prepare({ token: "t2", deadlineAt: 200_000, slots: [{ url: IMAGE_URL, mode: "download" }] });
  assert.equal(second.ok, true);
  assert.equal(second.deadlineAt, 200_000);
});

test("media capture: claim is synchronous and never reroutes a foreign download", () => {
  const clock = fakeClock();
  const capture = createMediaCapture({ now: clock.now });
  assert.deepEqual(capture.claim({ id: 1, url: IMAGE_URL }), { claimed: false }, "no session");

  capture.prepare({
    token: "t",
    jobId: "gj_1",
    slots: [
      { i: 0, url: IMAGE_URL, kind: "image", mime: "image/png", mode: "download" },
      { i: 1, url: VIDEO_URL, kind: "video", mime: "video/mp4", mode: "download" },
    ],
  });

  const foreign = [
    { id: 1, url: IMAGE_URL, byExtensionId: "other-extension" },
    { id: 1, url: IMAGE_URL, byExtensionId: ["other-extension"] },
    { id: 1, url: IMAGE_URL, incognito: true },
    { id: 1, url: IMAGE_URL, danger: "dangerous" },
    { id: 1, url: IMAGE_URL, danger: "uncommon" },
    { id: 1, url: "https://evil.example/x.png" },
    { id: 1, url: "data:image/png;base64,AAAA" },
    { id: 1, url: "file:///tmp/x.png" },
  ];
  for (const item of foreign) assert.deepEqual(capture.claim(item), { claimed: false }, JSON.stringify(item));

  const exact = capture.claim({ id: 10, url: IMAGE_URL, byExtensionId: [], danger: "safe" });
  assert.equal(exact.claimed, true, "an empty byExtensionId list is not a foreign extension download");
  assert.equal(exact.slot.i, 0);
  assert.equal(exact.suggestion.conflictAction, "uniquify");
  assert.equal(exact.suggestion.filename, "gemini-advice/gj_1/00-image.png");

  assert.deepEqual(capture.claim({ id: 10, url: IMAGE_URL, danger: "safe" }), { claimed: false }, "no double claim");
  assert.deepEqual(
    capture.claim({ id: 12, url: IMAGE_URL, danger: "safe" }),
    { claimed: false },
    "a second download of the same URL passes through when no referrer identifies it",
  );

  assert.deepEqual(
    capture.claim({ id: 13, url: "https://lh3.googleusercontent.com/other.png", referrer: "https://evil.example/" }),
    { claimed: false },
    "non-Gemini referrer never claims",
  );

  const byReferrer = capture.claim({
    id: 14,
    url: "https://lh3.googleusercontent.com/other.png",
    referrer: "https://gemini.google.com/app/abc",
    mime: "video/mp4",
    danger: "accepted",
  });
  assert.equal(byReferrer.claimed, true);
  assert.equal(byReferrer.slot.i, 1);

  const stillBusy = capture.prepare({
    token: "t2",
    slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "download" }],
  });
  assert.equal(stillBusy.ok, false, "still busy with the first session");

  clock.advance(MEDIA_LIMITS.TIMEOUT_MS.hard + 1);
  assert.equal(capture.prepare({ token: "t3", slots: [{ url: IMAGE_URL, mode: "download" }] }).ok, true);
  clock.advance(MEDIA_LIMITS.TIMEOUT_MS.hard + 1);
  assert.deepEqual(capture.claim({ id: 20, url: IMAGE_URL, danger: "safe" }), { claimed: false }, "expired session");
});

test("media capture: ambiguous referrer fallback claims nothing", () => {
  const capture = createMediaCapture({ now: () => 1000 });
  capture.prepare({
    token: "t",
    slots: [
      { i: 0, url: IMAGE_URL, kind: "image", mode: "download" },
      { i: 1, url: "https://lh3.googleusercontent.com/two.png", kind: "image", mode: "download" },
    ],
  });
  assert.deepEqual(
    capture.claim({
      id: 1,
      url: "https://lh3.googleusercontent.com/unknown.png",
      referrer: "https://gemini.google.com/app",
      mime: "image/png",
      danger: "safe",
    }),
    { claimed: false },
    "two compatible image slots are ambiguous",
  );
  assert.deepEqual(
    capture.claim({
      id: 2,
      url: "https://lh3.googleusercontent.com/unknown.png",
      referrer: "https://gemini.google.com/app",
      danger: "safe",
    }),
    { claimed: false },
    "unknown MIME with two slots is ambiguous",
  );
});

test("media capture: deltas, metadata, limits and terminals", () => {
  const capture = createMediaCapture({ now: () => 1000 });
  capture.prepare({
    token: "t",
    jobId: "gj_1",
    slots: [
      { i: 0, url: IMAGE_URL, kind: "image", mime: "image/png", mode: "download" },
      { i: 1, url: VIDEO_URL, kind: "video", mime: "video/mp4", mode: "download" },
      { i: 2, url: AUDIO_URL, kind: "audio", mime: "audio/mpeg", mode: "download" },
    ],
  });
  assert.equal(capture.trackDownload(0, 10), true);
  assert.equal(capture.trackDownload(1, 11), true);
  assert.equal(capture.trackDownload(2, 12), true);
  assert.equal(capture.trackDownload(99, 13), false);

  assert.deepEqual(capture.noteDelta({ id: 10, state: "complete" }), {
    needsMetadata: [10],
    overLimit: [],
    interrupted: [],
  });
  assert.deepEqual(capture.noteDelta({ id: 11, state: { current: "interrupted" } }), {
    needsMetadata: [],
    overLimit: [],
    interrupted: [11],
  });
  assert.deepEqual(capture.noteDelta({ id: 999, state: "complete" }), {
    needsMetadata: [],
    overLimit: [],
    interrupted: [],
  });
  assert.deepEqual(capture.noteDelta(null), { needsMetadata: [], overLimit: [], interrupted: [] });

  assert.deepEqual(capture.noteDelta({ id: 12, fileSize: MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_ITEM + 1 }), {
    needsMetadata: [],
    overLimit: [12],
    interrupted: [],
  });

  // Fill the per-job cap with accepted metadata, then a delta over the
  // remaining budget must be reported even though the item is under its own cap.
  const perItem = 100 * 1024 * 1024;
  const acceptedOne = capture.noteMetadata(10, {
    finalUrl: IMAGE_URL,
    fileSize: perItem,
    filename: "gemini-advice/gj_1/00-image.png",
    mime: "image/png",
  });
  assert.equal(acceptedOne.accepted, true);
  const acceptedTwo = capture.noteMetadata(11, {
    finalUrl: VIDEO_URL,
    fileSize: perItem,
    filename: "gemini-advice/gj_1/01-video.mp4",
    mime: "video/mp4",
  });
  assert.equal(acceptedTwo.accepted, true);
  const over = capture.noteDelta({ id: 12, fileSize: MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_JOB - 2 * perItem + 1 });
  assert.deepEqual(over.overLimit, [12]);

  const other = createMediaCapture({ now: () => 1000 });
  other.prepare({ token: "u", slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "download" }] });
  other.trackDownload(0, 30);
  assert.equal(
    other.noteMetadata(30, {
      finalUrl: "https://evil.example/x.png",
      fileSize: 10,
      filename: "gemini-advice/j/00-image.png",
    }).flag,
    "media_host_rejected",
  );

  const blobSession = createMediaCapture({ now: () => 1000 });
  blobSession.prepare({ token: "v", slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "blob" }] });
  blobSession.trackDownload(0, 31);
  const ownBlob = "blob:chrome-extension://abcdef/1";
  const blobOk = blobSession.noteMetadata(
    31,
    { finalUrl: ownBlob, fileSize: 12, filename: "gemini-advice/j/00-image.png", mime: "image/png" },
    { allowedBlobUrl: ownBlob },
  );
  assert.equal(blobOk.accepted, true);
  const blobWrong = createMediaCapture({ now: () => 1000 });
  blobWrong.prepare({ token: "w", slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "blob" }] });
  blobWrong.trackDownload(0, 32);
  assert.equal(
    blobWrong.noteMetadata(
      32,
      { finalUrl: "blob:chrome-extension://other/9", fileSize: 12, filename: "gemini-advice/j/00-image.png" },
      { allowedBlobUrl: ownBlob },
    ).remove,
    true,
    "only the exact object URL this worker made is accepted",
  );

  const blocked = createMediaCapture({ now: () => 1000 });
  blocked.prepare({ token: "x", slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "download" }] });
  blocked.trackDownload(0, 40);
  assert.deepEqual(
    blocked.noteMetadata(40, { finalUrl: IMAGE_URL, danger: "dangerous", fileSize: 1, filename: "gemini-advice/j/00-image.png" }),
    { accepted: false, flag: "media_download_blocked", remove: false },
  );
  assert.deepEqual(
    blocked.noteMetadata(40, { finalUrl: IMAGE_URL, exists: false, fileSize: 1, filename: "gemini-advice/j/00-image.png" }),
    { accepted: false, flag: "media_download_blocked", remove: false },
  );
  assert.deepEqual(
    blocked.noteMetadata(40, { finalUrl: IMAGE_URL, fileSize: MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_ITEM + 1, filename: "gemini-advice/j/00-image.png" }),
    { accepted: false, flag: "media_too_large", remove: true },
  );
  assert.deepEqual(
    blocked.noteMetadata(40, { finalUrl: IMAGE_URL, fileSize: 1 }),
    { accepted: false, flag: "media_download_failed" },
  );

  const okMeta = blocked.noteMetadata(40, {
    finalUrl: IMAGE_URL,
    fileSize: 1234,
    filename: "gemini-advice/j/00-image.png",
    mime: "image/png",
  });
  assert.deepEqual(okMeta, { accepted: true, path: "gemini-advice/j/00-image.png", mime: "image/png", bytes: 1234 });
  assert.deepEqual(
    blocked.noteMetadata(40, { finalUrl: IMAGE_URL, fileSize: 1, filename: "gemini-advice/j/00-image.png" }),
    { accepted: false },
    "a terminal slot is never accepted twice",
  );
});

test("media capture: blob enrichment, failure, expiry, outcome and release", () => {
  const capture = createMediaCapture({ now: () => 1000 });
  assert.deepEqual(capture.outcome(), { pending: false, media: [], flags: [], token: null });
  assert.deepEqual(capture.release(), { cancelledIds: [] });
  assert.equal(capture.snapshot(), null);

  capture.prepare({
    token: "t",
    slots: [
      { i: 0, url: IMAGE_URL, kind: "image", mode: "download" },
      { i: 1, url: VIDEO_URL, kind: "video", mode: "download" },
    ],
  });
  capture.trackDownload(0, 50);
  capture.trackDownload(1, 51);
  capture.noteMetadata(50, {
    finalUrl: IMAGE_URL,
    fileSize: 100,
    filename: "gemini-advice/j/00-image.png",
    mime: "image/png",
  });

  capture.attachBlob(0, {
    sha256: "A".repeat(64),
    width: -1,
    height: 0,
    mime: "",
    bytes: -5,
  });
  let entry = capture.outcome().media.find((item) => item.i === 0);
  assert.equal(entry.sha256, undefined, "uppercase hash is not canonical");
  assert.equal(entry.width, undefined);
  assert.equal(entry.bytes, 100, "invalid blob bytes leave the native size");

  capture.attachBlob(0, { sha256: "a".repeat(64), width: 640, height: 480, mime: "image/webp", bytes: 90 });
  entry = capture.outcome().media.find((item) => item.i === 0);
  assert.equal(entry.sha256, "a".repeat(64));
  assert.equal(entry.width, 640);
  assert.equal(entry.height, 480);
  assert.equal(entry.mime, "image/webp");
  assert.equal(entry.bytes, 90);

  capture.fail(1, "media_mime_rejected");
  capture.fail(1, "media_capture_failed");
  let outcome = capture.outcome();
  assert.equal(outcome.pending, false);
  assert.equal(outcome.flags.includes("media_mime_rejected"), true);
  assert.equal(outcome.flags.includes("media_capture_failed"), false, "second fail is a no-op");
  assert.equal(outcome.flags.includes("media_partial"), true);
  assert.equal(outcome.token, "t");

  const releaseAfterTerminal = capture.release();
  assert.deepEqual(releaseAfterTerminal, { cancelledIds: [] });

  // Expiry: a claimed, non-terminal download id is returned for cancellation.
  const expiring = createMediaCapture({ now: () => 1000 });
  expiring.prepare({
    token: "e",
    slots: [
      { i: 0, url: IMAGE_URL, kind: "image", mode: "download" },
      { i: 1, url: VIDEO_URL, kind: "video", mode: "download" },
    ],
  });
  expiring.trackDownload(0, 60);
  assert.deepEqual(expiring.expire(), { cancelledIds: [60] });
  assert.deepEqual(expiring.expire(), { cancelledIds: [] });
  const expired = expiring.outcome();
  assert.equal(expired.pending, false);
  assert.equal(expired.media.every((item) => !item.ok && item.flag === "media_capture_timeout"), true);

  const releasing = createMediaCapture({ now: () => 1000 });
  releasing.prepare({ token: "r", slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "download" }] });
  releasing.trackDownload(0, 70);
  assert.deepEqual(releasing.release(), { cancelledIds: [70] });
  assert.equal(releasing.snapshot(), null);
});

// ---------------------------------------------------------------------------
// protocol.js - the result envelope
// ---------------------------------------------------------------------------

test("protocol: media entries keep only path metadata and drop page-controlled fields", () => {
  const sha = "b".repeat(64);
  const envelope = createResultEnvelope({
    job_id: "gj_1",
    media: [
      {
        kind: "image",
        path: "gemini-advice/gj_1/00-image.png",
        mime: "image/png",
        width: 10.9,
        height: 20.2,
        bytes: 1234,
        sha256: sha,
        url: "https://lh3.googleusercontent.com/x.png",
        token: "secret",
        filename: "/etc/passwd",
      },
      { kind: "video", url: "https://lh3.googleusercontent.com/x.mp4" },
      { kind: "image", path: "" },
      "not an object",
      {
        kind: "audio",
        path: "gemini-advice/gj_1/02-audio.mp3",
        bytes: -1,
        sha256: "XYZ",
        mime: 42,
      },
    ],
  });
  assert.equal(envelope.media.length, 2);
  const first = envelope.media[0];
  assert.equal(first.path, "gemini-advice/gj_1/00-image.png");
  assert.equal(first.kind, "image");
  assert.equal(first.mime, "image/png");
  assert.equal(first.width, 10);
  assert.equal(first.height, 20);
  assert.equal(first.bytes, 1234);
  assert.equal(first.sha256, sha);
  for (const forbidden of ["url", "token", "filename"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(first, forbidden), false, forbidden);
  }
  const second = envelope.media[1];
  assert.equal(second.kind, "audio");
  assert.equal(second.mime, "application/octet-stream");
  assert.equal(second.bytes, undefined);
  assert.equal(second.sha256, undefined);

  const many = createResultEnvelope({
    media: Array.from({ length: 25 }, (_, index) => ({
      path: `gemini-advice/gj_1/${index}-image.png`,
      kind: "image",
    })),
  });
  assert.equal(many.media.length, 20);
});

test("protocol: approval metadata is sanitized, bounded and budgeted", () => {
  const envelope = createResultEnvelope({
    job_id: "gj_1",
    state: "requires_action",
    approval: {
      kind: "deep_research_plan",
      action: "start_research",
      start_enabled: true,
      auto_start: false,
      plan: "step one\u0000\nstep two " + "x".repeat(500),
      extra: "dropped",
    },
  });
  assert.equal(envelope.approval.kind, "deep_research_plan");
  assert.equal(envelope.approval.action, "start_research");
  assert.equal(envelope.approval.start_enabled, true);
  assert.equal(envelope.approval.auto_start, false);
  assert.equal(envelope.approval.extra, undefined);
  assert.ok(envelope.approval.plan.length <= 200);
  assert.ok(!envelope.approval.plan.includes("\u0000"));

  const none = createResultEnvelope({ approval: { unrelated: true } });
  assert.equal(Object.prototype.hasOwnProperty.call(none, "approval"), false);
  const notObject = createResultEnvelope({ approval: "approve" });
  assert.equal(Object.prototype.hasOwnProperty.call(notObject, "approval"), false);

  const bigPlan = createResultEnvelope({
    approval: { kind: "deep_research_plan", plan: "p".repeat(200) },
    answer: "answer ".repeat(20_000),
  });
  const size = Buffer.byteLength(JSON.stringify(bigPlan), "utf8");
  assert.ok(size <= 32768, `envelope is ${size} bytes`);
});

// ---------------------------------------------------------------------------
// jobs.js - approval reducer semantics
// ---------------------------------------------------------------------------

function baseJob(surface = "chat") {
  return createInitialJob({
    id: "gj_1",
    promptHash: "hash-1",
    prompt: "hello",
    conversationId: "gc_1",
    createdAt: 1000,
    surface,
  });
}

function hasEffect(effects, type) {
  return effects.some((effect) => effect.type === type);
}

test("jobs: approve on a parked job is refused until it is resumed", () => {
  let machine = baseJob();
  machine = reduceJob(machine, { type: "enqueue", eventId: "e1" }, 1000).job;
  machine = reduceJob(machine, { type: "deep_research_plan", eventId: "e2", plan: { steps: 2 } }, 1100).job;
  assert.equal(machine.state, "needs_user");
  machine = reduceJob(machine, { type: "deadline" }, 1100 + DEFAULT_BUDGETS.taskApproval).job;
  assert.equal(machine.state, "parked");

  const refused = reduceJob(machine, { type: "approve", eventId: "e3" }, 2_000_000);
  assert.equal(refused.job.state, "parked");
  assert.ok(refused.effects.some((effect) => effect.type === "reject" && effect.reason === "parked_requires_resume"));
  assert.equal(hasEffect(refused.effects, "click_start_research"), false);

  const resumed = reduceJob(machine, { type: "resume_parked", eventId: "e4" }, 2_000_100);
  assert.equal(resumed.job.state, "needs_user");
  const approved = reduceJob(resumed.job, { type: "approve", eventId: "e5" }, 2_000_200);
  assert.equal(approved.job.state, "thinking");
  assert.equal(approved.job.deepResearch.phase, "approved");
  assert.ok(hasEffect(approved.effects, "click_start_research"));

  const duplicate = reduceJob(approved.job, { type: "approve", eventId: "e6" }, 2_000_300);
  assert.ok(duplicate.effects.some((effect) => effect.type === "reject" && effect.reason === "nothing_to_approve"));
  assert.equal(hasEffect(duplicate.effects, "click_start_research"), false);
});

test("jobs: task approval requires an explicit approve and never auto-approves", () => {
  let machine = baseJob("task");
  machine = reduceJob(machine, { type: "enqueue", eventId: "t1" }, 1000).job;
  machine = reduceJob(machine, { type: "task_started", eventId: "t2", taskId: "task-1", handle: "h-1" }, 1100).job;
  machine = reduceJob(machine, { type: "task_running", eventId: "t3" }, 1200).job;
  const approval = reduceJob(machine, { type: "task_needs_approval", eventId: "t4", plan: { tool: "vm" } }, 1300);
  assert.equal(approval.job.state, "needs_user");
  assert.equal(approval.job.task.phase, "needs_approval");

  const auto = reduceJob(approval.job, { type: "auto_start", eventId: "t5" }, 1400);
  assert.equal(auto.job.state, "needs_user");
  assert.ok(auto.effects.some((effect) => effect.type === "reject" && effect.reason === "task_requires_explicit_approval"));
  assert.equal(hasEffect(auto.effects, "approve_task"), false);

  const approved = reduceJob(approval.job, { type: "approve", eventId: "t6" }, 1500);
  assert.equal(approved.job.state, "thinking");
  assert.ok(approved.effects.some((effect) => effect.type === "approve_task" && effect.taskId === "task-1"));

  const parked = reduceJob(approval.job, { type: "deadline" }, 1300 + DEFAULT_BUDGETS.taskApproval).job;
  assert.equal(parked.state, "parked");
  const refused = reduceJob(parked, { type: "approve", eventId: "t7" }, 2_000_000);
  assert.equal(refused.job.state, "parked");
  assert.ok(refused.effects.some((effect) => effect.type === "reject" && effect.reason === "parked_requires_resume"));
  assert.equal(hasEffect(refused.effects, "approve_task"), false);
});

// ---------------------------------------------------------------------------
// offscreen.js - BLOBS document, loaded with fake browser globals
// ---------------------------------------------------------------------------

function loadOffscreen(sandbox = {}) {
  const mediaSource = MEDIA_SOURCE.replace(/^export /gm, "");
  const offscreenSource = OFFSCREEN_SOURCE.replace(/^import \{[\s\S]*?\} from "\.\/lib\/media\.js";\n/m, "");
  const context = vm.createContext({
    console,
    atob: (value) => Buffer.from(String(value), "base64").toString("binary"),
    Blob,
    setTimeout,
    clearTimeout,
    ...sandbox,
  });
  vm.runInContext(mediaSource, context, { filename: "lib/media.js" });
  vm.runInContext(offscreenSource, context, { filename: "offscreen.js" });
  return context;
}

function offscreenHarness() {
  let listener = null;
  const created = [];
  const revoked = [];
  const unloadHandlers = [];
  let counter = 0;

  const UrlApi = function (...args) {
    return new URL(...args);
  };
  UrlApi.createObjectURL = (blob) => {
    counter += 1;
    const url = `blob:chrome-extension://abcdef/${counter}`;
    created.push({ url, blob });
    return url;
  };
  UrlApi.revokeObjectURL = (url) => {
    revoked.push(url);
  };

  class FakeImage {
    constructor() {
      this.naturalWidth = 640;
      this.naturalHeight = 480;
    }
    set src(value) {
      this._src = value;
      if (typeof this.onload === "function") this.onload();
    }
    get src() {
      return this._src;
    }
  }

  const runtime = {
    id: "abcdef",
    onMessage: {
      addListener(fn) {
        listener = fn;
      },
    },
  };
  const context = loadOffscreen({
    chrome: { runtime },
    URL: UrlApi,
    Image: FakeImage,
    crypto: { subtle: { digest: async () => new Uint8Array(32).fill(0xab).buffer } },
    addEventListener(type, fn) {
      unloadHandlers.push({ type, fn });
    },
  });

  const dispatch = (message, sender = { id: "abcdef" }) =>
    new Promise((resolve) => {
      const returned = listener(message, sender, (reply) => resolve(plain(reply)));
      if (returned === false && message && message.target !== "offscreen") resolve(undefined);
    });

  return { context, dispatch, created, revoked, unloadHandlers, runtime, get listener() { return listener; } };
}

test("offscreen: message gate rejects wrong targets, senders and payloads", async () => {
  const harness = offscreenHarness();

  assert.equal(harness.listener({ target: "other", type: "GA_BLOB_CREATE" }, { id: "abcdef" }, () => {}), false);
  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE" }, { id: "intruder" }), {
    ok: false,
    error: "unauthorized",
  });
  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_NOPE" }), {
    ok: false,
    error: "unknown_message",
  });
  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE", mime: "image/png" }), {
    ok: false,
    error: "bad_id",
  });
  assert.deepEqual(
    await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE", id: "b1", mime: "text/html", dataBase64: "AAAA" }),
    { ok: false, error: "bad_mime" },
  );
  assert.deepEqual(
    await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE", id: "b1", mime: "image/png", dataBase64: "" }),
    { ok: false, error: "bad_blob" },
  );
  assert.deepEqual(
    await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE", id: "b1", mime: "image/png", dataBase64: "not base64!!" }),
    { ok: false, error: "bad_blob" },
  );
  assert.deepEqual(
    await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE", id: "b1", mime: "image/png", dataBase64: base64(ascii("hello")) }),
    { ok: false, error: "bad_blob" },
    "text is never labelled as media",
  );
  assert.deepEqual(
    await harness.dispatch({
      target: "offscreen",
      type: "GA_BLOB_CREATE",
      id: "b1",
      mime: "image/png",
      dataBase64: base64([0x1a, 0x45, 0xdf, 0xa3, 0, 0]),
    }),
    { ok: false, error: "bad_mime" },
    "a declared family that contradicts the magic is rejected",
  );
  // Same family is not enough: the concrete sniffed type must match the
  // declared one exactly (unless the declared type is a canonical alias).
  assert.deepEqual(
    await harness.dispatch({
      target: "offscreen",
      type: "GA_BLOB_CREATE",
      id: "b1",
      mime: "image/png",
      dataBase64: base64([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
    }),
    { ok: false, error: "bad_mime" },
    "JPEG magic declared as image/png is rejected",
  );
  assert.deepEqual(
    await harness.dispatch({
      target: "offscreen",
      type: "GA_BLOB_CREATE",
      id: "b1",
      mime: "image/jpeg",
      dataBase64: base64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
    }),
    { ok: false, error: "bad_mime" },
    "PNG magic declared as image/jpeg is rejected",
  );
  assert.deepEqual(
    await harness.dispatch({
      target: "offscreen",
      type: "GA_BLOB_CREATE",
      id: "b1",
      mime: "image/jpg",
      dataBase64: base64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
    }),
    { ok: false, error: "bad_mime" },
    "an alias does not hide a real mismatch (image/jpg declared, PNG magic)",
  );
});

test("offscreen: valid media is materialized, hashed, measured and revoked", async () => {
  const harness = offscreenHarness();
  const png = base64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  const reply = await harness.dispatch({
    target: "offscreen",
    type: "GA_BLOB_CREATE",
    id: "b1",
    mime: "image/png",
    dataBase64: png,
  });
  assert.equal(reply.ok, true);
  assert.match(reply.url, /^blob:/);
  assert.equal(reply.bytes, 12);
  assert.equal(reply.mime, "image/png");
  assert.equal(reply.width, 640);
  assert.equal(reply.height, 480);
  assert.equal(reply.sha256, "ab".repeat(32));
  assert.equal(harness.created.length, 1);

  // Canonical MIME aliases name the same type as the sniffer's value.
  const jpegAlias = await harness.dispatch({
    target: "offscreen",
    type: "GA_BLOB_CREATE",
    id: "b4",
    mime: "image/jpg",
    dataBase64: base64([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
  });
  assert.equal(jpegAlias.ok, true);
  assert.equal(jpegAlias.mime, "image/jpeg");

  const wavAlias = await harness.dispatch({
    target: "offscreen",
    type: "GA_BLOB_CREATE",
    id: "b5",
    mime: "audio/x-wav",
    dataBase64: base64([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVE")]),
  });
  assert.equal(wavAlias.ok, true);
  assert.equal(wavAlias.mime, "audio/wav");

  const mp3Alias = await harness.dispatch({
    target: "offscreen",
    type: "GA_BLOB_CREATE",
    id: "b6",
    mime: "audio/mp3",
    dataBase64: base64([0x49, 0x44, 0x33, 0x03, 0, 0]),
  });
  assert.equal(mp3Alias.ok, true);
  assert.equal(mp3Alias.mime, "audio/mpeg");

  // WebM is one shared EBML container: the same magic is accepted when
  // declared as either audio or video, and the declared kind is kept.
  const webm = base64([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
  const audio = await harness.dispatch({
    target: "offscreen",
    type: "GA_BLOB_CREATE",
    id: "b2",
    mime: "audio/webm",
    dataBase64: webm,
  });
  assert.equal(audio.ok, true);
  assert.equal(audio.mime, "audio/webm", "a webm payload declared as audio stays audio");
  assert.equal(audio.width, undefined, "non-images are not measured");

  const video = await harness.dispatch({
    target: "offscreen",
    type: "GA_BLOB_CREATE",
    id: "b3",
    mime: "video/webm",
    dataBase64: webm,
  });
  assert.equal(video.mime, "video/webm");

  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_BLOB_REVOKE", id: "b1" }), { ok: true });
  assert.deepEqual(harness.revoked, [harness.created[0].url]);
  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_BLOB_REVOKE", id: "b1" }), { ok: true });
  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_BLOB_REVOKE", id: "missing" }), { ok: true });
  assert.deepEqual(await harness.dispatch({ target: "offscreen", type: "GA_BLOB_REVOKE" }), {
    ok: false,
    error: "bad_id",
  });

  for (const handler of harness.unloadHandlers.filter((entry) => entry.type === "pagehide" || entry.type === "unload")) {
    handler.fn();
  }
  const remaining = harness.created.slice(1).map((entry) => entry.url);
  for (const url of remaining) assert.ok(harness.revoked.includes(url), url);
});

test("offscreen: the per-kind blob cap is enforced before decoding", async () => {
  const harness = offscreenHarness();
  const oversize = Buffer.alloc(MEDIA_LIMITS.MAX_BLOB_BYTES.image + 1).toString("base64");
  assert.deepEqual(
    await harness.dispatch({ target: "offscreen", type: "GA_BLOB_CREATE", id: "big", mime: "image/png", dataBase64: oversize }),
    { ok: false, error: "too_large" },
  );
  assert.equal(harness.created.length, 0);
});

// ---------------------------------------------------------------------------
// gemini-isolated.js - pure helpers
// ---------------------------------------------------------------------------

function loadIsolated(sandbox = {}) {
  const context = vm.createContext({ console, URL, URLSearchParams, ...sandbox });
  vm.runInContext(ISOLATED_SOURCE, context, { filename: "gemini-isolated.js" });
  return context.GeminiAdviceIsolated;
}

test("content driver: pure helpers keep their contracts", () => {
  const api = loadIsolated();

  assert.equal(api.classifyMethod("gemini.ask"), "ask");
  assert.equal(api.classifyMethod("gemini.reply"), "reply");
  assert.equal(api.classifyMethod("gemini.task"), "task");
  assert.equal(api.classifyMethod("gemini.nope"), null);

  assert.equal(api.conversationIdFromUrl("https://gemini.google.com/app/abc_DEF-123"), "abc_DEF-123");
  assert.equal(api.conversationIdFromUrl("https://gemini.google.com/app"), null);
  assert.equal(api.conversationIdFromUrl({ href: "https://gemini.google.com/app/x1" }), "x1");
  assert.equal(api.conversationIdFromUrl(null), null);

  assert.equal(api.requestedSurface("gemini.task", {}, false), "task");
  assert.equal(api.requestedSurface("gemini.ask", { surface: "task" }, false), "task");
  assert.equal(api.requestedSurface("gemini.ask", { surface: "CHAT" }, true), "chat");
  assert.equal(api.requestedSurface("gemini.ask", {}, true), "task");
  assert.equal(api.requestedSurface("gemini.ask", {}, false), "chat");
  assert.equal(api.requestedSurface("gemini.ask", { surface: "bogus" }, true), "task");

  const records = api.normalizeBase64Records(
    [{ name: "a.txt", dataBase64: "AAAA" }, { name: "b.bin", mime: "image/png", dataBase64: "BBBB" }],
    [{ name: "c.dat", dataBase64: "CCCC" }],
  );
  assert.equal(records.ok, true);
  assert.deepEqual(Array.from(records.records, (record) => record.mime), [
    "application/octet-stream",
    "image/png",
    "application/octet-stream",
  ]);
  assert.equal(api.normalizeBase64Records("nope").ok, false);
  assert.equal(api.normalizeBase64Records([{ dataBase64: "AAAA" }]).ok, false);
  assert.equal(api.normalizeBase64Records([{ name: "a" }]).ok, false);
  assert.equal(api.normalizeBase64Records([{ name: "a", mime: 4, dataBase64: "AAAA" }]).ok, false);
  assert.equal(api.normalizeBase64Records(Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, dataBase64: "AAAA" }))).ok, false);

  assert.deepEqual(plain(api.makeStateEvent("streaming", "observe", 12.6)), {
    kind: "state",
    state: "streaming",
    stage: "observe",
    elapsedMs: 13,
  });
  assert.deepEqual(plain(api.makeStateEvent("thinking", "", -4)), { kind: "state", state: "thinking", elapsedMs: 0 });
  assert.deepEqual(plain(api.makeStateEvent("", null)), { kind: "state", state: "unknown" });

  assert.deepEqual(plain(api.makeErrorEvent("timeout", "late")), {
    kind: "error",
    code: "timeout",
    message: "late",
    retryable: true,
  });
  assert.equal(api.makeErrorEvent("cancelled", "stop").retryable, false);
  assert.equal(api.makeErrorEvent("cancelled", "stop", { retryable: true }).retryable, true);
  assert.deepEqual(plain(api.makeErrorEvent("gemini_error", "boom", { detail: { stage: "observe" } }).detail), {
    stage: "observe",
  });
  assert.deepEqual(plain(api.makeResultEvent(null)), { kind: "result", result: {} });
  assert.deepEqual(plain(api.makeResultEvent({ state: "complete" })), { kind: "result", result: { state: "complete" } });

  for (const code of ["temporary_chat_requires_new_chat", "mode_unavailable", "attachment_rejected"]) {
    assert.ok(api.ERROR_CODES.includes(code), code);
  }
  assert.ok(api.METHODS.includes("gemini.ask"));
});

// ---------------------------------------------------------------------------
// gemini-isolated.js - GA_APPROVE click policy
// ---------------------------------------------------------------------------

function createApprovalDriver(overrides = {}) {
  const driver = overrides.driverApi.createDriver({
    document: overrides.doc,
    window: overrides.window || null,
    location: overrides.location || {
      hostname: "gemini.google.com",
      origin: GEMINI_ORIGIN,
      href: `${GEMINI_ORIGIN}/app/gc_1`,
      pathname: "/app/gc_1",
    },
    runtime: overrides.runtime,
    selectors: overrides.selectors,
    editor: overrides.editor || null,
    completion: overrides.completion,
    extract: null,
    attachments: null,
    now: overrides.now || (() => 5000),
    setTimeout: overrides.setTimeout || ((fn) => {}),
    clearTimeout: overrides.clearTimeout || (() => {}),
    mutationObserverCtor: overrides.mutationObserverCtor,
  });
  return driver;
}

function approvalHarness(options = {}) {
  const api = loadIsolated();
  const sent = [];
  const counters = { start: 0, cancel: 0, deny: 0 };
  const plan = {
    present: Object.prototype.hasOwnProperty.call(options, "plan") ? options.plan : true,
    startButton: {
      click() {
        counters.start += 1;
      },
    },
    startEnabled: options.startEnabled !== false,
    cancelButton: {
      click() {
        counters.cancel += 1;
      },
    },
    planText: "plan",
  };
  const deny = {
    click() {
      counters.deny += 1;
    },
  };
  const selectors = {
    findDeepResearchPlan: () => plan,
    getTaskAttention: () => options.attention || null,
    findTaskDenyButton: () => options.denyButton || null,
    findStopButton: () => null,
    getAssistantResponseHosts: () => [],
    getAssistantBody: () => null,
    captureBaseline: () => ({ assistantCount: 0, userCount: 0 }),
    getErrorMessages: () => [],
    getConversationRoot: () => null,
  };
  const doc = {
    visibilityState: "visible",
    documentElement: { nodeType: 1 },
    addEventListener() {},
    removeEventListener() {},
  };
  const runtime = {
    id: "abcdef",
    lastError: undefined,
    sendMessage(payload, callback) {
      sent.push(payload);
      if (typeof callback === "function") callback();
    },
    onMessage: { addListener() {} },
  };
  const completion = {
    createTurnTracker: () => ({
      observe: () => ({ complete: false, confidence: "none", state: "unknown", reasons: [], partial: false, fingerprint: null }),
    }),
  };
  const driver = createApprovalDriver({
    driverApi: api,
    doc,
    selectors,
    completion,
    runtime,
    mutationObserverCtor: class {
      observe() {}
      disconnect() {}
    },
  });
  return { api, driver, counters, plan, sent };
}

test("approval: a disabled plan start is never clicked", () => {
  const harness = approvalHarness({ startEnabled: false });
  const reply = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "i1",
    action: "approve",
    approvalKind: "deep_research_plan",
    seqBase: 4,
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.clicked, false);
  assert.equal(reply.startDisabled, true);
  assert.equal(reply.host, "deep_research_plan");
  assert.equal(harness.counters.start, 0);
  assert.deepEqual(harness.sent, [], "no GA_EVENT may precede the GA_APPROVE ack");
  assert.equal(harness.driver.handleMessage({ type: "GA_DETACH", jobId: "gj_1" }).detached, true);
});

test("approval: reject clicks the deny control and never a start control", () => {
  const harness = approvalHarness();
  const reply = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "reject-1",
    action: "reject",
    approvalKind: "deep_research_plan",
    seqBase: 0,
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.rejected, true);
  assert.equal(reply.clicked, true);
  assert.equal(harness.counters.start, 0);
  assert.equal(harness.counters.cancel, 1);
  assert.equal(harness.driver.getActiveJob(), null, "a reject starts no observation");
});

test("approval: task deny uses the deny ladder, never the approval button", () => {
  const counters = { start: 0, deny: 0 };
  const start = {
    click() {
      counters.start += 1;
    },
  };
  const deny = {
    click() {
      counters.deny += 1;
    },
  };
  const api = loadIsolated();
  const driver = createApprovalDriver({
    driverApi: api,
    doc: { visibilityState: "visible", documentElement: { nodeType: 1 }, addEventListener() {}, removeEventListener() {} },
    selectors: {
      findDeepResearchPlan: () => ({ present: false }),
      getTaskAttention: () => ({ approvalButton: start, parked: false, running: false, needsUser: true }),
      findTaskDenyButton: () => deny,
      findStopButton: () => null,
      captureBaseline: () => ({ assistantCount: 0, userCount: 0 }),
      getErrorMessages: () => [],
      getConversationRoot: () => null,
    },
    completion: {
      createTurnTracker: () => ({
        observe: () => ({ complete: false, confidence: "none", state: "unknown", reasons: [], partial: false, fingerprint: null }),
      }),
    },
    runtime: { id: "abcdef", sendMessage() {}, onMessage: { addListener() {} } },
    mutationObserverCtor: class {
      observe() {}
      disconnect() {}
    },
  });
  const reply = driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "reject-task",
    action: "reject",
    approvalKind: "task_approval",
    surface: "task",
    seqBase: 0,
  });
  assert.equal(reply.rejected, true);
  assert.equal(counters.start, 0);
  assert.equal(counters.deny, 1);
});

test("approval: an intent is clicked at most once and a busy tab is reported", () => {
  const harness = approvalHarness();
  const first = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "i1",
    action: "approve",
    seqBase: 0,
  });
  assert.equal(first.ok, true);
  assert.equal(first.clicked, true);
  assert.equal(harness.counters.start, 1);

  const duplicate = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "i1",
    action: "approve",
    seqBase: 0,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.clicked, false);
  assert.equal(duplicate.alreadyRunning, true);
  assert.equal(harness.counters.start, 1, "the same intent never clicks twice");

  const busy = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "i2",
    action: "approve",
    seqBase: 0,
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, "busy");
  assert.equal(busy.error.activeJobId, "gj_1");
  assert.equal(harness.counters.start, 1, "a busy tab clicks nothing");

  const detached = harness.driver.handleMessage({ type: "GA_DETACH", jobId: "gj_1" });
  assert.equal(detached.detached, true);
  assert.equal(harness.driver.getActiveJob(), null);
  assert.equal(harness.driver.handleMessage({ type: "GA_DETACH", jobId: "gj_1" }).detached, false);
});

test("approval: invalid messages fail before touching the page", () => {
  const harness = approvalHarness();
  const missing = harness.driver.handleMessage({ type: "GA_APPROVE", jobId: "gj_1" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "bad_request");
  const badAction = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "i1",
    action: "maybe",
  });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.code, "bad_request");
  const badSeq = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_1",
    intentId: "i1",
    seqBase: -1,
  });
  assert.equal(badSeq.ok, false);
  assert.equal(harness.counters.start, 0);
});

test("media capture: native downloads must land under the fixed gemini-advice layout", () => {
  const start = () => {
    const capture = createMediaCapture({ now: () => 1000 });
    capture.prepare({
      token: "native-path",
      jobId: "job-1",
      slots: [{ i: 0, url: IMAGE_URL, kind: "image", mime: "image/png", mode: "download" }],
    });
    capture.trackDownload(0, 80);
    return capture;
  };
  const base = { finalUrl: IMAGE_URL, fileSize: 1234, mime: "image/png" };

  const capture = start();
  const rejected = [
    "mock-generated.png",
    "gemini-advice/mock-generated.png",
    "gemini-advice/job-1/01-image.png",
    "gemini-advice/job-1/00-video.mp4",
    "gemini-advice/job-1/00-image.exe",
    "gemini-advice/job-1/sub/00-image.png",
    "gemini-advice/job-1/../job-1/00-image.png",
    "gemini-advice/bad job/00-image.png",
    "gemini-advice/job-1/00-image\n.png",
    "/tmp/gemini-advice-other/job-1/00-image.png",
    "/tmp/page/00-image.png",
  ];
  for (const filename of rejected) {
    assert.deepEqual(
      capture.noteMetadata(80, { ...base, filename }),
      { accepted: false, flag: "media_path_rejected", remove: true },
      filename,
    );
  }
  assert.deepEqual(
    capture.noteMetadata(80, { ...base, filename: "gemini-advice/job-1/00-image.png", mime: "text/html" }),
    { accepted: false, flag: "media_mime_rejected", remove: true },
  );
  assert.deepEqual(
    capture.noteMetadata(80, { ...base, filename: "gemini-advice/job-1/00-image.png", mime: "video/mp4" }),
    { accepted: false, flag: "media_mime_rejected", remove: true },
  );
  assert.deepEqual(
    capture.noteMetadata(80, {
      ...base,
      filename: "/home/user/Downloads/gemini-advice/job-1/00-image.png",
    }),
    {
      accepted: true,
      path: "/home/user/Downloads/gemini-advice/job-1/00-image.png",
      mime: "image/png",
      bytes: 1234,
    },
  );

  const uniq = start();
  assert.deepEqual(
    uniq.noteMetadata(80, {
      ...base,
      filename: "/home/user/Downloads/gemini-advice/job-1/00-image (1).png",
    }),
    {
      accepted: true,
      path: "/home/user/Downloads/gemini-advice/job-1/00-image (1).png",
      mime: "image/png",
      bytes: 1234,
    },
  );

  const windows = start();
  assert.deepEqual(
    windows.noteMetadata(80, {
      ...base,
      filename: "C:\\Users\\test\\Downloads\\gemini-advice\\job-1\\00-image.png",
    }),
    {
      accepted: true,
      path: "C:/Users/test/Downloads/gemini-advice/job-1/00-image.png",
      mime: "image/png",
      bytes: 1234,
    },
  );

  const noMime = start();
  assert.equal(
    noMime.noteMetadata(80, {
      finalUrl: IMAGE_URL,
      fileSize: 10,
      filename: "/tmp/gemini-advice/job-1/00-image.png",
      mime: "application/octet-stream",
    }).accepted,
    true,
  );

  // Own blob downloads may ignore our suggested relative layout, but still
  // reject traversal/control characters and mismatched MIME.
  const blob = createMediaCapture({ now: () => 1000 });
  blob.prepare({ token: "blob-path", jobId: "job-1", slots: [{ i: 0, url: IMAGE_URL, kind: "image", mode: "blob" }] });
  blob.trackDownload(0, 81);
  const ownBlob = "blob:chrome-extension://abcdef/1";
  assert.equal(
    blob.noteMetadata(
      81,
      { finalUrl: ownBlob, fileSize: 12, filename: "../escape.png", mime: "image/png" },
      { allowedBlobUrl: ownBlob },
    ).flag,
    "media_path_rejected",
  );
  assert.equal(
    blob.noteMetadata(
      81,
      { finalUrl: ownBlob, fileSize: 12, filename: "C:\\Downloads\\download.png", mime: "video/mp4" },
      { allowedBlobUrl: ownBlob },
    ).flag,
    "media_mime_rejected",
  );
  assert.deepEqual(
    blob.noteMetadata(
      81,
      { finalUrl: ownBlob, fileSize: 12, filename: "C:\\Downloads\\download.png", mime: "image/png" },
      { allowedBlobUrl: ownBlob },
    ),
    { accepted: true, path: "C:/Downloads/download.png", mime: "image/png", bytes: 12 },
  );
});

test("media path: generated-image download host and MIME aliases are allowed", () => {
  assert.equal(isAllowedMediaUrl("https://rd-gg-dl.google.com/generated.png"), true);
  assert.equal(isAllowedMediaUrl("https://lh3.googleusercontent.com/rd-gg-dl/generated.png"), true);
  assert.equal(isAllowedBlobMime("audio/wave"), true);
  assert.equal(isAllowedBlobMime("image/x-png"), true);
  assert.equal(isAllowedBlobMime("video/x-matroska"), true);
  assert.equal(extensionForMime("video/x-matroska"), "webm");
});

test("approval: task_parked clicks the scoped resume control and fails typed when absent", () => {
  let resumeClicks = 0;
  const resume = {
    click() {
      resumeClicks += 1;
    },
  };
  const harness = approvalHarness({
    plan: false,
    attention: { parked: true, approvalButton: null, resumeButton: resume, running: false, needsUser: true },
  });
  const reply = harness.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_parked",
    intentId: "parked-1",
    action: "approve",
    approvalKind: "task_parked",
    surface: "task",
    seqBase: 2,
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.clicked, true);
  assert.equal(reply.host, "task_parked");
  assert.equal(resumeClicks, 1, "the parked resume control is clicked exactly once");
  harness.driver.handleMessage({ type: "GA_DETACH", jobId: "gj_parked" });

  const missing = approvalHarness({
    plan: false,
    attention: { parked: true, approvalButton: null, resumeButton: null, running: false, needsUser: true },
  });
  const failed = missing.driver.handleMessage({
    type: "GA_APPROVE",
    jobId: "gj_parked_missing",
    intentId: "parked-2",
    action: "approve",
    approvalKind: "task_parked",
    surface: "task",
    seqBase: 0,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "approval_required");
  assert.equal(failed.error.detail.reason, "resume_control_missing");
  assert.equal(missing.driver.getActiveJob(), null, "a failed parked approval starts no observation");
});

test("content driver: Temporary Chat New chat anchor requires an empty composer", async () => {
  const api = loadIsolated();

  function runCase(editorText) {
    return new Promise((resolve, reject) => {
      const events = [];
      const findCalls = [];
      let temporary = true;
      let editor = editorText;
      const location = {
        hostname: "gemini.google.com",
        origin: GEMINI_ORIGIN,
        href: `${GEMINI_ORIGIN}/app`,
        pathname: "/app",
      };
      const doc = {
        visibilityState: "visible",
        documentElement: { nodeType: 1 },
        addEventListener() {},
        removeEventListener() {},
        location,
      };
      const anchor = {
        tagName: "A",
        isConnected: true,
        getAttribute(name) {
          if (name === "aria-label") return "New chat";
          if (name === "href") return "/app";
          return null;
        },
        click() {
          temporary = false;
        },
      };
      const selectors = {
        temporaryChatEvidence: () => (temporary ? "explicit" : "none"),
        isTemporaryChat: () => temporary,
        toolRequiresNewChat: (tool) => /deep\s*research/i.test(String(tool)),
        resolveToolSpec: (label) => (/deep\s*research/i.test(String(label)) ? { id: "deep_research" } : null),
        isTaskSurfaceActive: () => false,
        getSurfaceSwitchState: () => ({ surface: "chat", options: [] }),
        findEditorInfo: () => ({ el: { textContent: editor }, kind: "quill", frontend: "angular" }),
        isSorryPage: () => false,
        isScheduledPage: () => false,
        getAuthPresence: () => ({ signIn: false, account: null }),
        getUserQueryHosts: () => [],
        getAssistantResponseHosts: () => [],
        findTemporaryChatOnControl: () => (temporary ? null : { tagName: "BUTTON" }),
        findNewChatControl: (d, options) => {
          findCalls.push(options || null);
          return options && options.allowSafeNewChatAnchor === true ? anchor : null;
        },
        findTemporaryChatExit: () => null,
        isToolActive: () => false,
        clickToolMenuItem: () => ({ ok: false }),
      };
      const runtime = {
        id: "abcdef",
        lastError: undefined,
        sendMessage(payload, callback) {
          if (payload && payload.type === "GA_EVENT") {
            events.push(plain(payload));
            const event = payload.event;
            if (event && (event.kind === "error" || event.kind === "result")) {
              clearTimeout(timer);
              resolve({ events, findCalls, terminal: plain(event) });
            }
          }
          if (typeof callback === "function") callback();
        },
        onMessage: { addListener() {} },
      };
      const driver = api.createDriver({
        document: doc,
        window: null,
        location,
        runtime,
        selectors,
        editor: null,
        completion: null,
        extract: null,
        attachments: null,
        now: () => 1000,
        setTimeout: () => 0,
        clearTimeout: () => {},
      });
      const timer = setTimeout(() => reject(new Error("job did not finish")), 1000);
      const reply = driver.handleMessage({
        type: "GA_RUN",
        jobId: "gj_temp_anchor",
        method: "gemini.ask",
        params: { prompt: "research this", tools: ["Deep research"], mode: "Auto" },
      });
      assert.equal(reply.ok, true);
    });
  }

  const nonEmpty = await runCase("draft text");
  assert.equal(nonEmpty.terminal.code, "temporary_chat_requires_new_chat");
  assert.equal(nonEmpty.terminal.detail.reason, "editor_not_empty");
  assert.equal(nonEmpty.findCalls.length, 0, "the New chat anchor must not even be resolved with a non-empty composer");

  const empty = await runCase("");
  assert.equal(empty.terminal.code, "tool_unavailable");
  assert.deepEqual(plain(empty.findCalls), [{ allowSafeNewChatAnchor: true }]);
  assert.equal(empty.terminal.detail.reason, "selector_unavailable");
  const flags = empty.terminal.detail.flags;
  assert.ok(flags.includes("temporary_chat_exited"), JSON.stringify(flags));
  assert.ok(flags.includes("temporary_chat_exit_new_chat"), JSON.stringify(flags));
});
