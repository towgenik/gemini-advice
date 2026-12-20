#!/usr/bin/env node
// Extension e2e harness for gemini-advice.
//
// Zero-dependency Node ESM. Requires Node >= 22 (global WebSocket) and a
// Chromium-based browser (Brave Origin / Brave / Chromium) >= 148. Firefox has
// no CDP and is out of scope for this harness.
//
// Safety contract:
//   - everything runs in a fresh scratch directory outside the repository
//     (GEMINI_ADVICE_SCRATCH, /tmp/opencode, TMPDIR, then os.tmpdir());
//   - HOME, TMPDIR and every XDG directory point into that scratch directory;
//   - the browser profile is always a scratch directory, checked with
//     assertInside(), and the DevTools port is always ephemeral
//     (--remote-debugging-port=0 plus DevToolsActivePort); port 9222 is refused;
//   - one browser at a time via an exclusive lock file in the scratch base;
//   - the browser is spawned as its own process group and killed as a group;
//   - a process exit/signal trap removes the browser, lock and scratch.
//
// CLI:
//   node test/extension.d/harness.mjs --self-check
//   node test/extension.d/harness.mjs --mock [--browser <path>] [--keep-scratch]
//
// Library:
//   import { launchBrowser, withBrowser, runMockE2E } from "./harness.mjs";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const HARNESS_NAME = "gemini-advice-extension-harness";
export const HARNESS_VERSION = 1;

// Scratch directories are deliberately short: Chromium puts a Unix socket at
// $TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket, and sun_path is capped
// near 108 bytes on Linux. The scratch TMPDIR lives inside the scratch root, so
// a long root name makes the browser abort before CDP starts.
const SCRATCH_PREFIX = "ga-e2e-";

export const DEFAULT_TIMEOUTS = Object.freeze({
  launchMs: 30_000,
  cdpCommandMs: 15_000,
  navigationMs: 30_000,
  serviceWorkerMs: 20_000,
  mockE2EMs: 120_000,
  cleanupGraceMs: 5_000,
});

// The user's everyday Brave debugging port. The harness must never use it.
const RESERVED_DEBUG_PORT = 9222;
const DEVTOOLS_ACTIVE_PORT = "DevToolsActivePort";

const BROWSER_CANDIDATES = [
  "/opt/brave-origin-bin/brave",
  "/opt/brave-bin/brave",
  "/usr/bin/brave",
  "/usr/bin/brave-browser",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
];

// ---------------------------------------------------------------------------
// Errors and small utilities
// ---------------------------------------------------------------------------

/** Error with a stable machine-readable code for harness callers. */
export class HarnessError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "HarnessError";
    this.code = typeof code === "string" && code.length > 0 ? code : "harness_error";
  }
}

/** CDP-level failure; HarnessError subtype with the CDP method when known. */
export class CdpError extends HarnessError {
  constructor(code, message, { cause, method, cdpCode, data } = {}) {
    super(code, message, { cause });
    this.name = "CdpError";
    this.method = method;
    this.cdpCode = cdpCode;
    this.data = data;
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/** Run a promise with a hard deadline. The timer is always cleared. */
async function withTimeout(promise, timeoutMs, description) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(new HarnessError("timeout", `${description} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Condition-based wait: retries `predicate` with a capped backoff until it
 * returns a truthy value or the deadline expires. Predicate errors abort the
 * wait immediately; return a falsy value to keep waiting.
 */
export async function waitFor(description, predicate, { timeoutMs = 10_000, intervalMs = 100, maxIntervalMs = 500 } = {}) {
  const started = Date.now();
  let interval = intervalMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) {
      throw new HarnessError("timeout", `timed out after ${timeoutMs} ms waiting for ${description}`);
    }
    await delay(Math.min(interval, remaining));
    interval = Math.min(Math.round(interval * 1.5), maxIntervalMs);
  }
}

/**
 * Resolve a path even when its tail does not exist yet, following symlinks in
 * the existing prefix. Used to prove scratch paths cannot escape.
 */
function canonicalCandidate(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Throw unless `child` stays inside `parent` after symlink resolution. The
 * harness uses this before writing a profile or deleting a scratch directory.
 */
export function assertInside(parent, child, label = "path") {
  const canonicalParent = canonicalCandidate(parent);
  const canonicalChild = canonicalCandidate(child);
  const relative = path.relative(canonicalParent, canonicalChild);
  const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  if (!inside) {
    throw new HarnessError("unsafe_path", `${label} must stay inside ${canonicalParent} (got ${canonicalChild})`);
  }
  return canonicalChild;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

class TailBuffer {
  constructor(limit = 64 * 1024) {
    this.limit = limit;
    this.text = "";
  }

  push(chunk) {
    this.text += chunk;
    if (this.text.length > this.limit) this.text = this.text.slice(-this.limit);
  }

  toString() {
    return this.text;
  }
}

function compactTail(text, limit = 2000) {
  const trimmed = String(text ?? "").trim();
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`;
}

// ---------------------------------------------------------------------------
// Repository, scratch and environment
// ---------------------------------------------------------------------------

/** Repository root, resolved from this file (test/extension.d/harness.mjs). */
export function resolveRepoRoot() {
  const fromEnv = process.env.GEMINI_ADVICE_REPO;
  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    return fs.realpathSync(path.resolve(fromEnv));
  }
  return fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
}

/** First writable scratch base: explicit env, /tmp/opencode, TMPDIR, os.tmpdir(). */
export function resolveScratchBase(env = process.env) {
  const candidates = [env.GEMINI_ADVICE_SCRATCH, "/tmp/opencode", env.TMPDIR, os.tmpdir()];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    try {
      const resolved = fs.realpathSync(path.resolve(candidate));
      if (!fs.statSync(resolved).isDirectory()) continue;
      fs.accessSync(resolved, fs.constants.W_OK);
      return resolved;
    } catch {
      // Try the next candidate.
    }
  }
  throw new HarnessError("no_scratch", "no writable scratch directory (set GEMINI_ADVICE_SCRATCH or TMPDIR)");
}

/**
 * Create an isolated scratch layout: profile, staged extension, fake HOME,
 * TMPDIR and XDG dirs all under one mkdtemp directory outside the repo.
 */
export function createScratchLayout(label = "run") {
  const base = resolveScratchBase();
  const safeLabel = String(label).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "run";
  const root = fs.mkdtempSync(path.join(base, `${SCRATCH_PREFIX}${safeLabel}-`));
  fs.chmodSync(root, 0o700);

  const layout = {
    root,
    stage: path.join(root, "stage"),
    profile: path.join(root, "profile"),
    home: path.join(root, "home"),
    tmp: path.join(root, "tmp"),
    downloads: path.join(root, "downloads"),
    logs: path.join(root, "logs"),
    xdg: path.join(root, "xdg"),
    runtime: path.join(root, "xdg", "runtime"),
    config: path.join(root, "xdg", "config"),
    cache: path.join(root, "xdg", "cache"),
    data: path.join(root, "xdg", "data"),
    state: path.join(root, "xdg", "state"),
  };

  for (const directory of Object.values(layout)) {
    if (directory === root) continue;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(layout.runtime, 0o700);
  return layout;
}

function removeScratch(root) {
  if (typeof root !== "string" || !path.basename(root).startsWith(SCRATCH_PREFIX)) {
    throw new HarnessError("unsafe_path", `refusing to remove a directory the harness did not create: ${root}`);
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Seed profile Preferences before launch so Chromium writes downloads into
 * the scratch directory and permits the mock flow's automatic downloads.
 * Do not use CDP Browser.setDownloadBehavior instead: its download override
 * writes the browser's default filename and suppresses
 * downloads.onDeterminingFilename, so page-initiated extension capture is
 * never invoked.
 */
export function seedDownloadPreferences(layout) {
  const defaultDir = path.join(layout.profile, "Default");
  fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  const preferences = {
    download: {
      default_directory: layout.downloads,
      prompt_for_download: false,
      directory_upgrade: true,
    },
    savefile: { default_directory: layout.downloads },
    profile: { default_content_setting_values: { automatic_downloads: 1 } },
  };
  fs.writeFileSync(path.join(defaultDir, "Preferences"), JSON.stringify(preferences, null, 2));
  return preferences;
}

// ---------------------------------------------------------------------------
// Browser discovery
// ---------------------------------------------------------------------------

function classifyBrowser(binary, versionOutput) {
  const text = `${path.basename(binary)} ${versionOutput}`.toLowerCase();
  if (text.includes("brave")) return "brave";
  if (text.includes("chromium")) return "chromium";
  if (text.includes("chrome")) return "chrome";
  return "chromium";
}

/** Read `--version` without touching any profile. */
function readBrowserVersion(binary) {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000 });
  const output = `${result.stdout ?? ""} ${result.stderr ?? ""}`.trim();
  const match = output.match(/(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/);
  return {
    version: match ? match[0] : null,
    major: match ? Number(match[1]) : null,
    kind: classifyBrowser(binary, output),
  };
}

/**
 * Every existing Chromium-family browser, newest candidate order. Includes
 * GEMINI_ADVICE_BROWSER when set. Duplicates by real path.
 */
export function detectBrowsers({ env = process.env, candidates = BROWSER_CANDIDATES } = {}) {
  const requested = [];
  if (typeof env.GEMINI_ADVICE_BROWSER === "string" && env.GEMINI_ADVICE_BROWSER.length > 0) {
    requested.push(env.GEMINI_ADVICE_BROWSER);
  }
  requested.push(...candidates);

  const seen = new Set();
  const found = [];
  for (const candidate of requested) {
    try {
      const resolved = fs.realpathSync(candidate);
      if (seen.has(resolved)) continue;
      if (!fs.statSync(resolved).isFile()) continue;
      fs.accessSync(resolved, fs.constants.X_OK);
      seen.add(resolved);
      found.push({ path: resolved, ...readBrowserVersion(resolved) });
    } catch {
      // Not installed or not executable.
    }
  }
  return found;
}

/** First detected browser at or above `minMajor` (unknown versions accepted). */
export function findBrowser({ env = process.env, minMajor = 148, candidates } = {}) {
  const browsers = detectBrowsers({ env, candidates });
  return browsers.find((browser) => browser.major === null || browser.major >= minMajor) ?? null;
}

function describeBrowserPath(binaryPath) {
  try {
    const resolved = fs.realpathSync(path.resolve(binaryPath));
    fs.accessSync(resolved, fs.constants.X_OK);
    return { path: resolved, ...readBrowserVersion(resolved) };
  } catch (error) {
    throw new HarnessError("browser_not_found", `not an executable browser: ${binaryPath}`, { cause: error });
  }
}

/** Environment snapshot for diagnostics and skip messages. */
export function describeEnvironment() {
  let scratchBase = null;
  try {
    scratchBase = resolveScratchBase();
  } catch {
    // No usable scratch directory.
  }
  return {
    node: process.version,
    hasWebSocket: typeof WebSocket === "function",
    scratchBase,
    browsers: detectBrowsers(),
  };
}

// ---------------------------------------------------------------------------
// Extension identity and staging
// ---------------------------------------------------------------------------

/** Chrome extension id from a base64 DER manifest `key` (a-p alphabet). */
export function deriveExtensionIdFromKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    throw new HarnessError("bad_argument", "extension key must be a non-empty base64 string");
  }
  const der = Buffer.from(key, "base64");
  if (der.length === 0) {
    throw new HarnessError("bad_argument", "extension key does not decode to DER bytes");
  }
  const digest = createHash("sha256").update(der).digest();
  const hex = digest.subarray(0, 16).toString("hex");
  return [...hex].map((character) => String.fromCharCode(97 + Number.parseInt(character, 16))).join("");
}

/** Pinned id from a staged extension's manifest key, or null without a key. */
export function readExtensionId(extensionDir) {
  const manifestPath = path.join(extensionDir, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new HarnessError("manifest_invalid", `cannot read ${manifestPath}: ${error.message}`, { cause: error });
  }
  if (typeof manifest.key !== "string" || manifest.key.length === 0) return null;
  return deriveExtensionIdFromKey(manifest.key);
}

/**
 * Stage extension/ plus the chrome manifest template into `outDir` using
 * scripts/stage.mjs. `outDir` must be a scratch directory outside the repo
 * (stage.mjs itself refuses anything else except the ignored dist/).
 */
export async function stageExtension({ browser = "chrome", outDir, repoRoot = resolveRepoRoot(), timeoutMs = 60_000 } = {}) {
  if (browser !== "chrome" && browser !== "firefox") {
    throw new HarnessError("bad_argument", `browser must be "chrome" or "firefox" (got ${browser})`);
  }
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new HarnessError("bad_argument", "stageExtension needs an outDir outside the repository");
  }

