// Pure media-capture planning shared by the background worker and the
// offscreen document: path policy, URL allowlist, byte sniffing and the capture
// session state machine. No browser API and no timer lives here; the caller
// injects the clock and performs the actual downloads/messaging.
//
// The session is a bounded state machine:
//   prepare()  -> one active capture (concurrency 1) with a deadline
//   claim()    -> synchronous decision for downloads.onDeterminingFilename
//   noteDelta/noteMetadata -> downloads.onChanged bookkeeping
//   attachBlob/fail/expire -> per-slot terminals
//   outcome()  -> what the content driver waits for
//   release()  -> clears the session and reports in-progress download ids
//
// A slot is only ok once its download is complete and its metadata validated;
// no path is ever claimed early.

/** Fixed limits shared with background.js and offscreen.js. */
export const MEDIA_LIMITS = Object.freeze({
  ROOT: "gemini-advice",
  MAX_ITEMS: 8,
  MAX_URL_LENGTH: 4096,
  MAX_PATH_LENGTH: 200,
  MAX_NATIVE_BYTES_PER_ITEM: 128 * 1024 * 1024,
  MAX_NATIVE_BYTES_PER_JOB: 256 * 1024 * 1024,
  MAX_BLOB_BYTES: Object.freeze({
    image: 8 * 1024 * 1024,
    audio: 16 * 1024 * 1024,
    video: 16 * 1024 * 1024,
  }),
  MAX_BLOB_BYTES_PER_JOB: 24 * 1024 * 1024,
  TIMEOUT_MS: Object.freeze({ image: 30_000, audio: 60_000, video: 120_000, hard: 180_000 }),
  DEADLINE_MARGIN_MS: 5_000,
  URL_FALLBACK_AFTER_MS: 5_000,
});

const GEMINI_HOST = "gemini.google.com";
const MEDIA_HOST_SUFFIXES = Object.freeze(["googleusercontent.com"]);
const MEDIA_HOSTS = Object.freeze([
  "gemini.google.com",
  "contribution.usercontent.google.com",
  // Generated-image download host (rd-gg-dl is also a path prefix on lh3).
  "rd-gg-dl.google.com",
]);

const PATH_SEGMENT_RE = /[^A-Za-z0-9_-]+/g;
const RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const MIME_EXTENSIONS = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/x-matroska": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/webm": "weba",
});
const ALLOWED_EXTENSIONS = new Set(Object.values(MIME_EXTENSIONS));

/** MIME types the offscreen blob path may materialize. */
const BLOB_MIMES = new Set([
  "image/png",
  "image/x-png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/x-matroska",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mp4",
  "audio/webm",
]);

/** Download danger verdicts that are safe to claim. Anything else is refused. */
const ALLOWED_DANGER = new Set(["safe", "allowlistedByPolicy", "accepted", "deepScannedSafe"]);
const DOWNLOAD_MODES = new Set(["download", "blob", "skip"]);

function baseMime(mime) {
  return typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
}

/**
 * Sanitize one path segment: only `[A-Za-z0-9_-]`, bounded, no leading dot, no
 * `..`, and Windows reserved device names prefixed with `_`.
 */
