/**
 * Runtime configuration and secure path/token helpers for the gemini-advice
 * bridge.
 *
 * Shared by the native host, the MCP stdio proxy and the installer. Pure Node
 * ESM with zero dependencies beyond Node builtins; it never reads the user's
 * browser profile, cookies or Gemini session data. It only computes the
 * bridge's own paths and handles its own runtime directory and auth token.
 *
 * Path layout (every XDG variable is optional):
 *
 *   configRoot  = $XDG_CONFIG_HOME            | ~/.config
 *   dataDir     = $XDG_DATA_HOME/gemini-advice | ~/.local/share/gemini-advice
 *   stateDir    = $XDG_STATE_HOME/gemini-advice | ~/.local/state/gemini-advice
 *   runtimeDir  = $GEMINI_ADVICE_RUNTIME_DIR
 *               | $XDG_RUNTIME_DIR/gemini-advice
 *               | <dataDir>/run                        (fallback)
 *   socketPath  = <runtimeDir>/bridge.sock
 *   tokenPath   = <runtimeDir>/token
 *   launcherPath = <dataDir>/launch-host.sh
 *
 * Security invariants enforced here: the runtime directory is a real 0700
 * directory, and the token is a 0600 (or stricter) regular file, never a
 * symlink, containing at least 32 printable ASCII characters.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Stable application name used for directories and the MCP server id. */
export const APP_NAME = "gemini-advice";

/** Native-messaging host name (also the host manifest file name without `.json`). */
export const HOST_NAME = "com.gemini.advice";

/** Launcher file name under the data directory (shared by the installer and config). */
export const LAUNCHER_FILE_NAME = "launch-host.sh";

/** Token file name under the runtime directory. */
export const TOKEN_FILE_NAME = "token";

/** Broker socket file name under the runtime directory. */
export const SOCKET_FILE_NAME = "bridge.sock";

/** Repository root: this module lives in `<root>/bridge/config.mjs`. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Chromium manifest template whose public `key` pins the extension ID. */
export const EXTENSION_MANIFEST_PATH = path.join(REPO_ROOT, "manifests", "chrome.json");

// Not every platform defines these; on Linux they all exist.
const O_CLOEXEC = constants.O_CLOEXEC ?? 0;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

/** Minimum meaningful token: 32 printable ASCII characters. */
const MIN_TOKEN_CHARS = 32;

/**
 * Bridge-runtime limits. Wire/frame caps live in `protocol.mjs`.
 *
 * Concurrency defaults follow the tested multi-request budget: three prompt
 * slots plus control-plane headroom. `controlReserveSlots` is reserved for
 * status/result/approve so a full prompt lane cannot starve control calls.
 */
export const LIMITS = Object.freeze({
  maxInflight: 8,
  maxInflightPerClient: 6,
  controlReserveSlots: 2,
  socketBacklog: 16,
  minTokenChars: MIN_TOKEN_CHARS,
  maxTokenBytes: 4096,
  defaultLogMaxBytes: 1024 * 1024,
});

/** Hard upper bound accepted by the bridge frame validator for maxInflight. */
export const MAX_INFLIGHT_CEILING = 64;

/**
 * Typed configuration error. `code` is a stable machine-readable string such
 * as `token_missing`, `token_insecure`, `token_invalid`,
 * `runtime_dir_invalid`, `manifest_missing_key` or `token_write_failed`.
 */