  const root = path.resolve(repoRoot);
  const script = path.join(root, "scripts", "stage.mjs");
  if (!fs.existsSync(script)) {
    throw new HarnessError("stage_failed", `missing staging script: ${script}`);
  }

  const target = path.resolve(outDir);
  fs.mkdirSync(target, { recursive: true });

  const result = spawnSync(process.execPath, [script, browser, "--out", target], {
    cwd: root,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (result.error) {
    throw new HarnessError("stage_failed", `staging failed: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new HarnessError("stage_failed", `staging exited ${result.status}: ${compactTail(result.stderr)}`);
  }

  const dir = path.join(target, browser);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new HarnessError("stage_failed", `staging did not produce ${manifestPath}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new HarnessError("stage_failed", `staged manifest is invalid JSON: ${error.message}`, { cause: error });
  }

  return { dir, outDir: target, manifest, manifestPath, browser };
}

// ---------------------------------------------------------------------------
// Browser command line and environment
// ---------------------------------------------------------------------------

/**
 * Build the disposable-browser argv. The profile and extension are always
 * explicit; extraArgs may not override any isolation-critical flag.
 */
export function buildBrowserArgs({ extensionDir, profileDir, headless = true, extraArgs = [], userAgent } = {}) {
  if (typeof extensionDir !== "string" || extensionDir.length === 0) {
    throw new HarnessError("bad_argument", "buildBrowserArgs needs extensionDir");
  }
  if (typeof profileDir !== "string" || profileDir.length === 0) {
    throw new HarnessError("bad_argument", "buildBrowserArgs needs profileDir");
  }

  for (const arg of extraArgs) {
    if (/^--(user-data-dir|remote-debugging-port|remote-debugging-pipe|load-extension|disable-extensions-except)(=|$)/.test(String(arg))) {
      throw new HarnessError("bad_argument", `extraArgs may not override isolation flag: ${arg}`);
    }
  }

  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-crash-reporter",
    "--disable-breakpad",
    "--metrics-recording-only",
    "--mute-audio",
    "--hide-scrollbars",
    "--disable-dev-shm-usage",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-search-engine-choice-screen",
    "--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions",
    "--window-size=1280,900",
  ];

  if (headless) {
    args.unshift(headless === true ? "--headless=new" : `--headless=${headless}`);
  }
  if (process.getuid?.() === 0) {
    args.unshift("--no-sandbox");
  }
  if (typeof userAgent === "string" && userAgent.length > 0) {
    args.unshift(`--user-agent=${userAgent}`);
  }

  args.push(...extraArgs.map(String), "about:blank");

  for (const arg of args) {
    if (/remote-debugging-port=9222(?:\D|$)/.test(arg)) {
      throw new HarnessError("reserved_port", "the harness must never use the user's real debugging port 9222");
    }
  }
  return args;
}

/** Isolated browser environment: scratch HOME/TMPDIR/XDG, no real desktop. */
export function buildBrowserEnv(layout, { inherit = process.env, headless = true } = {}) {
  assertInside(layout.root, layout.profile, "browser profile");

  const env = {
    ...inherit,
    HOME: layout.home,
    TMPDIR: layout.tmp,
    XDG_CONFIG_HOME: layout.config,
    XDG_CACHE_HOME: layout.cache,
    XDG_DATA_HOME: layout.data,
    XDG_STATE_HOME: layout.state,
    XDG_RUNTIME_DIR: layout.runtime,
    NO_AT_BRIDGE: "1",
  };

  for (const name of [
    "CHROME_CRASHPAD_PIPE_NAME",
    "CHROME_DESKTOP",
    "CHROME_HEADLESS",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_SESSION_TYPE",
    "XDG_CURRENT_DESKTOP",
  ]) {
    delete env[name];
  }
  if (headless) {
    for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"]) delete env[name];
  }
  return env;
}

/** Parse the DevToolsActivePort file written for --remote-debugging-port=0. */
export function parseDevToolsActivePort(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) {
    throw new HarnessError("devtools_port_invalid", "DevToolsActivePort needs a port and a browser path");
  }
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError("devtools_port_invalid", `invalid DevTools port: ${lines[0]}`);
  }
  if (port === RESERVED_DEBUG_PORT) {
    throw new HarnessError("reserved_port", `refusing to use the user's real debugging port ${RESERVED_DEBUG_PORT}`);
  }
  if (!lines[1].startsWith("/devtools/browser/")) {
    throw new HarnessError("devtools_port_invalid", `unexpected DevTools browser path: ${lines[1]}`);
  }
  return { port, browserPath: lines[1], url: `ws://127.0.0.1:${port}${lines[1]}` };
}

// ---------------------------------------------------------------------------
// Harness lock (one browser at a time, across processes)
// ---------------------------------------------------------------------------

