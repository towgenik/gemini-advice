/**
 * Structured, redacted logging for the gemini-advice bridge.
 *
 * Logs are metadata only: ids, stages, durations, error codes. `redact()`
 * removes values under sensitive keys (token, cookie, authorization, prompt,
 * answer, body, secrets, ...) before anything is serialized, and strings are
 * truncated so a stray page dump or prompt cannot flood the output.
 *
 * There are no timers here. The optional file sink is a plain append with a
 * size cap checked at write time, so logging never keeps a process alive and
 * never polls.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/** Severity names and their numeric weights. */
export const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });

/** Replacement value for anything redacted. */
export const REDACTED = "[redacted]";

const O_CLOEXEC = constants.O_CLOEXEC ?? 0;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_STRING = 2000;
const DEFAULT_MAX_ARRAY = 100;
const DEFAULT_MAX_KEYS = 100;
const DEFAULT_MAX_DEPTH = 6;
const MAX_MESSAGE_CHARS = 500;

// Whole key-name segments that always mean sensitive data.
const SENSITIVE_SEGMENTS = new Set([
  "token",
  "tokens",
  "secret",
  "secrets",
  "cookie",
  "cookies",
  "authorization",
  "auth",
  "password",
  "passwd",
  "credential",
  "credentials",
  "prompt",
  "prompts",
  "answer",
  "answers",
  "body",
]);

// Multi-word keys that only read as sensitive when joined.
const SENSITIVE_COMPOUNDS = new Set([
  "apikey",
  "privatekey",
  "secretkey",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "setcookie",
]);

const CREDENTIAL_RE = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]+/gi;