export function sanitizePathSegment(value, { max = 48, fallback = "media" } = {}) {
  let text = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  text = text.replace(PATH_SEGMENT_RE, "-").replace(/-{2,}/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  if (text.length > max) text = text.slice(0, max).replace(/[-_]+$/, "");
  if (text.length === 0) text = fallback;
  if (RESERVED_SEGMENT_RE.test(text)) text = `_${text}`;
  return text;
}

/** Media family of a MIME type, or null. */
export function mimeKind(mime) {
  const base = baseMime(mime);
  if (base.startsWith("image/")) return "image";
  if (base.startsWith("video/")) return "video";
  if (base.startsWith("audio/")) return "audio";
  return null;
}

/** True when the blob path may materialize this MIME type. */
export function isAllowedBlobMime(mime) {
  return BLOB_MIMES.has(baseMime(mime));
}

/** Allowlisted file extension for a MIME type (URL hint as fallback), else `bin`. */
export function extensionForMime(mime, url = "") {
  const base = baseMime(mime);
  if (MIME_EXTENSIONS[base]) return MIME_EXTENSIONS[base];
  const text = typeof url === "string" ? url : "";
  const match = /\.([A-Za-z0-9]{1,5})(?:$|[?#])/.exec(text);
  if (match && ALLOWED_EXTENSIONS.has(match[1].toLowerCase())) return match[1].toLowerCase();
  return "bin";
}

/**
 * Fixed relative download path: `gemini-advice/<job>/<NN>-<kind>.<ext>`.
 * The page never contributes a filename; the index and kind are ours.
 */
export function mediaRelativePath({ jobId, index, kind, mime, url } = {}) {
  const job = sanitizePathSegment(jobId, { max: 48, fallback: "job" });
  const slot = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0;
  const k = kind === "image" || kind === "video" || kind === "audio" ? kind : "file";
  const ext = extensionForMime(mime, url);
  let path = `${MEDIA_LIMITS.ROOT}/${job}/${String(slot).padStart(2, "0")}-${k}.${ext}`;
  if (path.length > MEDIA_LIMITS.MAX_PATH_LENGTH) {
    const excess = path.length - MEDIA_LIMITS.MAX_PATH_LENGTH;
    const shorter = job.slice(0, Math.max(1, job.length - excess));
    path = `${MEDIA_LIMITS.ROOT}/${shorter}/${String(slot).padStart(2, "0")}-${k}.${ext}`;
  }
  return path;
}

/**
 * Allowlist for media URLs: the Gemini origin (https), Gemini media hosts
 * (`*.googleusercontent.com`) and `blob:` URLs whose embedded origin is the
 * Gemini origin. Everything else (http, data, file, javascript, chrome,
 * credentials, non-default ports, overlong URLs) is refused.
 */
export function isAllowedMediaUrl(url, { geminiOrigin = "https://gemini.google.com" } = {}) {
  if (typeof url !== "string" || url.length === 0 || url.length > MEDIA_LIMITS.MAX_URL_LENGTH) {
    return false;
  }
  // Control characters, raw whitespace and backslashes never belong in a URL.
  if (/[\u0000-\u001f\u007f\s\\]/.test(url)) return false;
  let origin = geminiOrigin;
  try {
    origin = new URL(geminiOrigin).origin;
  } catch {
    origin = "https://gemini.google.com";
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "blob:") {
    // Browsers disagree about blob origins; parse the embedded URL ourselves.
    let embedded;
    try {
      embedded = new URL(url.slice("blob:".length));
    } catch {
      return false;
    }
    if (embedded.protocol !== "https:") return false;
    if (embedded.username || embedded.password || embedded.port) return false;
    return embedded.origin === origin;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  if (MEDIA_HOSTS.includes(host)) return true;
  return MEDIA_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

function startsWithBytes(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function asciiAt(bytes, text, offset = 0) {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Identify common media by magic bytes. Returns `{mime, ext}` or null; a text
 * or HTML payload is never labelled as media.
 */
export function sniffMediaBytes(bytes) {
  const b = bytesOf(bytes);
  if (b === null || b.length < 4) return null;
  if (startsWithBytes(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: "image/png", ext: "png" };
  if (startsWithBytes(b, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", ext: "jpg" };
  if (asciiAt(b, "GIF87a") || asciiAt(b, "GIF89a")) return { mime: "image/gif", ext: "gif" };
  if (asciiAt(b, "RIFF") && asciiAt(b, "WEBP", 8)) return { mime: "image/webp", ext: "webp" };
  if (asciiAt(b, "RIFF") && asciiAt(b, "WAVE", 8)) return { mime: "audio/wav", ext: "wav" };
  if (asciiAt(b, "OggS")) return { mime: "audio/ogg", ext: "ogg" };
  if (startsWithBytes(b, [0x1a, 0x45, 0xdf, 0xa3])) return { mime: "video/webm", ext: "webm" };
  if (startsWithBytes(b, [0x49, 0x44, 0x33])) return { mime: "audio/mpeg", ext: "mp3" };
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return { mime: "audio/mpeg", ext: "mp3" };
  if (asciiAt(b, "ftyp", 4)) {
    if (asciiAt(b, "avif", 8) || asciiAt(b, "avis", 8)) return { mime: "image/avif", ext: "avif" };
    if (asciiAt(b, "M4A ", 8)) return { mime: "audio/mp4", ext: "m4a" };
    return { mime: "video/mp4", ext: "mp4" };
  }
  return null;
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Validate that a completed download really landed under our fixed
 * `gemini-advice/<job>/<NN>-<kind>.<ext>` layout (allowing Chrome's uniquify
 * suffix and an absolute Downloads prefix), never an arbitrary filename
 * suggested by another extension or page. Returns the accepted path or null.
 */
function validateCapturedPath(filename, slot, session, { requireLayout = true } = {}) {
  if (typeof filename !== "string" || filename.length === 0 || filename.length > 4096) return null;
  if (/[\u0000-\u001f\u007f]/.test(filename)) return null;
  const normalized = filename.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) return null;
  if (!requireLayout) {
    // Our own extension-created blob download: Chromium may ignore the
    // suggested relative path and save under its own Downloads root name.
    return normalized;
  }
  const rootIndex = segments.lastIndexOf(MEDIA_LIMITS.ROOT);
  if (rootIndex < 0) return null;
  const tail = segments.slice(rootIndex + 1);
  if (tail.length !== 2) return null;
  const [jobDir, basename] = tail;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobDir)) return null;
  const match = /^(\d{2,})-(image|video|audio|file)(?:\s*\(\d+\))?\.([A-Za-z0-9]{1,5})$/.exec(basename);
  if (!match) return null;
  if (Number(match[1]) !== slot.i || match[2] !== slot.kind) return null;
  const ext = match[3].toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext) && ext !== "bin") return null;
  void session;
  return normalized;
}

/** Validate a completed native download's MIME against the slot kind. */
function validateNativeMime(item, slot) {
  const mime = baseMime(item && item.mime);
  if (!mime || mime === "application/octet-stream") return null;
  if (mimeKind(mime) === null && !isAllowedBlobMime(mime) && !MIME_EXTENSIONS[mime]) {
    return "media_mime_rejected";
  }
  const kind = mimeKind(mime);
  if (kind !== null && slot.kind !== "file" && kind !== slot.kind) return "media_mime_rejected";
  return null;
}

function intOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function slotIndexById(session, id) {
  if (!session || id === undefined || id === null) return null;
  const slot = session.slots.find((candidate) => candidate.downloadId === id);
  return slot ? slot.i : null;
}

function referrerIsGemini(referrer) {
  if (typeof referrer !== "string" || referrer.length === 0) return false;
  try {
    return new URL(referrer).origin === `https://${GEMINI_HOST}`;
  } catch {
    return false;
  }
}

/**
 * Create one capture session state machine. `now` is injectable so unit tests
 * never sleep.
 */
export function createMediaCapture({ now = Date.now } = {}) {
  let session = null;

  function active() {
    return session !== null && now() < session.deadlineAt;
  }

  function addFlag(flag) {
    if (session !== null && typeof flag === "string" && flag.length > 0) session.flags.add(flag);
  }

  function markFailed(slot, flag) {
    if (!slot || slot.terminal) return;
    slot.terminal = true;
    slot.ok = false;
    slot.flag = flag;
    addFlag(flag);
  }

  function prepare(input = {}) {
    const { token, jobId, tabId, slots, deadlineAt, flags } = input;
    if (typeof token !== "string" || token.length === 0) return { ok: false, error: "bad_token" };
    if (active()) return { ok: false, error: "capture_busy" };
    if (session !== null) session = null; // an expired session is discarded
    if (!Array.isArray(slots) || slots.length === 0) return { ok: false, error: "bad_slots" };

    const at = Number.isFinite(deadlineAt) ? deadlineAt : now() + MEDIA_LIMITS.TIMEOUT_MS.hard;
    const normalized = [];
    const seen = new Set();
    for (const raw of slots) {
      if (normalized.length >= MEDIA_LIMITS.MAX_ITEMS) break;
      if (raw === null || typeof raw !== "object") continue;
      const i = Number.isInteger(raw.i) ? raw.i : normalized.length;
      if (i < 0 || normalized.some((slot) => slot.i === i)) continue;
      const url = typeof raw.url === "string" ? raw.url.slice(0, MEDIA_LIMITS.MAX_URL_LENGTH) : "";
      const kind = ["image", "video", "audio"].includes(raw.kind)
        ? raw.kind
        : mimeKind(raw.mime) ?? "file";
      const key = `${kind}\u0000${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({
        i,
        url,
        kind,
        mime: typeof raw.mime === "string" ? raw.mime.slice(0, 128) : "",
        alt: typeof raw.alt === "string" ? raw.alt.slice(0, 200) : "",
        width: positiveInt(raw.width),
        height: positiveInt(raw.height),
        mode: DOWNLOAD_MODES.has(raw.mode) ? raw.mode : "skip",
        claimed: false,
        downloadId: null,
        terminal: false,
        ok: false,
        flag: null,
        path: null,
        bytes: null,
        sha256: null,
      });
    }
    if (normalized.length === 0) return { ok: false, error: "bad_slots" };

    session = {
      token,
      jobId: typeof jobId === "string" && jobId.length > 0 ? jobId.slice(0, 128) : "job",
      tabId: Number.isInteger(tabId) ? tabId : null,
      deadlineAt: at,
      startedAt: now(),
      expired: false,
      slots: normalized,
      flags: new Set(),
      nativeBytes: 0,
      blobBytes: 0,
    };
    if (Array.isArray(flags)) {
      for (const flag of flags) addFlag(flag);
    }
    // A slot the worker cannot serve is terminal immediately: it must not hold
    // the capture until the deadline. The content keeps its URL-only entry.
    for (const slot of normalized) {
      if (slot.mode !== "skip") continue;
      slot.terminal = true;
      slot.ok = false;
      slot.flag = "media_unavailable";
    }
    return {
      ok: true,
      token,
      deadlineAt: at,
      slots: normalized.map((slot) => ({ i: slot.i, mode: slot.mode })),
    };
  }

  /**
   * Synchronous claim for downloads.onDeterminingFilename. Never claims a
   * download that is not ours to reroute: extension downloads, incognito,
   * dangerous verdicts, non-allowlisted URLs, or an already claimed item.
   */
  function claim(item) {
    if (!active() || item === null || typeof item !== "object") return { claimed: false };
    const byExtension = item.byExtensionId;
    if (Array.isArray(byExtension) ? byExtension.length > 0 : typeof byExtension === "string" && byExtension.length > 0) {
      return { claimed: false };
    }
    if (item.incognito === true) return { claimed: false };
    if (typeof item.danger === "string" && !ALLOWED_DANGER.has(item.danger)) return { claimed: false };

    const id = intOrNull(item.id);
    if (id !== null && session.slots.some((slot) => slot.downloadId === id)) return { claimed: false };
    const url = typeof item.url === "string" && item.url.length > 0
      ? item.url
      : typeof item.finalUrl === "string"
        ? item.finalUrl
        : "";
    if (!isAllowedMediaUrl(url)) return { claimed: false };

    const candidates = session.slots.filter((slot) => !slot.claimed && !slot.terminal && slot.mode === "download");
    let slot = candidates.find((candidate) => candidate.url === url) ?? null;
    if (slot === null) {
      if (!referrerIsGemini(item.referrer)) return { claimed: false };
      const kind = mimeKind(item.mime);
      const compatible = candidates.filter(
        (candidate) => kind === null || candidate.kind === kind || candidate.kind === "file",
      );
      if (compatible.length !== 1) return { claimed: false };
      slot = compatible[0];
    }
    slot.claimed = true;
    if (id !== null) slot.downloadId = id;
    return {
      claimed: true,
      suggestion: {
        filename: mediaRelativePath({
          jobId: session.jobId,
          index: slot.i,
          kind: slot.kind,
          mime: slot.mime || item.mime,
          url,
        }),
        conflictAction: "uniquify",
      },
      slot: { i: slot.i },
    };
  }

  /** Record a download id started by the worker itself (offscreen blob path). */
  function trackDownload(i, downloadId) {
    if (session === null) return false;
    const slot = session.slots.find((candidate) => candidate.i === i);
    if (!slot || slot.terminal) return false;
    slot.claimed = true;
    slot.downloadId = intOrNull(downloadId);
    return true;
  }

  /** Interpret a downloads.onChanged delta. The caller performs the actions. */
  function noteDelta(delta) {
    const out = { needsMetadata: [], overLimit: [], interrupted: [] };
    if (session === null || delta === null || typeof delta !== "object") return out;
    const index = slotIndexById(session, delta.id);
    if (index === null) return out;
    const slot = session.slots.find((candidate) => candidate.i === index);
    if (!slot || slot.terminal) return out;

    const state = delta.state !== null && typeof delta.state === "object" ? delta.state.current : delta.state;
    if (state === "interrupted") {
      out.interrupted.push(delta.id);
      return out;
    }
    if (state === "complete") {
      out.needsMetadata.push(delta.id);
      return out;
    }
    const size = delta.fileSize !== null && typeof delta.fileSize === "object" ? delta.fileSize.current : delta.fileSize;
    if (
      Number.isFinite(size) &&
      (size > MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_ITEM ||
        session.nativeBytes + size > MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_JOB)
    ) {
      out.overLimit.push(delta.id);
    }
    return out;
  }

  /**
   * Validate a completed download against the final URL host, size caps and
   * danger/existence rules. Returns `{accepted, flag?, remove?}`.
   * `allowedBlobUrl` is the exact object URL this worker created for a blob
   * download: its chrome-extension origin is not a Gemini host, but it is the
   * only non-Gemini URL a capture may accept.
   */
  function noteMetadata(id, item, { allowedBlobUrl = null } = {}) {
    if (session === null || item === null || typeof item !== "object") return { accepted: false };
    const index = slotIndexById(session, id);
    if (index === null) return { accepted: false };
    const slot = session.slots.find((candidate) => candidate.i === index);
    if (!slot || slot.terminal) return { accepted: false };

    const finalUrl = typeof item.finalUrl === "string" && item.finalUrl.length > 0
      ? item.finalUrl
      : typeof item.url === "string"
        ? item.url
        : "";
    const isOwnBlob = typeof allowedBlobUrl === "string" && allowedBlobUrl.length > 0 && finalUrl === allowedBlobUrl;
    if (!isOwnBlob && !isAllowedMediaUrl(finalUrl)) {
      return { accepted: false, flag: "media_host_rejected", remove: true };
    }
    if (typeof item.danger === "string" && !ALLOWED_DANGER.has(item.danger)) {
      return { accepted: false, flag: "media_download_blocked", remove: false };
    }
    if (item.exists === false) return { accepted: false, flag: "media_download_blocked", remove: false };

    const size = Number.isFinite(item.fileSize) ? Math.max(0, Math.trunc(item.fileSize)) : 0;
    if (
      size > MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_ITEM ||
      session.nativeBytes + size > MEDIA_LIMITS.MAX_NATIVE_BYTES_PER_JOB
    ) {
      return { accepted: false, flag: "media_too_large", remove: true };
    }
    const rawPath = typeof item.filename === "string" && item.filename.length > 0 ? item.filename : null;
    if (rawPath === null) return { accepted: false, flag: "media_download_failed" };
    const path = validateCapturedPath(rawPath, slot, session, { requireLayout: !isOwnBlob });
    if (path === null) return { accepted: false, flag: "media_path_rejected", remove: true };
    const mimeFlag = validateNativeMime(item, slot);
    if (mimeFlag !== null) return { accepted: false, flag: mimeFlag, remove: true };

    slot.ok = true;
    slot.terminal = true;
    slot.flag = null;
    slot.path = path;
    slot.mime = typeof item.mime === "string" && item.mime.length > 0 ? item.mime : slot.mime || "application/octet-stream";
    slot.bytes = size;
    session.nativeBytes += size;
    return { accepted: true, path, mime: slot.mime, bytes: size };
  }

  /** Enrich a completed blob download with hash/dimensions from the offscreen document. */
  function attachBlob(i, meta = {}) {
    if (session === null) return;
    const slot = session.slots.find((candidate) => candidate.i === i);
    if (!slot || !slot.ok) return;
    if (typeof meta.sha256 === "string" && /^[0-9a-f]{64}$/.test(meta.sha256)) slot.sha256 = meta.sha256;
    if (Number.isInteger(meta.width) && meta.width > 0) slot.width = meta.width;
    if (Number.isInteger(meta.height) && meta.height > 0) slot.height = meta.height;
    if (typeof meta.mime === "string" && meta.mime.length > 0) slot.mime = meta.mime;
    if (Number.isFinite(meta.bytes) && meta.bytes >= 0) {
      slot.bytes = Math.trunc(meta.bytes);
      session.blobBytes += slot.bytes;
    }
  }

  function fail(i, code) {
    if (session === null) return;
    const slot = session.slots.find((candidate) => candidate.i === i);
    markFailed(slot, typeof code === "string" && code.length > 0 ? code : "media_capture_failed");
  }

  /** Deadline expiry: every pending slot times out; in-progress ids are returned. */
  function expire() {
    if (session === null || session.expired) return { cancelledIds: [] };
    session.expired = true;
    const cancelledIds = session.slots
      .filter((slot) => slot.claimed && !slot.terminal && slot.downloadId !== null)
      .map((slot) => slot.downloadId);
    for (const slot of session.slots) markFailed(slot, "media_capture_timeout");
    return { cancelledIds };
  }

  function outcome() {
    if (session === null) return { pending: false, media: [], flags: [], token: null };
    const pending = session.slots.some((slot) => !slot.terminal);
    const media = session.slots.map((slot) => {
      if (!slot.ok) return { i: slot.i, ok: false, flag: slot.flag ?? "media_capture_failed" };
      const entry = { i: slot.i, ok: true, kind: slot.kind, path: slot.path, mime: slot.mime };
      if (Number.isInteger(slot.width)) entry.width = slot.width;
      if (Number.isInteger(slot.height)) entry.height = slot.height;
      if (Number.isFinite(slot.bytes)) entry.bytes = slot.bytes;
      if (typeof slot.sha256 === "string") entry.sha256 = slot.sha256;
      return entry;
    });
    const okCount = media.filter((entry) => entry.ok).length;
    const flags = new Set(session.flags);
    if (okCount > 0 && okCount < media.length) flags.add("media_partial");
    return { pending, media, flags: [...flags], token: session.token };
  }

  /** Clear the session; returns ids of claimed downloads still in progress. */
  function release() {
    if (session === null) return { cancelledIds: [] };
    const cancelledIds = session.slots
      .filter((slot) => slot.claimed && !slot.terminal && slot.downloadId !== null)
      .map((slot) => slot.downloadId);
    session = null;
    return { cancelledIds };
  }

  function snapshot() {
    if (session === null) return null;
    return {
      token: session.token,
      jobId: session.jobId,
      tabId: session.tabId,
      deadlineAt: session.deadlineAt,
      startedAt: session.startedAt,
      expired: session.expired,
      flags: [...session.flags],
      slots: session.slots.map((slot) => ({
        i: slot.i,
        url: slot.url,
        kind: slot.kind,
        mime: slot.mime,
        mode: slot.mode,
        claimed: slot.claimed,
        downloadId: slot.downloadId,
        terminal: slot.terminal,
        ok: slot.ok,
        flag: slot.flag,
        path: slot.path,
      })),
    };
  }

  return {
    prepare,
    claim,
    trackDownload,
    noteDelta,
    noteMetadata,
    attachBlob,
    fail,
    expire,
    outcome,
    release,
    snapshot,
  };
}