async function acquireHarnessLock({ waitTimeoutMs = 0, intervalMs = 250 } = {}) {
  const base = resolveScratchBase();
  const lockPath = path.join(base, `${HARNESS_NAME}.lock`);
  const started = Date.now();

  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        path: lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {
            // A lock that cannot be removed is reclaimed as stale later.
          }
        },
      };
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw new HarnessError("lock_failed", `could not create harness lock ${lockPath}: ${error.message}`, { cause: error });
      }

      let owner = Number.NaN;
      try {
        owner = Number.parseInt(fs.readFileSync(lockPath, "utf8").split(/\r?\n/, 1)[0], 10);
      } catch {
        // Racing release; retry.
      }

      if (!isProcessAlive(owner)) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // Another process may have removed it first.
        }
        continue;
      }

      if (Date.now() - started >= waitTimeoutMs) {
        throw new HarnessError(
          "busy",
          `another gemini-advice harness run holds the browser lock (pid ${owner}); ` +
            `lock: ${lockPath}. Wait for it to finish or remove a stale lock.`,
        );
      }
      await delay(intervalMs);
    }
  }
}

// ---------------------------------------------------------------------------
// Cleanup trap
// ---------------------------------------------------------------------------

const cleanupTargets = new Set();
const trapHandlers = new Map();
let trapInstalled = false;

function registerCleanup(target) {
  cleanupTargets.add(target);
}

function unregisterCleanup(target) {
  cleanupTargets.delete(target);
}

function runCleanupSync() {
  for (const target of [...cleanupTargets]) {
    try {
      target.cleanupSync();
    } catch {
      // Cleanup must never mask the original failure.
    }
  }
  cleanupTargets.clear();
}

/**
 * Install SIGINT/SIGTERM/SIGHUP/exit handlers that synchronously kill any
 * browser started through the harness and remove its scratch directory.
 */
export function installCleanupTrap() {
  if (trapInstalled) return;
  trapInstalled = true;

  const onExit = () => runCleanupSync();
  process.once("exit", onExit);
  trapHandlers.set("exit", onExit);

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const handler = () => {
      runCleanupSync();
      process.exit(128 + (os.constants.signals[signal] ?? 0));
    };
    process.once(signal, handler);
    trapHandlers.set(signal, handler);
  }
}

/** Remove the trap listeners (they are also removed implicitly on exit). */
export function disposeCleanupTrap() {
  for (const [event, handler] of trapHandlers) process.off(event, handler);
  trapHandlers.clear();
  trapInstalled = false;
}

/**
 * True when a CDP TargetInfo is this extension's MV3 service worker. With a
 * known extension id the URL must live under it; without one, any unpacked
 * background service worker is accepted.
 */
export function isExtensionWorkerTarget(info, extensionId = null) {
  if (!info || info.type !== "service_worker" || typeof info.url !== "string") return false;
  if (typeof extensionId === "string" && extensionId.length > 0) {
    return info.url.startsWith(`chrome-extension://${extensionId}/`);
  }
  return /^chrome-extension:\/\/[a-p]{32}\/background\.js(?:\?|$)/.test(info.url);
}

// ---------------------------------------------------------------------------
// Browser process control
// ---------------------------------------------------------------------------

function spawnBrowser(binary, args, { env, cwd } = {}) {
  const child = spawn(binary, args, {
    env,
    cwd,
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "pipe"],
  });
  const stderr = new TailBuffer();
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => stderr.push(chunk));
  return { child, stderr };
}

function waitForSpawn(child) {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.off("error", onError);
      resolve();
    };
    const onError = (error) => {
      child.off("spawn", onSpawn);
      reject(new HarnessError("browser_spawn_failed", `could not start browser: ${error.message}`, { cause: error }));
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

function signalProcessTree(child, signal) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code === "ESRCH") return;
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once("exit", onExit);
  });
}

async function stopProcessTree(child, { graceMs = DEFAULT_TIMEOUTS.cleanupGraceMs } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  signalProcessTree(child, "SIGTERM");
  if (await waitForExit(child, graceMs)) return;
  signalProcessTree(child, "SIGKILL");
  await waitForExit(child, 3000);
}

function stopProcessTreeSync(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  signalProcessTree(child, "SIGKILL");
}

async function waitForDevTools({ child, profileDir, stderr, timeoutMs }) {
  const portFile = path.join(profileDir, DEVTOOLS_ACTIVE_PORT);
  return waitFor(
    `the browser DevTools endpoint (${portFile})`,
    () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new HarnessError(
          "browser_exited",
          `browser exited before exposing CDP (code ${child.exitCode}, signal ${child.signalCode}); ` +
            `stderr: ${compactTail(stderr.toString())}`,
        );
      }
      let text = "";
      try {
        text = fs.readFileSync(portFile, "utf8");
      } catch {
        return null;
      }
      if (text.trim().length === 0) return null;
      try {
        return parseDevToolsActivePort(text);
      } catch (error) {
        if (error.code === "reserved_port") throw error;
        return null;
      }
    },
    { timeoutMs, intervalMs: 50, maxIntervalMs: 250 },
  );
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency CDP client over the Node global WebSocket
// ---------------------------------------------------------------------------

function decodeWebSocketData(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  if (data && typeof data.toString === "function") return data.toString();
  return String(data);
}

/**
 * One WebSocket to the browser-level CDP endpoint. Flat sessions are addressed
 * by passing a sessionId to send(); events carry their sessionId in metadata.
 */
export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.closeError = null;

    socket.addEventListener("message", (event) => this.handleMessage(event.data));
    socket.addEventListener("close", () => this.handleClose(new CdpError("cdp_closed", "the CDP WebSocket closed")));
    socket.addEventListener("error", () => {
      // A close event always follows; nothing to do here.
    });
  }

  /** Open a CDP WebSocket with a bounded handshake. */
  static async connect(url, { timeoutMs = DEFAULT_TIMEOUTS.cdpCommandMs } = {}) {
    if (typeof WebSocket !== "function") {
      throw new HarnessError("unsupported_node", "the harness needs the Node global WebSocket (Node >= 22)");
    }
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // Best effort.
        }
        settle(new HarnessError("cdp_connect_timeout", `could not open CDP WebSocket ${url} within ${timeoutMs} ms`));
      }, timeoutMs);
      socket.addEventListener("open", () => settle(null), { once: true });
      socket.addEventListener(
        "error",
        () => settle(new HarnessError("cdp_connect_failed", `CDP WebSocket failed to open: ${url}`)),
        { once: true },
      );
      socket.addEventListener(
        "close",
        () => settle(new HarnessError("cdp_connect_failed", `CDP WebSocket closed before opening: ${url}`)),
        { once: true },
      );
    });
    return new CdpConnection(socket);
  }

  handleMessage(data) {
    let message;
    try {
      message = JSON.parse(decodeWebSocketData(data));
    } catch {
      return;
    }

    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          new CdpError("cdp_error", `${entry.method}: ${message.error.message} (${message.error.code})`, {
            method: entry.method,
            cdpCode: message.error.code,
            data: message.error.data,
          }),
        );
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }

    if (typeof message.method === "string") this.dispatch(message.method, message.params ?? {}, { sessionId: message.sessionId });
  }

  dispatch(method, params, meta) {
    const listeners = this.listeners.get(method);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(params, meta);
      } catch (error) {
        // A broken listener is a harness bug: surface it as an uncaught error
        // instead of silently dropping it or breaking the other listeners.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  handleClose(error) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError("cdp_closed", `${entry.method} failed: ${error.message}`, { method: entry.method }));
    }
    this.pending.clear();
    this.dispatch("cdp:close", error, {});
  }

  /** Subscribe to a CDP event. Returns an unsubscribe function. */
  on(method, listener) {
    let listeners = this.listeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(method, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(method);
    };
  }

  /** Send one command; `sessionId` addresses a flat-session target. */
  send(method, params = {}, sessionId, { timeoutMs = DEFAULT_TIMEOUTS.cdpCommandMs } = {}) {
    if (typeof method !== "string" || method.length === 0) {
      return Promise.reject(new HarnessError("bad_argument", "CDP method must be a non-empty string"));
    }
    if (this.closed) {
      return Promise.reject(this.closeError ?? new CdpError("cdp_closed", "CDP connection is closed", { method }));
    }

    const id = this.nextId;
    this.nextId += 1;
    const message = { id, method, params };
    if (sessionId !== undefined && sessionId !== null) message.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError("cdp_timeout", `${method} did not answer within ${timeoutMs} ms`, { method }));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });

      try {
        this.socket.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError("cdp_send_failed", `could not send ${method}: ${error.message}`, { method, cause: error }));
      }
    });
  }

  /**
   * Wait for one event matching `predicate`. Returns {promise, cancel}; cancel
   * rejects the promise so callers never hang after an aborted navigation.
   */
  waitForEvent(method, { sessionId, predicate = () => true, timeoutMs = DEFAULT_TIMEOUTS.cdpCommandMs } = {}) {
    let cancel = () => {};
    const promise = new Promise((resolve, reject) => {
      if (this.closed) {
        reject(this.closeError ?? new CdpError("cdp_closed", "CDP connection is closed", { method }));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        finish();
        reject(new CdpError("cdp_timeout", `${method} event did not arrive within ${timeoutMs} ms`, { method }));
      }, timeoutMs);

      const offEvent = this.on(method, (params, meta) => {
        if (sessionId !== undefined && meta.sessionId !== sessionId) return;
        let matches;
        try {
          matches = predicate(params, meta);
        } catch (error) {
          finish();
          reject(error);
          return;
        }
        if (!matches) return;
        finish();
        resolve(params);
      });

      const offClose = this.on("cdp:close", (error) => {
        finish();
        reject(error);
      });

      function finish() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offEvent();
        offClose();
      }

      cancel = () => {
        if (settled) return;
        finish();
        reject(new CdpError("cdp_cancelled", `waiting for ${method} was cancelled`, { method }));
      };
    });

    // A cancelled or timed-out waiter should not become an unhandled rejection
    // when the caller only awaited the race that won.
    promise.catch(() => {});
    return { promise, cancel };
  }

  /** Close the socket and reject every pending command. Idempotent. */
  close() {
    if (this.closed) return;
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
    this.handleClose(new CdpError("cdp_closed", "CDP connection closed by the harness"));
  }
}