export class ConfigError extends Error {
  constructor(code, message, options = undefined) {
    super(message, options);
    this.name = "ConfigError";
    this.code = code;
  }
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function absoluteEnv(env, name) {
  const value = nonEmptyString(env?.[name]);
  return value === undefined || !path.isAbsolute(value) ? undefined : value;
}

/**
 * Compute every path the bridge uses from an environment and home directory.
 *
 * `env` and `home` are injectable so tests never touch the real home
 * directory. Relative XDG values are ignored, as the XDG spec requires.
 *
 * @param {{env?: Record<string, string | undefined>, home?: string}} [options]
 * @returns {{
 *   runtimeDir: string, socketPath: string, tokenPath: string,
 *   configRoot: string, configDir: string,
 *   nativeHostDir: string, nativeHostDirs: Record<string, string>,
 *   manifestPath: string, dataDir: string, stateDir: string,
 *   cacheDir: string, logPath: string, launcherPath: string
 * }}
 */
export function pathsFor({ env = process.env, home = os.homedir() } = {}) {
  if (env === null || typeof env !== "object") throw new TypeError("pathsFor: env must be an object");
  if (typeof home !== "string" || home.length === 0) {
    throw new TypeError("pathsFor: home must be a non-empty string");
  }

  const configHome = absoluteEnv(env, "XDG_CONFIG_HOME") ?? path.join(home, ".config");
  const dataHome = absoluteEnv(env, "XDG_DATA_HOME") ?? path.join(home, ".local", "share");
  const stateHome = absoluteEnv(env, "XDG_STATE_HOME") ?? path.join(home, ".local", "state");
  const cacheHome = absoluteEnv(env, "XDG_CACHE_HOME") ?? path.join(home, ".cache");
  const runtimeHome = absoluteEnv(env, "XDG_RUNTIME_DIR");
  const runtimeOverride = nonEmptyString(env.GEMINI_ADVICE_RUNTIME_DIR);

  const dataDir = path.join(dataHome, APP_NAME);
  const stateDir = path.join(stateHome, APP_NAME);
  const cacheDir = path.join(cacheHome, APP_NAME);
  const runtimeDir =
    runtimeOverride !== undefined
      ? path.resolve(runtimeOverride)
      : runtimeHome !== undefined
        ? path.join(runtimeHome, APP_NAME)
        : path.join(dataDir, "run");

  // Chromium-family user-level native-messaging host directories.
  const nativeHostDirs = {
    "brave-origin": path.join(configHome, "BraveSoftware", "Brave-Origin", "NativeMessagingHosts"),
    brave: path.join(configHome, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
    chrome: path.join(configHome, "google-chrome", "NativeMessagingHosts"),
    chromium: path.join(configHome, "chromium", "NativeMessagingHosts"),
  };
  const nativeHostDir = nativeHostDirs["brave-origin"];

  return {
    runtimeDir,
    socketPath: path.join(runtimeDir, SOCKET_FILE_NAME),
    tokenPath: path.join(runtimeDir, TOKEN_FILE_NAME),
    configRoot: configHome,
    configDir: path.join(configHome, APP_NAME),
    nativeHostDir,
    nativeHostDirs,
    manifestPath: path.join(nativeHostDir, `${HOST_NAME}.json`),
    dataDir,
    stateDir,
    cacheDir,
    logPath: path.join(stateDir, "bridge.log"),
    launcherPath: path.join(dataDir, LAUNCHER_FILE_NAME),
  };
}

/**
 * Runtime paths for a caller that already holds a loaded configuration.
 *
 * Accepts the same options as `pathsFor`, or a `loadConfig()` result (any
 * object with a `paths` record), in which case its precomputed paths are
 * returned unchanged.
 */
export function runtimePaths(options = {}) {
  const paths = options?.paths;
  if (
    paths !== null &&
    typeof paths === "object" &&
    typeof paths.runtimeDir === "string" &&
    typeof paths.socketPath === "string" &&
    typeof paths.tokenPath === "string"
  ) {
    return paths;
  }
  return pathsFor(options);
}

/**
 * Decode a base64 public key. Accepts padded or unpadded standard base64 and
 * rejects anything that is not canonical (so a typo cannot silently decode).
 */
function decodeBase64Key(value) {
  const compact = value.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new TypeError("public key must be standard base64");
  }
  const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
  const bytes = Buffer.from(padded, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== padded) {
    throw new TypeError("public key must be standard base64");
  }
  return bytes;
}

/**
 * Derive the Chromium extension ID from a manifest `key` (base64 DER
 * SubjectPublicKeyInfo): SHA-256 of the decoded key, first 16 bytes, each
 * nibble mapped to `a`-`p`. This is exactly Chromium's `id_util` algorithm.
 *
 * @param {string} publicKeyBase64
 * @returns {string} 32-character extension ID
 */
export function deriveExtensionId(publicKeyBase64) {
  if (typeof publicKeyBase64 !== "string") {
    throw new TypeError("deriveExtensionId: public key must be a base64 string");
  }
  const der = decodeBase64Key(publicKeyBase64);
  const digest = createHash("sha256").update(der).digest();
  let id = "";
  for (let index = 0; index < 16; index += 1) {
    const byte = digest[index];
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

/**
 * Read a Chromium manifest template and derive its pinned extension ID.
 *
 * @param {string} manifestPath
 * @returns {string}
 * @throws {ConfigError} `manifest_unreadable`, `manifest_invalid`,
 *   `manifest_missing_key` or `manifest_invalid_key`
 */
export function resolveExtensionIdFromManifest(manifestPath) {
  if (typeof manifestPath !== "string" || manifestPath.length === 0) {
    throw new TypeError("resolveExtensionIdFromManifest: manifestPath must be a non-empty string");
  }
  let source;
  try {
    source = readFileSync(manifestPath, "utf8");
  } catch (error) {
    throw new ConfigError(
      "manifest_unreadable",
      `cannot read manifest at ${manifestPath}: ${error.code ?? error.message}`,
      { cause: error },
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch (error) {
    throw new ConfigError("manifest_invalid", `manifest at ${manifestPath} is not valid JSON`, {
      cause: error,
    });
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new ConfigError("manifest_invalid", `manifest at ${manifestPath} must be a JSON object`);
  }
  if (typeof manifest.key !== "string" || manifest.key.trim().length === 0) {
    throw new ConfigError("manifest_missing_key", `manifest at ${manifestPath} has no "key"`);
  }
  try {
    return deriveExtensionId(manifest.key);
  } catch (error) {
    throw new ConfigError("manifest_invalid_key", `manifest at ${manifestPath} has an invalid "key"`, {
      cause: error,
    });
  }
}

function tokenTextProblem(value) {
  if (typeof value !== "string") return "token must be a string";
  if (value.length < MIN_TOKEN_CHARS) return `token must be at least ${MIN_TOKEN_CHARS} characters`;
  if (!/^[\x21-\x7e]+$/.test(value)) return "token must be printable ASCII without whitespace";
  return null;
}

function validateTokenText(value) {
  const problem = tokenTextProblem(value);
  if (problem !== null) throw new ConfigError("token_invalid", problem);
  return value;
}

/**
 * Normalize token text read from disk. The installer writes a bare token and
 * `writeTokenAtomic` appends a trailing newline, so both must compare equal.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeTokenText(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Check token text after trimming surrounding whitespace.
 *
 * @param {unknown} value
 * @returns {string | null} a human-readable problem, or null when valid
 */
export function tokenProblem(value) {
  return tokenTextProblem(normalizeTokenText(value));
}

/**
 * Generate a fresh bridge token: 32 random bytes, base64url (43 characters).
 *
 * @param {number} [bytes]
 * @returns {string}
 */
export function generateToken(bytes = 32) {
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 512) {
    throw new RangeError("generateToken: bytes must be an integer between 16 and 512");
  }
  return randomBytes(bytes).toString("base64url");
}

/**
 * Resolve a token path from a string, `{tokenPath}`, a `loadConfig()` result
 * (`{paths: {tokenPath}}`) or a bare runtime record (`{runtimeDir}`).
 */
function resolveTokenPath(target) {
  if (typeof target === "string") return target;
  if (target === null || typeof target !== "object") return undefined;
  if (typeof target.tokenPath === "string" && target.tokenPath.length > 0) return target.tokenPath;
  const paths = target.paths;
  if (
    paths !== null &&
    typeof paths === "object" &&
    typeof paths.tokenPath === "string" &&
    paths.tokenPath.length > 0
  ) {
    return paths.tokenPath;
  }
  if (typeof target.runtimeDir === "string" && target.runtimeDir.length > 0) {
    return path.join(target.runtimeDir, TOKEN_FILE_NAME);
  }
  return undefined;
}

/**
 * Read and validate the bridge token.
 *
 * The file must be a regular file (never a symlink, FIFO or directory), must
 * not be accessible by group or others (the installer writes 0600), and must
 * contain at least 32 printable ASCII characters (surrounding whitespace is
 * trimmed).
 *
 * @param {{tokenPath: string} | {paths: {tokenPath: string}} | {runtimeDir: string} | string} [target]
 * @returns {string}
 * @throws {ConfigError} `token_missing`, `token_insecure`, `token_invalid` or
 *   `token_unreadable`
 */
export function readToken(target = {}) {
  const tokenPath = resolveTokenPath(target);
  if (tokenPath === undefined) {
    throw new TypeError("readToken: tokenPath must be a non-empty string");
  }

  let linkStats;
  try {
    linkStats = lstatSync(tokenPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new ConfigError("token_missing", `bridge token not found at ${tokenPath}`, { cause: error });
    }
    throw new ConfigError(
      "token_unreadable",
      `cannot inspect bridge token at ${tokenPath}: ${error.code ?? error.message}`,
      { cause: error },
    );
  }
  if (linkStats.isSymbolicLink()) {
    throw new ConfigError("token_insecure", `bridge token at ${tokenPath} must not be a symlink`);
  }

  let fd;
  try {
    fd = openSync(tokenPath, constants.O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new ConfigError("token_missing", `bridge token not found at ${tokenPath}`, { cause: error });
    }
    if (error.code === "ELOOP") {
      throw new ConfigError("token_insecure", `bridge token at ${tokenPath} must not be a symlink`);
    }
    throw new ConfigError(
      "token_unreadable",
      `cannot open bridge token at ${tokenPath}: ${error.code ?? error.message}`,
      { cause: error },
    );
  }

  try {
    // Re-check through the descriptor so a swap between lstat and open cannot
    // smuggle in a different file.
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new ConfigError("token_insecure", `bridge token at ${tokenPath} must be a regular file`);
    }
    const permissions = stats.mode & 0o777;
    if ((permissions & 0o077) !== 0 || (permissions & 0o400) === 0) {
      const shown = permissions.toString(8).padStart(3, "0");
      throw new ConfigError(
        "token_insecure",
        `bridge token at ${tokenPath} must be owner-only (0600), got ${shown}`,
      );
    }
    if (stats.size > LIMITS.maxTokenBytes) {
      throw new ConfigError("token_invalid", `bridge token at ${tokenPath} is too large`);
    }
    const buffer = Buffer.alloc(LIMITS.maxTokenBytes + 1);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, bytesRead).trim();
    return validateTokenText(text);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    fsyncSync(fd);
  } catch {
    // Best effort: directory fsync is not supported on every filesystem.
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

/**
 * Create (or secure) the runtime directory as a real 0700 directory.
 *
 * @param {string | {runtimeDir: string}} [target] defaults to the runtime dir
 * @returns {string} the secured directory
 * @throws {ConfigError} `runtime_dir_invalid`
 */
export function ensureRuntimeDir(target = pathsFor().runtimeDir) {
  const dir = typeof target === "string" ? target : target?.runtimeDir;
  if (typeof dir !== "string" || dir.length === 0) {
    throw new TypeError("ensureRuntimeDir: runtime directory path required");
  }

  let stats = null;
  try {
    stats = lstatSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new ConfigError(
        "runtime_dir_invalid",
        `cannot inspect runtime directory ${dir}: ${error.code ?? error.message}`,
        { cause: error },
      );
    }
  }

  if (stats !== null) {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new ConfigError("runtime_dir_invalid", `runtime path ${dir} must be a real directory`);
    }
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
      throw new ConfigError(
        "runtime_dir_invalid",
        `runtime directory ${dir} is not owned by the current user`,
      );
    }
  } else {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new ConfigError(
        "runtime_dir_invalid",
        `cannot create runtime directory ${dir}: ${error.code ?? error.message}`,
        { cause: error },
      );
    }
  }

