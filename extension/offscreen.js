// Offscreen BLOBS document: materialize generated-media bytes into object
// URLs, hash them, and measure image dimensions. It never downloads anything
// itself and never reads page data; the service worker owns the downloads API
// and revokes every URL when its download is terminal.

import {
  MEDIA_LIMITS,
  isAllowedBlobMime,
  mimeKind,
  sniffMediaBytes,
} from "./lib/media.js";

const runtime = globalThis.browser?.runtime ?? globalThis.chrome?.runtime ?? null;

/**
 * Declared MIME aliases that name the same type as the sniffer's canonical
 * value. Anything not listed must match the sniffed type exactly.
 */
const MIME_ALIASES = Object.freeze({
  "image/jpg": "image/jpeg",
  "image/x-png": "image/png",
  "audio/mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "video/x-matroska": "video/webm",
});

function canonicalMime(value) {
  const base = typeof value === "string" ? value.split(";")[0].trim().toLowerCase() : "";
  return MIME_ALIASES[base] ?? base;
}

/** id -> {url, bytes, mime}; every object URL is revoked on unload. */
const retained = new Map();

const IMAGE_MEASURE_TIMEOUT_MS = 3000;

function base64DecodedLength(value) {
  if (typeof value !== "string" || value.length === 0) return -1;
  const text = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return -1;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (text.length / 4) * 3 - padding;
}

function decodeBase64(value) {
  const binary = atob(value.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return undefined;
  const digest = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function measureImage(url) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), IMAGE_MEASURE_TIMEOUT_MS);
    const image = new Image();
    image.onload = () => finish({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => finish(null);
    image.src = url;
  });
}

async function createBlob(message) {
  const id = typeof message.id === "string" && message.id.length > 0 ? message.id.slice(0, 64) : null;
  const mime = typeof message.mime === "string" ? message.mime.slice(0, 128) : "";
  const dataBase64 = typeof message.dataBase64 === "string" ? message.dataBase64 : "";
  if (id === null) return { ok: false, error: "bad_id" };
  if (!isAllowedBlobMime(mime)) return { ok: false, error: "bad_mime" };

  const kind = mimeKind(mime) ?? "image";
  const cap = MEDIA_LIMITS.MAX_BLOB_BYTES[kind] ?? MEDIA_LIMITS.MAX_BLOB_BYTES.image;
  const decodedLength = base64DecodedLength(dataBase64);
  if (decodedLength <= 0) return { ok: false, error: "bad_blob" };
  if (decodedLength > cap) return { ok: false, error: "too_large" };

  let bytes;
  try {
    bytes = decodeBase64(dataBase64);
  } catch {
    return { ok: false, error: "bad_blob" };
  }
  if (bytes.length !== decodedLength) return { ok: false, error: "bad_blob" };

  const sniffed = sniffMediaBytes(bytes);
  if (sniffed === null) return { ok: false, error: "bad_blob" };
  const declared = canonicalMime(mime);
  const detected = canonicalMime(sniffed.mime);
  // WebM is one EBML container for audio and video: the sniffer cannot tell an
  // audio-only stream from a video one, so the declared kind is authoritative
  // there. Every other type must match exactly (same family is not enough:
  // image/png bytes declared as image/jpeg are a mismatch).
  const sharedContainer =
    sniffed.ext === "webm" &&
    (mimeKind(declared) === "audio" || mimeKind(declared) === "video");
  if (declared !== detected && !sharedContainer) {
    return { ok: false, error: "bad_mime" };
  }

  const effectiveMime = sharedContainer ? declared : detected;
  const sha256 = await sha256Hex(bytes);
  const blob = new Blob([bytes], { type: effectiveMime });
  const url = URL.createObjectURL(blob);
  let width;
  let height;
  if (mimeKind(effectiveMime) === "image") {
    const measured = await measureImage(url);
    if (measured) {
      width = measured.width;
      height = measured.height;
    }
  }
  retained.set(id, { url, bytes: bytes.length, mime: effectiveMime });
  const reply = { ok: true, url, bytes: bytes.length, mime: effectiveMime };
  if (typeof sha256 === "string") reply.sha256 = sha256;
  if (width !== undefined) reply.width = width;
  if (height !== undefined) reply.height = height;
  return reply;
}

function revokeBlob(message) {
  const id = typeof message.id === "string" ? message.id : null;
  if (id === null) return { ok: false, error: "bad_id" };
  const entry = retained.get(id);
  if (entry) {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // already revoked
    }
    retained.delete(id);
  }
  return { ok: true };
}

async function handle(message) {
  switch (message.type) {
    case "GA_BLOB_CREATE":
      return createBlob(message);
    case "GA_BLOB_REVOKE":
      return revokeBlob(message);
    default:
      return { ok: false, error: "unknown_message" };
  }
}

function revokeAll() {
  for (const entry of retained.values()) {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // best effort
    }
  }
  retained.clear();
}

globalThis.addEventListener?.("pagehide", revokeAll);
globalThis.addEventListener?.("unload", revokeAll);

if (runtime !== null) {
  runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message === null || typeof message !== "object" || message.target !== "offscreen") return false;
    if (sender && sender.id !== runtime.id) {
      sendResponse({ ok: false, error: "unauthorized" });
      return false;
    }
    handle(message).then(
      (reply) => sendResponse(reply),
      () => sendResponse({ ok: false, error: "internal_error" }),
    );
    return true;
  });
}