// ---------------------------------------------------------------------------
// Extension pages inside the browser
// ---------------------------------------------------------------------------

async function evaluateExpression(cdp, sessionId, expression, { timeoutMs, awaitPromise = true, returnByValue = true, userGesture = true, contextId } = {}) {
  if (typeof expression !== "string" || expression.length === 0) {
    throw new HarnessError("bad_argument", "expression must be a non-empty string");
  }
  const params = { expression, awaitPromise, returnByValue, userGesture };
  if (Number.isInteger(contextId)) params.contextId = contextId;
  const result = await cdp.send(
    "Runtime.evaluate",
    params,
    sessionId,
    { timeoutMs },
  );
  if (result.exceptionDetails) {
    const description =
      result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed";
    throw new HarnessError("eval_failed", description);
  }
  const remote = result.result ?? {};
  if (remote.unserializableValue !== undefined) return remote.unserializableValue;
  return remote.value;
}

function headerEntries(headers) {
  const entries = [];
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) entries.push({ name: String(name), value: String(value) });
  } else {
    for (const [name, value] of Object.entries(headers ?? {})) entries.push({ name, value: String(value) });
  }
  return entries;
}

async function handleInterceptedRequest({ cdp, sessionId, params, requestInterceptor }) {
  const { requestId, request, resourceType } = params;
  let replacement;
  try {
    replacement = await requestInterceptor({
      requestId,
      url: request.url,
      method: request.method,
      headers: request.headers ?? {},
      postData: request.postData,
      resourceType,
    });
  } catch (error) {
    await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sessionId).catch(() => {});
    throw error;
  }

  if (replacement === null || replacement === undefined) {
    await cdp.send("Fetch.continueRequest", { requestId }, sessionId);
    return;
  }

  if (replacement.action === "fail") {
    await cdp.send(
      "Fetch.failRequest",
      { requestId, errorReason: replacement.errorReason ?? "Failed" },
      sessionId,
    );
    return;
  }

  const body = replacement.body ?? "";
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  await cdp.send(
    "Fetch.fulfillRequest",
    {
      requestId,
      responseCode: replacement.status ?? 200,
      responseHeaders: headerEntries(replacement.headers ?? {}),
      body: bytes.toString("base64"),
    },
    sessionId,
  );
}

/** One tab attached over a flat CDP session. */
export class BrowserPage {
  constructor(session, { targetId, sessionId }) {
    this.session = session;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.url = "about:blank";
    this.closed = false;
  }

  get cdp() {
    return this.session.cdp;
  }

  /** Scoped event subscription for this tab. Returns an unsubscribe function. */
  on(method, listener) {
    return this.cdp.on(method, (params, meta) => {
      if (meta.sessionId !== this.sessionId) return;
      listener(params, meta);
    });
  }

  send(method, params = {}, options) {
    return this.cdp.send(method, params, this.sessionId, options);
  }

  async enable({ timeoutMs } = {}) {
    await this.send("Page.enable", {}, { timeoutMs });
    await this.send("Runtime.enable", {}, { timeoutMs });
  }

  /** Evaluate in this tab's main world. */
  async evaluate(expression, options = {}) {
    return evaluateExpression(this.cdp, this.sessionId, expression, options);
  }

  eval(expression, options = {}) {
    return this.evaluate(expression, options);
  }

  /**
   * Navigate this tab. With `requestInterceptor`, requests matching
   * `interceptPatterns` (default: the Gemini origin) are paused and answered by
   * the callback, which returns null to continue, {action:"fail"} to fail, or
   * {status, headers, body} to fulfill. Interception is disabled afterwards.
   */
  async navigate(url, {
    waitUntil = "load",
    timeoutMs = DEFAULT_TIMEOUTS.navigationMs,
    requestInterceptor,
    interceptPatterns = ["https://gemini.google.com/*"],
  } = {}) {
    if (this.closed) throw new HarnessError("page_closed", "cannot navigate a closed page");
    if (typeof url !== "string" || url.length === 0) throw new HarnessError("bad_argument", "url must be a non-empty string");

    const waitMethod =
      waitUntil === "none" ? null : waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
    const waiter = waitMethod
      ? this.cdp.waitForEvent(waitMethod, { sessionId: this.sessionId, timeoutMs })
      : null;

    let offFetch = null;
    const interceptErrors = [];
    if (typeof requestInterceptor === "function") {
      offFetch = this.on("Fetch.requestPaused", (params) => {
        handleInterceptedRequest({ cdp: this.cdp, sessionId: this.sessionId, params, requestInterceptor }).catch((error) => {
          interceptErrors.push(error);
        });
      });
      await this.send(
        "Fetch.enable",
        { patterns: interceptPatterns.map((urlPattern) => ({ urlPattern, requestStage: "Request" })) },
        { timeoutMs },
      );
    }

    try {
      const result = await this.send("Page.navigate", { url }, { timeoutMs });
      if (result.errorText) {
        throw new HarnessError("navigation_failed", `could not navigate to ${url}: ${result.errorText}`);
      }
      if (waiter) await waiter.promise;
      this.url = url;
      if (interceptErrors.length > 0) throw interceptErrors[0];
      return this;
    } finally {
      waiter?.cancel();
      offFetch?.();
      if (typeof requestInterceptor === "function") {
        await this.send("Fetch.disable").catch(() => {});
      }
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.cdp.send("Target.closeTarget", { targetId: this.targetId });
    } catch {
      // Target already gone.
    }
    this.session.pages.delete(this);
    if (this.session.page === this) this.session.page = null;
  }
}

// ---------------------------------------------------------------------------
// Browser session
// ---------------------------------------------------------------------------

/**
 * A launched disposable browser. Create it with launchBrowser(); always call
 * terminate() (withBrowser and runMockE2E do this for you).
 */
export class BrowserSession {
  constructor({ browser, layout, child, stderr, extensionId, staged, lock, keepScratch, timeouts }) {
    this.browser = browser;
    this.layout = layout;
    this.child = child;
    this.stderr = stderr;
    this.extensionId = extensionId;
    this.staged = staged;
    this.lock = lock;
    this.keepScratch = keepScratch;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };

    this.cdp = null;
    this.wsUrl = null;
    this.debugPort = null;
    this.downloadsDir = layout.downloads;
    this.worker = null;
    this.page = null;
    this.pages = new Set();