  try {
    chmodSync(dir, 0o700);
  } catch (error) {
    throw new ConfigError(
      "runtime_dir_invalid",
      `cannot secure runtime directory ${dir}: ${error.code ?? error.message}`,
      { cause: error },
    );
  }
  return dir;
}

/**
 * Atomically write the bridge token: create an exclusive 0600 temp file in the
 * same directory with `O_EXCL | O_NOFOLLOW`, fsync it, then rename over the
 * destination. An existing token is replaced only by that atomic rename, so
 * readers never see a partial token and a symlink at the destination is
 * replaced rather than followed.
 *
 * @param {{tokenPath: string, token?: string, mode?: number}} options
 * @returns {string} the token written
 * @throws {ConfigError} `token_invalid`, `runtime_dir_invalid` or
 *   `token_write_failed`
 */
export function writeTokenAtomic({ tokenPath, token, mode = 0o600 } = {}) {
  if (typeof tokenPath !== "string" || tokenPath.length === 0) {
    throw new TypeError("writeTokenAtomic: tokenPath must be a non-empty string");
  }
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
    throw new TypeError("writeTokenAtomic: mode must be an integer permission mask");
  }
  const value = token === undefined ? generateToken() : validateTokenText(token);
  const dir = path.dirname(tokenPath);
  ensureRuntimeDir(dir);

  const tempPath = path.join(
    dir,
    `.${path.basename(tokenPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );

  let fd;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
      mode,
    );
    // open(2) applies the umask; force the exact mode before any data lands.
    fchmodSync(fd, mode);
    const payload = Buffer.from(`${value}\n`, "utf8");
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, tokenPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore: the temp file may never have been created
    }
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(
      "token_write_failed",
      `cannot write bridge token at ${tokenPath}: ${error.code ?? error.message}`,
      { cause: error },
    );
  }
  syncDirectory(dir);
  return value;
}

function boundedEnvInteger(env, name, fallback, min, max) {
  const raw = nonEmptyString(env?.[name]);
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Resolve runtime limits, honoring optional environment overrides while
 * keeping the safe defaults when a value is absent or malformed. The returned
 * object is the shared frozen `LIMITS` when no override is present.
 */
function resolveLimits(env) {
  const maxInflight = boundedEnvInteger(
    env,
    "GEMINI_ADVICE_MAX_INFLIGHT",
    LIMITS.maxInflight,
    1,
    MAX_INFLIGHT_CEILING,
  );
  const maxInflightPerClient = Math.min(
    maxInflight,
    boundedEnvInteger(
      env,
      "GEMINI_ADVICE_MAX_INFLIGHT_PER_CLIENT",
      LIMITS.maxInflightPerClient,
      1,
      MAX_INFLIGHT_CEILING,
    ),
  );
  const controlReserveSlots = Math.min(
    maxInflight,
    boundedEnvInteger(
      env,
      "GEMINI_ADVICE_CONTROL_RESERVE_SLOTS",
      LIMITS.controlReserveSlots,
      0,
      MAX_INFLIGHT_CEILING,
    ),
  );
  if (
    maxInflight === LIMITS.maxInflight &&
    maxInflightPerClient === LIMITS.maxInflightPerClient &&
    controlReserveSlots === LIMITS.controlReserveSlots
  ) {
    return LIMITS;
  }
  return Object.freeze({
    ...LIMITS,
    maxInflight,
    maxInflightPerClient,
    controlReserveSlots,
  });
}

/**
 * Assemble the bridge configuration for one process.
 *
 * The token is read when the runtime token file exists and is valid; a missing
 * token yields `token: null` (the installer may not have run yet), while an
 * existing-but-insecure token fails closed with a `ConfigError`.
 *
 * `extensionId` is the Chromium origin pin used by the native host: it comes
 * from the caller (`options.extensionId`), the environment
 * (`GEMINI_ADVICE_EXTENSION_ID`) or the public `key` in the Chromium manifest
 * template. When no manifest is available (for example a copied bridge
 * directory) it is `null` and the host falls back to a warning.
 *
 * Optional concurrency overrides are read from `GEMINI_ADVICE_MAX_INFLIGHT`,
 * `GEMINI_ADVICE_MAX_INFLIGHT_PER_CLIENT` and
 * `GEMINI_ADVICE_CONTROL_RESERVE_SLOTS` and clamped to the safe bounds.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{home?: string, extensionId?: string, extensionManifestPath?: string}} [options]
 * @returns {{
 *   appName: string, hostName: string,
 *   paths: ReturnType<typeof pathsFor>,
 *   token: string | null,
 *   extensionId: string | null,
 *   limits: typeof LIMITS
 * }}
 */
export function loadConfig(env = process.env, options = {}) {
  const paths = pathsFor({ env, home: options.home ?? os.homedir() });
  let token = null;
  try {
    token = readToken({ tokenPath: paths.tokenPath });
  } catch (error) {
    if (!(error instanceof ConfigError) || error.code !== "token_missing") throw error;
  }

  let extensionId = null;
  const requested = nonEmptyString(options.extensionId) ?? nonEmptyString(env?.GEMINI_ADVICE_EXTENSION_ID);
  if (requested !== undefined) {
    extensionId = requested;
  } else {
    try {
      extensionId = resolveExtensionIdFromManifest(
        options.extensionManifestPath ?? EXTENSION_MANIFEST_PATH,
      );
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      extensionId = null;
    }
  }

  return {
    appName: APP_NAME,
    hostName: HOST_NAME,
    paths,
    token,
    extensionId,
    limits: resolveLimits(env),
  };
}