function keySegments(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

/**
 * True when a field name denotes secret or user-content data. Matching is by
 * whole key segments (`authToken`, `request-body`, `secrets`) so `author` or
 * `tokenizer` are not over-redacted.
 */
export function isSensitiveKey(key) {
  const segments = keySegments(key);
  if (segments.some((segment) => SENSITIVE_SEGMENTS.has(segment))) return true;
  return SENSITIVE_COMPOUNDS.has(segments.join(""));
}

function redactText(value, maxChars) {
  const text = value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value;
  return text.replace(CREDENTIAL_RE, (match, scheme) => `${scheme} ${REDACTED}`);
}

/**
 * Recursively copy a log value with sensitive fields replaced by
 * `[redacted]`, strings truncated/credential-scrubbed, depth and breadth
 * capped, binary blobs summarized, and cycles replaced by `[circular]`.
 *
 * @param {unknown} value
 * @param {{maxDepth?: number, maxString?: number, maxArray?: number, maxKeys?: number}} [options]
 * @returns {unknown} JSON-safe value
 */
export function redact(value, options = {}) {
  const settings = {
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxString: options.maxString ?? DEFAULT_MAX_STRING,
    maxArray: options.maxArray ?? DEFAULT_MAX_ARRAY,
    maxKeys: options.maxKeys ?? DEFAULT_MAX_KEYS,
  };
  return redactValue(value, 0, settings, new Set());
}

function redactValue(value, depth, settings, seen) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === "number" || type === "boolean") return value;
  if (type === "bigint") return `${value}n`;
  if (type === "string") return redactText(value, settings.maxString);
  if (type === "symbol") return String(value);
  if (type === "function") return "[function]";
  if (depth > settings.maxDepth) return "[max-depth]";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "[invalid date]" : value.toISOString();
  if (value instanceof Error) {
    const out = {
      name: String(value.name ?? "Error"),
      message: redactText(String(value.message ?? ""), settings.maxString),
    };
    if (typeof value.code === "string" || typeof value.code === "number") out.code = value.code;
    return out;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[binary ${value.byteLength} bytes]`;
  }
  if (seen.has(value)) return "[circular]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value
        .slice(0, settings.maxArray)
        .map((item) => redactValue(item, depth + 1, settings, seen));
      if (value.length > settings.maxArray) items.push(`[${value.length - settings.maxArray} more items]`);
      return items;
    }
    if (value instanceof Map) {
      const out = {};
      let count = 0;
      for (const [key, item] of value) {
        if (count >= settings.maxKeys) break;
        count += 1;
        const name = String(key);
        out[name] = isSensitiveKey(name) ? REDACTED : redactValue(item, depth + 1, settings, seen);
      }
      return out;
    }
    if (value instanceof Set) {
      return redactValue([...value], depth + 1, settings, seen);
    }
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (count >= settings.maxKeys) {
        out["…"] = "truncated";
        break;
      }
      count += 1;
      out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1, settings, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Generate an opaque request id for correlation across log lines.
 *
 * @returns {string} RFC 4122 UUID
 */
export function newRequestId() {
  return randomUUID();
}

function resolveLevel(level) {
  if (typeof level === "number" && Number.isFinite(level)) return level;
  if (typeof level === "string" && Object.hasOwn(LEVELS, level.toLowerCase())) {
    return LEVELS[level.toLowerCase()];
  }
  throw new TypeError(`createLogger: unknown level ${String(level)}`);
}

function fieldsOf(value) {
  if (value === undefined || value === null) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  return { detail: value };
}

function formatText(record) {
  const { ts, level, msg, ...fields } = record;
  let line = `${ts} ${String(level).toUpperCase()} ${msg}`;
  for (const [key, value] of Object.entries(fields)) {
    line += ` ${key}=${JSON.stringify(value)}`;
  }
  return line;
}

/**
 * Create a logger.
 *
 * @param {{
 *   level?: string | number,
 *   stderr?: {write(chunk: string): unknown},
 *   filePath?: string,
 *   maxBytes?: number,
 *   format?: "json" | "text",
 *   fields?: Record<string, unknown>
 * }} [options]
 * @returns {{
 *   level: string | number,
 *   debug(message: string, fields?: object): void,
 *   info(message: string, fields?: object): void,
 *   warn(message: string, fields?: object): void,
 *   error(message: string, fields?: object): void,
 *   log(level: string, message: string, fields?: object): void,
 *   child(fields?: object): ReturnType<typeof createLogger>
 * }}
 */
export function createLogger({
  level = "info",
  stderr = process.stderr,
  filePath,
  maxBytes = DEFAULT_MAX_BYTES,
  format = "json",
  fields = {},
} = {}) {
  const threshold = resolveLevel(level);
  if (format !== "json" && format !== "text") {
    throw new TypeError(`createLogger: format must be "json" or "text"`);
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new TypeError("createLogger: maxBytes must be a non-negative number");
  }
  const bound = fieldsOf(fields);
  const fileSink = typeof filePath === "string" && filePath.length > 0 ? filePath : null;

  function writeToStderr(line) {
    if (!stderr || typeof stderr.write !== "function") return;
    try {
      stderr.write(line);
    } catch {
      // Logging must never throw into the bridge.
    }
  }

  function writeToFile(line) {
    if (fileSink === null) return;
    let fd;
    try {
      mkdirSync(path.dirname(fileSink), { recursive: true, mode: 0o700 });
      fd = openSync(
        fileSink,
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | O_NOFOLLOW | O_CLOEXEC,
        0o600,
      );
      const stats = fstatSync(fd);
      if (!stats.isFile()) return;
      if ((stats.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
      const bytes = Buffer.byteLength(line);
      // Checked at write time (never polled): once the cap would be crossed,
      // the file is truncated in place.
      if (maxBytes > 0 && stats.size > 0 && stats.size + bytes > maxBytes) {
        ftruncateSync(fd, 0);
      }
      writeSync(fd, line);
    } catch {
      // A broken log sink must not break the bridge.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  function emit(levelName, message, extra) {
    if (LEVELS[levelName] < threshold) return;
    const safeFields = redact({ ...bound, ...fieldsOf(extra) });
    const record = {
      ts: new Date().toISOString(),
      level: levelName,
      msg: redactText(String(message ?? ""), MAX_MESSAGE_CHARS),
    };
    for (const [key, value] of Object.entries(safeFields)) {
      // Reserved keys cannot be spoofed by a field.
      if (key === "ts" || key === "level" || key === "msg") continue;
      record[key] = value;
    }

    let line;
    try {
      line = format === "text" ? `${formatText(record)}\n` : `${JSON.stringify(record)}\n`;
    } catch {
      line = `${JSON.stringify({ ts: record.ts, level: levelName, msg: "log serialization failed" })}\n`;
    }
    writeToStderr(line);
    writeToFile(line);
  }

  const logger = {
    level,
    debug: (message, extra) => emit("debug", message, extra),
    info: (message, extra) => emit("info", message, extra),
    warn: (message, extra) => emit("warn", message, extra),
    error: (message, extra) => emit("error", message, extra),
    log(levelName, message, extra) {
      const name = String(levelName).toLowerCase();
      if (!Object.hasOwn(LEVELS, name)) {
        throw new TypeError(`logger.log: unknown level ${String(levelName)}`);
      }
      emit(name, message, extra);
    },
    child(extraFields = {}) {
      return createLogger({
        level,
        stderr,
        filePath: fileSink ?? undefined,
        maxBytes,
        format,
        fields: { ...bound, ...fieldsOf(extraFields) },
      });
    },
  };
  return logger;
}

let defaultLogger = null;

/**
 * Log one redacted line on stderr through a lazily created default logger.
 *
 * Convenience for modules that only need an event line; use `createLogger`
 * when a level, file sink or bound fields are needed. An optional `level`
 * field selects the severity (`info` when absent or unknown).
 *
 * @param {string} event
 * @param {object} [fields]
 */
export function log(event, fields) {
  defaultLogger ??= createLogger({ level: "info" });
  let levelName = "info";
  let extra = fields;
  if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
    const { level, ...rest } = fields;
    if (typeof level === "string" && Object.hasOwn(LEVELS, level.toLowerCase())) {
      levelName = level.toLowerCase();
    }
    extra = rest;
  }
  defaultLogger.log(levelName, String(event ?? ""), extra);
}