    this.terminated = false;
    this.terminatePromise = null;
    this.syncCleaned = false;
  }

  attachCdp(cdp) {
    this.cdp = cdp;
  }

  assertRunning() {
    if (this.terminated) throw new HarnessError("browser_closed", "the browser session is already terminated");
    if (!this.cdp || this.cdp.closed) throw new HarnessError("browser_closed", "the CDP connection is closed");
  }

  /** Open a new tab, attach a flat session and enable Page/Runtime. */
  async newPage({ url = "about:blank", timeoutMs } = {}) {
    this.assertRunning();
    const { targetId } = await this.cdp.send("Target.createTarget", { url }, undefined, { timeoutMs });
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true }, undefined, {
      timeoutMs,
    });
    const page = new BrowserPage(this, { targetId, sessionId });
    await page.enable({ timeoutMs });
    this.pages.add(page);
    this.page = page;
    return page;
  }

  /** Convenience: open a page and navigate it. */
  async navigate(url, options = {}) {
    const { page: existing, ...navigationOptions } = options;
    const page = existing ?? (await this.newPage());
    await page.navigate(url, navigationOptions);
    this.page = page;
    return page;
  }

  /**
   * Wait for the MV3 service worker target and attach to it. The worker
   * usually starts on extension load; `nudge` best-effort opens the popup page
   * and sends a message after nudgeAfterMs in case it has not.
   */
  async waitForServiceWorker({ timeoutMs = this.timeouts.serviceWorkerMs, nudge = true, nudgeAfterMs = 5000 } = {}) {
    this.assertRunning();
    if (this.worker) return this.worker;

    const matches = (info) => isExtensionWorkerTarget(info, this.extensionId);

    const existing = (await this.cdp.send("Target.getTargets")).targetInfos.find(matches);
    if (existing) return this.attachWorker(existing);

    const waiter = this.cdp.waitForEvent("Target.targetCreated", {
      predicate: (params) => matches(params.targetInfo),
      timeoutMs,
    });

    // Close the race between getTargets and registering the event waiter.
    const recheck = (await this.cdp.send("Target.getTargets")).targetInfos.find(matches);
    if (recheck) {
      waiter.cancel();
      return this.attachWorker(recheck);
    }

    let nudgeTimer = null;
    let nudgeTargetId = null;
    if (nudge) {
      nudgeTimer = setTimeout(() => {
        this.nudgeServiceWorker()
          .then((targetId) => {
            nudgeTargetId = targetId;
          })
          .catch(() => {});
      }, Math.min(nudgeAfterMs, Math.max(1000, Math.floor(timeoutMs / 3))));
    }

    try {
      const params = await waiter.promise;
      return await this.attachWorker(params.targetInfo);
    } catch (error) {
      const targets = await this.cdp
        .send("Target.getTargets")
        .then((result) => result.targetInfos.map((info) => `${info.type} ${info.url}`))
        .catch(() => []);
      throw new HarnessError(
        "worker_not_found",
        `no extension service worker target appeared within ${timeoutMs} ms ` +
          `(targets: ${targets.join("; ") || "none"}); stderr: ${compactTail(this.stderr.toString())}`,
        { cause: error },
      );
    } finally {
      if (nudgeTimer) clearTimeout(nudgeTimer);
      waiter.cancel();
      if (nudgeTargetId) await this.cdp.send("Target.closeTarget", { targetId: nudgeTargetId }).catch(() => {});
    }
  }

  async attachWorker(targetInfo) {
    const { sessionId } = await this.cdp.send("Target.attachToTarget", {
      targetId: targetInfo.targetId,
      flatten: true,
    });
    if (!this.extensionId) {
      const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(targetInfo.url);
      if (match) this.extensionId = match[1];
    }
    // Extension bindings (chrome.*) live in the worker's script context, not
    // the default CDP evaluation context, so capture the real context id after
    // enabling Runtime and evaluate there.
    const contexts = [];
    const offContexts = this.cdp.on("Runtime.executionContextCreated", (params, meta) => {
      if (meta.sessionId === sessionId) contexts.push(params.context);
    });
    try {
      await this.cdp.send("Runtime.enable", {}, sessionId);
      // Runtime.enable replays existing contexts, but the events can arrive
      // after the command response. Wait for one instead of racing it.
      await waitFor("the service worker execution context", () => contexts.length > 0, {
        timeoutMs: 3000,
        intervalMs: 25,
      }).catch(() => {});
    } finally {
      offContexts();
    }
    const context = contexts.find((entry) => entry.auxData?.isDefault === true) ?? contexts[0] ?? null;
    const contextId = context?.id ?? null;
    if (Number.isInteger(contextId)) {
      // The execution context can exist a few milliseconds before the
      // extension API bindings (chrome.*) are installed in it. Wait for them
      // so the first session.eval({target:"worker"}) is not a spurious
      // "chrome is not defined".
      await waitFor(
        "the service worker extension API bindings",
        async () => {
          try {
            return (
              (await evaluateExpression(
                this.cdp,
                sessionId,
                "typeof chrome !== 'undefined' || typeof browser !== 'undefined'",
                { contextId, userGesture: false, timeoutMs: 2000 },
              )) === true
            );
          } catch {
            return false;
          }
        },
        { timeoutMs: 5000, intervalMs: 25, maxIntervalMs: 100 },
      ).catch(() => {});
    }
    this.worker = { targetId: targetInfo.targetId, sessionId, url: targetInfo.url, contextId };
    return this.worker;
  }

  async nudgeServiceWorker() {
    if (!this.extensionId) return null;
    const { targetId } = await this.cdp.send("Target.createTarget", {
      url: `chrome-extension://${this.extensionId}/popup.html`,
    });
    // The caller closes the nudge tab once the worker is found.
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await this.cdp
      .send(
        "Runtime.evaluate",
        {
          expression: `Promise.resolve(chrome.runtime.sendMessage({ type: "gemini-advice-harness/wake" })).catch(() => {})`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
        { timeoutMs: 5000 },
      )
      .catch(() => {});
    return targetId;
  }

  /** Evaluate on the current page (default) or in the service worker. */
  async eval(expression, options = {}) {
    const { target = "page", page, ...evaluateOptions } = options;
    if (target === "worker") {
      if (!this.worker) await this.waitForServiceWorker({ timeoutMs: evaluateOptions.timeoutMs });
      return evaluateExpression(this.cdp, this.worker.sessionId, expression, {
        ...evaluateOptions,
        contextId: this.worker.contextId ?? undefined,
      });
    }
    const activePage = page ?? this.page ?? (await this.newPage());
    return activePage.evaluate(expression, evaluateOptions);
  }

  /** Tabs in this profile matching a URL prefix (uses chrome.tabs in the SW). */
  async findTab({ urlPrefix = "https://" } = {}) {
    const expression =
      `chrome.tabs.query({}).then((tabs) => tabs` +
      `.filter((tab) => typeof tab.url === "string" && tab.url.startsWith(${JSON.stringify(urlPrefix)}))` +
      `.map((tab) => ({ id: tab.id, url: tab.url, active: Boolean(tab.active) })))`;
    return this.eval(expression, { target: "worker" });
  }

  /**
   * Send a runtime message. By default chrome.runtime.sendMessage in the SW;
   * with tabId or tabUrlPrefix it uses chrome.tabs.sendMessage instead.
   * Resolves with the receiver's response and rejects when nothing listens.
   */
  async sendMessage(message, { tabId, tabUrlPrefix, target = "worker", timeoutMs } = {}) {
    let payload;
    try {
      payload = JSON.stringify(message);
    } catch (error) {
      throw new HarnessError("bad_argument", `message is not JSON-serializable: ${error.message}`, { cause: error });
    }
    if (payload === undefined) throw new HarnessError("bad_argument", "message is not JSON-serializable");

    let expression;
    if (tabId !== undefined) {
      if (!Number.isInteger(tabId) || tabId < 0) throw new HarnessError("bad_argument", "tabId must be a non-negative integer");
      expression = `chrome.tabs.sendMessage(${tabId}, ${payload})`;
    } else if (tabUrlPrefix !== undefined) {
      expression =
        `(async () => { const tabs = await chrome.tabs.query({}); ` +
        `const tab = tabs.find((candidate) => typeof candidate.url === "string" && candidate.url.startsWith(${JSON.stringify(tabUrlPrefix)})); ` +
        `if (!tab) throw new Error("no tab matching " + ${JSON.stringify(tabUrlPrefix)}); ` +
        `return chrome.tabs.sendMessage(tab.id, ${payload}); })()`;
    } else {
      expression = `chrome.runtime.sendMessage(${payload})`;
    }

    return this.eval(expression, { target, timeoutMs });
  }

  /** Stop the browser, remove scratch and release the lock. Idempotent. */
  async terminate() {
    if (this.terminatePromise) return this.terminatePromise;
    this.terminatePromise = this.performTerminate();
    return this.terminatePromise;
  }

  async performTerminate() {
    unregisterCleanup(this);
    try {
      this.cdp?.close();
    } catch {
      // Already closed.
    }
    await stopProcessTree(this.child, { graceMs: this.timeouts.cleanupGraceMs });
    if (!this.keepScratch) {
      try {
        removeScratch(this.layout.root);
      } catch {
        // Leftovers are named and the lock is still released.
      }
    }
    this.lock?.release();
    this.terminated = true;
  }

  /** Synchronous variant used by the exit/signal trap. */
  cleanupSync() {
    if (this.terminated || this.syncCleaned) return;
    this.syncCleaned = true;
    unregisterCleanup(this);
    try {
      this.cdp?.close();
    } catch {
      // Already closed.
    }
    stopProcessTreeSync(this.child);
    if (!this.keepScratch) {
      try {
        removeScratch(this.layout.root);
      } catch {
        // Best effort on the way out.
      }
    }
    this.lock?.release();
  }
}

// ---------------------------------------------------------------------------
// Launch and scoped convenience wrapper
// ---------------------------------------------------------------------------

/**
 * Launch a disposable headless Brave/Chromium with the staged extension.
 * Always terminate() the returned session.
 */
export async function launchBrowser(options = {}) {
  if (typeof WebSocket !== "function") {
    throw new HarnessError("unsupported_node", "the harness needs the Node global WebSocket (Node >= 22)");
  }

  const browser = options.browserPath ? describeBrowserPath(options.browserPath) : findBrowser(options);
  if (!browser) {
    const detected = detectBrowsers(options)
      .map((item) => `${item.path} (${item.version ?? "unknown version"})`)
      .join(", ");
    throw new HarnessError(
      "browser_not_found",
      `no Chromium-based browser >= ${options.minMajor ?? 148} found ` +
        `(detected: ${detected || "none"}); set GEMINI_ADVICE_BROWSER or install Brave/Chromium`,
    );
  }

  const lock = await acquireHarnessLock({ waitTimeoutMs: options.lockWaitMs ?? 0 });
  const headless = options.headless ?? true;
  const keepScratch = options.keepScratch ?? process.env.GEMINI_ADVICE_KEEP_SCRATCH === "1";
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts ?? {}) };

  let layout = null;
  let session = null;

  try {
    layout = createScratchLayout("browser");
    seedDownloadPreferences(layout);
    const staged = options.extensionDir
      ? { dir: path.resolve(options.extensionDir) }
      : await stageExtension({ browser: "chrome", outDir: layout.stage, repoRoot: options.repoRoot });
    const extensionId = readExtensionId(staged.dir);

    assertInside(layout.root, layout.profile, "browser profile");
    const args = buildBrowserArgs({
      extensionDir: staged.dir,
      profileDir: layout.profile,
      headless,
      extraArgs: options.extraArgs ?? [],
      userAgent: options.userAgent,
    });
    const env = buildBrowserEnv(layout, { inherit: options.env ?? process.env, headless });
    const { child, stderr } = spawnBrowser(browser.path, args, { env, cwd: layout.root });
    await waitForSpawn(child);

    session = new BrowserSession({
      browser,
      layout,
      child,
      stderr,
      extensionId,
      staged,
      lock,
      keepScratch,
      timeouts,
    });
    registerCleanup(session);
    installCleanupTrap();

    const devtools = await waitForDevTools({
      child,
      profileDir: layout.profile,
      stderr,
      timeoutMs: options.launchTimeoutMs ?? timeouts.launchMs,
    });

    if (devtools.port === RESERVED_DEBUG_PORT) {
      throw new HarnessError("reserved_port", `refusing to use debugging port ${RESERVED_DEBUG_PORT}`);
    }
    session.debugPort = devtools.port;
    session.wsUrl = devtools.url;

    const cdp = await CdpConnection.connect(devtools.url, {
      timeoutMs: options.cdpTimeoutMs ?? timeouts.cdpCommandMs,
    });
    session.attachCdp(cdp);
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    // Downloads are routed into the scratch layout by seedDownloadPreferences,
    // not Browser.setDownloadBehavior: the CDP override bypasses extension
    // filename determination (downloads.onDeterminingFilename is not
    // dispatched) and saves page downloads under their page-provided name.
    return session;
  } catch (error) {
    if (session) {
      await session.terminate().catch(() => {});
    } else {
      if (layout) {
        try {
          removeScratch(layout.root);
        } catch {
          // Best effort.
        }
      }
      lock.release();
    }
    throw error;
  }
}

/** Launch, hand the session to `callback`, always terminate afterwards. */
export async function withBrowser(options, callback) {
  if (typeof callback !== "function") throw new HarnessError("bad_argument", "withBrowser needs a callback");
  const session = await launchBrowser(options);
  try {
    return await callback(session);
  } finally {
    await session.terminate();
  }
}

// ---------------------------------------------------------------------------
// Gemini-shaped mock page and local server
// ---------------------------------------------------------------------------

/**
 * Minimal Gemini-shaped document for extension e2e tests: composer, user query,
 * assistant response with a completed footer, and a stable page marker.
 */
export const MOCK_GEMINI_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gemini mock - gemini-advice harness</title>
</head>
<body>
  <main id="app" data-mock="gemini-shaped">
    <header><h1>Gemini mock</h1></header>
    <section id="conversation" aria-live="polite">
      <user-query><p>What is 2 + 2?</p></user-query>
      <model-response>
        <div class="markdown-main-panel"><p>4</p></div>
        <div class="response-footer complete">
          <message-actions><button type="button" aria-label="Copy">Copy</button></message-actions>
        </div>
      </model-response>
    </section>
    <form id="composer">
      <rich-textarea>
        <div class="ql-editor" contenteditable="true" role="textbox" aria-label="Enter a prompt here" data-placeholder="Ask Gemini"></div>
      </rich-textarea>
      <button id="send-button" type="submit" aria-label="Send message">Send</button>
    </form>
  </main>
  <script>
    window.__geminiAdviceMock = Object.freeze({ shape: "gemini", version: 1, ready: true });
    window.addEventListener("message", (event) => {
      if (event.source !== window || !event.data || event.data.type !== "gemini-advice:probe") return;
      window.postMessage({ type: "gemini-advice:probe-result", value: window.__geminiAdviceMock }, "*");
    });
  </script>
</body>
</html>
`;

/**
 * Serve the mock Gemini page on loopback. The server alone is not enough for
 * content scripts (they match https://gemini.google.com/*); runMockE2E serves it
 * through CDP request interception at the real Gemini origin.
 */
export async function startMockServer({ html = MOCK_GEMINI_HTML, host = "127.0.0.1", port = 0 } = {}) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? host}`);
    if (url.pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (url.pathname === "/app" || url.pathname === "/" || url.pathname === "/mock") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(html);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end(`mock gemini server: no route for ${url.pathname}`);
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  const origin = `http://${host}:${address.port}`;
  return {
    origin,
    url: `${origin}/app`,
    server,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Mock e2e skeleton
// ---------------------------------------------------------------------------

/**
 * End-to-end skeleton against a real staged extension in a disposable browser:
 * serves the mock Gemini page through request interception at the real Gemini
 * origin, then asserts the service worker target, manifest wiring and the
 * extension's ISOLATED-world content script context.
 *
 * Returns a report instead of throwing for failed checks:
 *   {ok, checks: [{name, status: "pass"|"fail"|"skip", detail}], ...}
 * Infrastructure errors are recorded as a failed check. Browser absence is a
 * skip, never a fake pass. MAIN-world attribution is a skip until the MAIN
 * script exposes an observable marker (use pageProbes for that).
 */
export async function runMockE2E(options = {}) {
  const started = Date.now();
  const report = {
    harness: HARNESS_NAME,
    version: HARNESS_VERSION,
    ok: false,
    browser: null,
    extensionId: null,
    debugPort: null,
    checks: [],
    scratchDir: null,
    durationMs: 0,
  };
  const check = (name, status, detail) => {
    report.checks.push(detail === undefined ? { name, status } : { name, status, detail });
  };

  const mock = await startMockServer();
  let session = null;
  const timeoutMs = options.mockE2ETimeoutMs ?? DEFAULT_TIMEOUTS.mockE2EMs;

  try {
    await withTimeout(
      (async () => {
        session = await launchBrowser(options);
        report.browser = {
          path: session.browser.path,
          version: session.browser.version,
          major: session.browser.major,
        };
        report.extensionId = session.extensionId;
        report.debugPort = session.debugPort;

        const worker = await session.waitForServiceWorker({
          timeoutMs: options.workerTimeoutMs ?? DEFAULT_TIMEOUTS.serviceWorkerMs,
        });
        report.extensionId = session.extensionId;
        check("extension service worker target", "pass", worker.url);
        check(
          "ephemeral CDP port (never 9222)",
          session.debugPort !== RESERVED_DEBUG_PORT ? "pass" : "fail",
          `port=${session.debugPort}`,
        );

        const manifest = await session.eval("chrome.runtime.getManifest()", { target: "worker" });
        const scripts = Array.isArray(manifest?.content_scripts) ? manifest.content_scripts : [];
        const worlds = new Set(scripts.map((entry) => entry.world).filter(Boolean));
        const matches = scripts.flatMap((entry) => (Array.isArray(entry.matches) ? entry.matches : []));

        check(
          "staged manifest is MV3",
          manifest?.manifest_version === 3 ? "pass" : "fail",
          `manifest_version=${manifest?.manifest_version}`,
        );
        check(
          "content scripts registered for MAIN and ISOLATED",
          worlds.has("MAIN") && worlds.has("ISOLATED") ? "pass" : "fail",
          `worlds=${[...worlds].join(",") || "none"}`,
        );
        check(
          "content scripts target Gemini only",
          matches.length > 0 && matches.every((pattern) => pattern.startsWith("https://gemini.google.com/"))
            ? "pass"
            : "fail",
          matches.join(",") || "none",
        );

        const page = await session.newPage();
        const contexts = [];
        const offContexts = page.on("Runtime.executionContextCreated", (params) => {
          if (params?.context) contexts.push(params.context);
        });

        try {
          await page.navigate("https://gemini.google.com/app", {
            timeoutMs: options.navigationTimeoutMs ?? DEFAULT_TIMEOUTS.navigationMs,
            requestInterceptor: async ({ url, resourceType }) => {
              const parsed = new URL(url);
              if (parsed.pathname === "/favicon.ico") return { status: 204, headers: {}, body: "" };
              if (resourceType === "Document") {
                const response = await fetch(`${mock.origin}${parsed.pathname}${parsed.search}`);
                return {
                  status: response.status,
                  headers: {
                    "content-type": response.headers.get("content-type") ?? "text/html; charset=utf-8",
                    "cache-control": "no-store",
                  },
                  body: await response.text(),
                };
              }
              return {
                status: 404,
                headers: { "content-type": "text/plain; charset=utf-8" },
                body: `mock gemini: no route for ${url}`,
              };
            },
          });

          const origin = await page.evaluate("location.origin");
          check(
            "mock page loaded at the real Gemini origin",
            origin === "https://gemini.google.com" ? "pass" : "fail",
            `origin=${origin}`,
          );
          const marker = await page.evaluate("window.__geminiAdviceMock?.shape ?? null");
          check("mock Gemini document is served", marker === "gemini" ? "pass" : "fail", `marker=${String(marker)}`);

          const isolatedPattern = options.isolatedWorldPattern ?? /gemini-advice/i;
          try {
            const isolated = await waitFor(
              "the gemini-advice isolated-world content script context",
              () =>
                contexts.find(
                  (context) =>
                    context.auxData?.type === "isolated" &&
                    (isolatedPattern.test(context.name ?? "") ||
                      (session.extensionId !== null &&
                        String(context.origin ?? "").includes(session.extensionId))),
                ),
              { timeoutMs: options.isolatedWorldTimeoutMs ?? 10_000, intervalMs: 50 },
            );
            check("ISOLATED content script world exists", "pass", `name=${isolated.name}`);
          } catch (error) {
            const names = contexts
              .filter((context) => context.auxData?.type === "isolated")
              .map((context) => context.name ?? "(unnamed)");
            check(
              "ISOLATED content script world exists",
              "fail",
              `${error.message}; isolated worlds seen: ${names.join(", ") || "none"}`,
            );
          }

          check(
            "MAIN world attribution",
            "skip",
            "no observable MAIN-world marker yet; add one to gemini-main.js or pass pageProbes",
          );

          for (const probe of options.pageProbes ?? []) {
            try {
              const value = await page.evaluate(probe.expression);
              const ok =
                probe.expected === undefined
                  ? Boolean(value)
                  : JSON.stringify(value) === JSON.stringify(probe.expected);
              check(probe.name ?? `page probe: ${probe.expression}`, ok ? "pass" : "fail", `value=${JSON.stringify(value)}`);
            } catch (error) {
              check(probe.name ?? `page probe: ${probe.expression}`, "fail", `${error.name}: ${error.message}`);
            }
          }

          if (options.messageProbe === undefined) {
            check(
              "runtime message round-trip",
              "skip",
              "no messageProbe configured; placeholder service worker registers no message listener yet",
            );
          } else {
            const spec =
              options.messageProbe !== null &&
              typeof options.messageProbe === "object" &&
              "message" in options.messageProbe
                ? options.messageProbe
                : { message: options.messageProbe };
            let tabId = spec.tabId;
            if (tabId === undefined && spec.tabUrlPrefix) {
              const tab = (await session.findTab({ urlPrefix: spec.tabUrlPrefix }))[0];
              if (!tab) throw new HarnessError("tab_not_found", `no tab matching ${spec.tabUrlPrefix}`);
              tabId = tab.id;
            }
            const response = await session.sendMessage(spec.message, { tabId });
            check("runtime message round-trip", "pass", JSON.stringify(response)?.slice(0, 200) ?? String(response));
          }
        } finally {
          offContexts();
          await page.close();
        }
      })(),
      timeoutMs,
      "mock extension e2e",
    );
  } catch (error) {
    if (error instanceof HarnessError && (error.code === "browser_not_found" || error.code === "unsupported_node")) {
      check("disposable Brave/Chromium available", "skip", error.message);
    } else {
      check("mock extension e2e", "fail", `${error.name}: ${error.message}`);
    }
  } finally {
    if (session) {
      if (session.keepScratch) report.scratchDir = session.layout.root;
      await session.terminate().catch(() => {});
    }
    await mock.close().catch(() => {});
    report.ok =
      report.checks.length > 0 &&
      report.checks.every((entry) => entry.status !== "fail") &&
      report.checks.some((entry) => entry.status === "pass");
    report.durationMs = Date.now() - started;
  }

  return report;
}

// ---------------------------------------------------------------------------
// Self-check (no browser) and CLI
// ---------------------------------------------------------------------------

async function runSelfCheck() {
  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });

  check("derives a pinned extension id in the a-p alphabet", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(resolveRepoRoot(), "manifests", "chrome.json"), "utf8"));
    assert.match(deriveExtensionIdFromKey(manifest.key), /^[a-p]{32}$/);
  });

  check("parses a DevToolsActivePort endpoint", () => {
    const info = parseDevToolsActivePort("45678\n/devtools/browser/abc-123\n");
    assert.equal(info.port, 45678);
    assert.equal(info.url, "ws://127.0.0.1:45678/devtools/browser/abc-123");
  });

  check("refuses the user's debugging port 9222", () => {
    assert.throws(
      () => parseDevToolsActivePort("9222\n/devtools/browser/x\n"),
      (error) => error.code === "reserved_port",
    );
  });

  check("rejects a malformed DevToolsActivePort file", () => {
    assert.throws(() => parseDevToolsActivePort(""), (error) => error.code === "devtools_port_invalid");
    assert.throws(() => parseDevToolsActivePort("nope\n/devtools/browser/x\n"), (error) => error.code === "devtools_port_invalid");
    assert.throws(() => parseDevToolsActivePort("1234\nnot-a-path\n"), (error) => error.code === "devtools_port_invalid");
  });

  check("builds isolated headless browser args", () => {
    const args = buildBrowserArgs({ extensionDir: "/tmp/ext", profileDir: "/tmp/opencode/profile" });
    assert.ok(args.includes("--headless=new"));
    assert.ok(args.includes("--remote-debugging-port=0"));
    assert.ok(args.includes("--load-extension=/tmp/ext"));
    assert.ok(args.includes("--disable-extensions-except=/tmp/ext"));
    assert.ok(args.includes("--user-data-dir=/tmp/opencode/profile"));
    assert.ok(args.every((arg) => !arg.includes("9222")));
  });

  check("extraArgs cannot override isolation flags", () => {
    assert.throws(
      () =>
        buildBrowserArgs({
          extensionDir: "/tmp/ext",
          profileDir: "/tmp/opencode/profile",
          extraArgs: ["--remote-debugging-port=9222"],
        }),
      (error) => error.code === "bad_argument",
    );
    assert.throws(
      () =>
        buildBrowserArgs({
          extensionDir: "/tmp/ext",
          profileDir: "/tmp/opencode/profile",
          extraArgs: ["--user-data-dir=/home/user/.config/BraveSoftware"],
        }),
      (error) => error.code === "bad_argument",
    );
  });

  check("assertInside accepts scratch children and rejects the real home", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-advice-selfcheck-"));
    try {
      assert.doesNotThrow(() => assertInside(parent, path.join(parent, "profile"), "profile"));
      assert.throws(
        () => assertInside(parent, path.join(os.homedir(), ".config", "BraveSoftware"), "profile"),
        (error) => error.code === "unsafe_path",
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  check("mock document is Gemini-shaped", () => {
    for (const marker of ["rich-textarea", "ql-editor", "model-response", "user-query", "response-footer complete"]) {
      assert.ok(MOCK_GEMINI_HTML.includes(marker), `missing ${marker}`);
    }
  });

  check("recognizes only this extension's service worker target", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(resolveRepoRoot(), "manifests", "chrome.json"), "utf8"));
    const id = deriveExtensionIdFromKey(manifest.key);
    const otherId = id.replace(/^[a-p]/, (character) => (character === "a" ? "b" : "a"));
    assert.equal(isExtensionWorkerTarget({ type: "service_worker", url: `chrome-extension://${id}/background.js` }, id), true);
    assert.equal(isExtensionWorkerTarget({ type: "service_worker", url: `chrome-extension://${otherId}/background.js` }, id), false);
    assert.equal(isExtensionWorkerTarget({ type: "page", url: `chrome-extension://${id}/popup.html` }, id), false);
    assert.equal(isExtensionWorkerTarget({ type: "service_worker", url: `chrome-extension://${id}/background.js` }, null), true);
    assert.equal(isExtensionWorkerTarget({ type: "service_worker", url: "https://example.test/background.js" }, null), false);
  });

  check("profile download preferences stay inside scratch and allow automatic downloads", () => {
    const layout = createScratchLayout("selfcheck-downloads");
    try {
      const seeded = seedDownloadPreferences(layout);
      const onDisk = JSON.parse(fs.readFileSync(path.join(layout.profile, "Default", "Preferences"), "utf8"));
      assert.equal(onDisk.download.default_directory, layout.downloads);
      assert.equal(onDisk.download.prompt_for_download, false);
      assert.equal(onDisk.profile.default_content_setting_values.automatic_downloads, 1);
      assert.equal(assertInside(layout.root, onDisk.download.default_directory, "download directory"), layout.downloads);
      assert.deepEqual(seeded, onDisk);
    } finally {
      removeScratch(layout.root);
    }
  });

  check("browser env points HOME and XDG into scratch and drops the desktop", () => {
    const layout = createScratchLayout("selfcheck-env");
    try {
      const env = buildBrowserEnv(layout, {
        inherit: { ...process.env, DISPLAY: ":0", XDG_CONFIG_HOME: "/home/user/.config" },
        headless: true,
      });
      assert.equal(env.HOME, layout.home);
      assert.equal(env.TMPDIR, layout.tmp);
      assert.equal(env.XDG_CONFIG_HOME, layout.config);
      assert.equal(env.XDG_RUNTIME_DIR, layout.runtime);
      assert.notEqual(env.XDG_CONFIG_HOME, "/home/user/.config");
      assert.equal(env.DISPLAY, undefined);
      // Real downloads (media capture e2e) must land inside the same scratch
      // root that cleanup removes.
      assertInside(layout.root, layout.downloads, "downloads directory");
      assert.equal(fs.statSync(layout.downloads).isDirectory(), true);
    } finally {
      removeScratch(layout.root);
    }
  });

  // A minimal in-process WebSocket stand-in: enough to exercise CDP request
  // correlation, event dispatch, cancellation and close handling without a
  // browser or network.
  class FakeWebSocket {
    constructor() {
      this.listeners = new Map();
      this.sent = [];
    }

    addEventListener(type, listener) {
      let listeners = this.listeners.get(type);
      if (!listeners) {
        listeners = new Set();
        this.listeners.set(type, listeners);
      }
      listeners.add(listener);
    }

    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener);
    }

    send(text) {
      this.sent.push(JSON.parse(text));
    }

    close() {
      this.emit("close", {});
    }

    emit(type, event) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    }

    respond(id, { result, error } = {}) {
      this.emit("message", { data: JSON.stringify(error ? { id, error } : { id, result }) });
    }

    emitEvent(method, params, sessionId) {
      const message = { method, params };
      if (sessionId !== undefined) message.sessionId = sessionId;
      this.emit("message", { data: JSON.stringify(message) });
    }
  }

  check("CDP correlates out-of-order command responses", async () => {
    const socket = new FakeWebSocket();
    const cdp = new CdpConnection(socket);
    try {
      const first = cdp.send("One.method");
      const second = cdp.send("Two.method");
      assert.deepEqual(socket.sent.map((message) => message.method), ["One.method", "Two.method"]);
      socket.respond(socket.sent[1].id, { result: { value: 2 } });
      socket.respond(socket.sent[0].id, { result: { value: 1 } });
      assert.deepEqual(await first, { value: 1 });
      assert.deepEqual(await second, { value: 2 });
    } finally {
      cdp.close();
    }
  });

  check("CDP surfaces command errors with the CDP code", async () => {
    const socket = new FakeWebSocket();
    const cdp = new CdpConnection(socket);
    try {
      const pending = cdp.send("Bad.method");
      socket.respond(socket.sent[0].id, { error: { code: -32601, message: "method not found" } });
      await assert.rejects(
        pending,
        (error) => error instanceof CdpError && error.code === "cdp_error" && error.cdpCode === -32601,
      );
    } finally {
      cdp.close();
    }
  });

  check("CDP waitForEvent filters by session and cancels", async () => {
    const socket = new FakeWebSocket();
    const cdp = new CdpConnection(socket);
    try {
      const waiter = cdp.waitForEvent("Target.attachedToTarget", {
        sessionId: "S2",
        predicate: (params) => params.targetInfo?.type === "service_worker",
        timeoutMs: 1000,
      });
      socket.emitEvent("Target.attachedToTarget", { targetInfo: { type: "service_worker" } }, "S1");
      socket.emitEvent("Target.attachedToTarget", { targetInfo: { type: "page" } }, "S2");
      socket.emitEvent("Target.attachedToTarget", { targetInfo: { type: "service_worker" } }, "S2");
      assert.deepEqual(await waiter.promise, { targetInfo: { type: "service_worker" } });

      const cancelled = cdp.waitForEvent("Never.event", { timeoutMs: 1000 });
      cancelled.cancel();
      await assert.rejects(cancelled.promise, (error) => error.code === "cdp_cancelled");
    } finally {
      cdp.close();
    }
  });

  check("CDP close rejects pending commands", async () => {
    const socket = new FakeWebSocket();
    const cdp = new CdpConnection(socket);
    const pending = cdp.send("Slow.method");
    cdp.close();
    await assert.rejects(pending, (error) => error.code === "cdp_closed");
  });

  let failures = 0;
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`not ok - ${name}: ${error.message}`);
    }
  }

  if (failures > 0) {
    console.error(`\n${failures} self-check(s) failed`);
    return 1;
  }
  console.log("\nall self-checks passed");
  return 0;
}

function printUsage(stream = process.stdout) {
  stream.write(
    [
      "Usage: node test/extension.d/harness.mjs <mode> [options]",
      "",
      "Modes:",
      "  --self-check   pure Node checks (no browser)",
      "  --mock         run the mock Gemini e2e skeleton in a disposable browser",
      "",
      "Options:",
      "  --browser <path>  explicit Brave/Chromium binary",
      "  --keep-scratch    keep the scratch directory for debugging",
      "  --timeout <ms>    overall mock e2e deadline",
      "",
    ].join("\n"),
  );
}

function parseCliArgs(argv) {
  const options = { mode: null, keepScratch: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mock") options.mode = "mock";
    else if (arg === "--self-check") options.mode = "self-check";
    else if (arg === "--keep-scratch") options.keepScratch = true;
    else if (arg === "--browser") {
      index += 1;
      if (index >= argv.length) throw new HarnessError("bad_argument", "--browser needs a path");
      options.browserPath = argv[index];
    } else if (arg === "--timeout") {
      index += 1;
      const value = Number(argv[index]);
      if (!Number.isFinite(value) || value <= 0) throw new HarnessError("bad_argument", "--timeout needs a positive number");
      options.mockE2ETimeoutMs = value;
    } else if (arg === "--help" || arg === "-h") options.mode = "help";
    else throw new HarnessError("bad_argument", `unknown argument: ${arg}`);
  }
  return options;
}

function printReport(report) {
  for (const entry of report.checks) {
    if (entry.status === "pass") {
      console.log(`ok - ${entry.name}${entry.detail ? ` # ${entry.detail}` : ""}`);
    } else if (entry.status === "skip") {
      console.log(`ok - ${entry.name} # SKIP ${entry.detail ?? ""}`.trimEnd());
    } else {
      console.error(`not ok - ${entry.name}${entry.detail ? ` # ${entry.detail}` : ""}`);
    }
  }
  const browser = report.browser
    ? `${report.browser.path} (${report.browser.version ?? "unknown version"})`
    : "not launched";
  console.log(`# browser: ${browser}`);
  if (report.extensionId) console.log(`# extension id: ${report.extensionId}`);
  if (report.debugPort) console.log(`# ephemeral CDP port: ${report.debugPort}`);
  if (report.scratchDir) console.log(`# kept scratch: ${report.scratchDir}`);
  console.log(`# duration: ${report.durationMs} ms`);
}

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`harness: ${error.message}`);
    printUsage(process.stderr);
    process.exitCode = 2;
    return;
  }

  if (options.mode === "self-check") {
    process.exitCode = await runSelfCheck();
    return;
  }

  if (options.mode === "mock") {
    const report = await runMockE2E(options);
    printReport(report);
    process.exitCode = report.checks.some((entry) => entry.status === "fail") ? 1 : 0;
    return;
  }

  printUsage(options.mode === "help" ? process.stdout : process.stderr);
  process.exitCode = options.mode === "help" ? 0 : 2;
}

function invokedAsScript() {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedAsScript()) {
  main().catch((error) => {
    console.error(`harness: ${error.name}: ${error.message}`);
    process.exitCode = 1;
  });
}
