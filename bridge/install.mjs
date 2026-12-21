#!/usr/bin/env node
// Native messaging host installer for the gemini-advice bridge.
//
//   install    write the browser host manifest, launcher and runtime token
//   uninstall  remove only the files this installer owns
//   doctor     verify an installation without changing anything
//   print-id   print the pinned Chromium extension ID
//
// Every write is atomic (O_EXCL|O_NOFOLLOW temp file + rename), symlink
// targets are refused, and unchanged files and existing tokens are left
// untouched so a reinstall is idempotent. The token value is never printed.
//
// Paths and token rules come from bridge/config.mjs, so the installer, native
// host and MCP proxy always agree on one runtime directory, socket, token and
// launcher path.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  LIMITS,
  TOKEN_FILE_NAME,
  pathsFor,
  resolveExtensionIdFromManifest,
  tokenProblem,
} from "./config.mjs";

const ROOT = (() => {
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
})();
const CHROME_MANIFEST_PATH = path.join(ROOT, "manifests", "chrome.json");
const FIREFOX_MANIFEST_PATH = path.join(ROOT, "manifests", "firefox.json");
const NATIVE_HOST_PATH = path.join(ROOT, "bridge", "native-host.mjs");
const MCP_SERVER_PATH = path.join(ROOT, "bridge", "mcp-server.mjs");

const DEFAULT_HOST_NAME = "com.gemini.advice";
const HOST_DESCRIPTION = "Native messaging host for the gemini-advice browser extension";
const TOKEN_OWNER_FILE_NAME = ".token-owner";
const MANAGED_MARKER = "Managed by gemini-advice bridge/install.mjs";

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const HOST_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

const BROWSERS = new Set(["brave", "chrome", "firefox"]);
const COMMANDS = new Set(["install", "uninstall", "doctor", "print-id"]);

const BROWSER_LABELS = {
  brave: "Brave Origin",
  chrome: "Google Chrome",
  firefox: "Firefox (experimental)",
};

const LAUNCHER_MODE = 0o755;
const MANIFEST_MODE = 0o644;
const RUNTIME_DIR_MODE = 0o700;
const TOKEN_MODE = 0o600;

class UsageError extends Error {}

function modeString(mode) {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

function statOrNull(target) {
  try {
    return fs.statSync(target);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${label}: ${error.message}`);
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function assertExecutableFile(file, label) {
  const stats = statOrNull(file);
  if (!stats) {
    throw new Error(`${label} executable is missing: ${file}`);
  }
  if (!stats.isFile()) {
    throw new Error(`${label} executable is not a regular file: ${file}`);
  }
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch {
    throw new Error(`${label} executable is not executable: ${file}`);
  }
}

function printUsage() {
  console.log(`Usage: node bridge/install.mjs <command> [options]

Commands:
  install     Install the native messaging host, launcher and bridge token
  uninstall   Remove the files created by install (idempotent)
  doctor      Check an installation without changing anything
  print-id    Print the pinned Chromium extension ID

Options:
  --extension-id <id>   32-character Chromium extension ID (a-p); by default
                        derived from the public key in manifests/chrome.json
  --runtime-dir <path>  Bridge runtime directory (default:
                        $GEMINI_ADVICE_RUNTIME_DIR, else
                        $XDG_RUNTIME_DIR/gemini-advice, else
                        $XDG_DATA_HOME/gemini-advice/run)
  --host-name <name>    Native messaging host name (default: com.gemini.advice)
  --browser <name>      brave (Brave Origin, default), chrome or firefox
  --rotate-token        install only: replace the existing bridge token
  -h, --help            Show this help`);
}

function parseArgs(argv) {
  const options = {
    command: null,
    extensionId: null,
    runtimeDir: null,
    hostName: DEFAULT_HOST_NAME,
    browser: "brave",
    rotateToken: false,
    help: false,
  };
  const valueFlags = new Map([
    ["--extension-id", "extensionId"],
    ["--runtime-dir", "runtimeDir"],
    ["--host-name", "hostName"],
    ["--browser", "browser"],
  ]);
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--rotate-token") {
      if (seen.has("--rotate-token")) {
        throw new UsageError("--rotate-token may only be given once");
      }
      seen.add("--rotate-token");
      options.rotateToken = true;
      continue;
    }

    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);

    if (valueFlags.has(flag)) {
      if (seen.has(flag)) {
        throw new UsageError(`${flag} may only be given once`);
      }
      seen.add(flag);

      let value;
      if (equals === -1) {
        index += 1;
        if (index >= argv.length) {
          throw new UsageError(`${flag} requires a value`);
        }
        value = argv[index];
      } else {
        value = arg.slice(equals + 1);
      }

      if (value.length === 0) {
        throw new UsageError(`${flag} requires a value`);
      }
      options[valueFlags.get(flag)] = value;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: ${arg}`);
    }

    if (options.command !== null) {
      throw new UsageError(`unexpected argument: ${arg}`);
    }
    options.command = arg;
  }

  if (options.help || options.command === "help") {
    options.help = true;
    return options;
  }

  if (options.command === null) {
    throw new UsageError("missing command");
  }

  if (!COMMANDS.has(options.command)) {
    throw new UsageError(`unknown command: ${options.command}`);
  }

  if (!BROWSERS.has(options.browser)) {
    throw new UsageError(`unknown browser "${options.browser}": expected brave, chrome or firefox`);
  }

  if (options.rotateToken && options.command !== "install") {
    throw new UsageError("--rotate-token is only valid with install");
  }

  return options;
}

// --- path resolution -------------------------------------------------------

function homeDir() {
  const home = process.env.HOME;
  if (typeof home === "string" && path.isAbsolute(home)) {
    return home;
  }

  const fallback = os.homedir();
  if (!fallback) {
    throw new Error("cannot determine the home directory; set HOME");
  }
  return fallback;
}

function validateHostName(hostName) {
  if (hostName.length > 200 || !HOST_NAME_PATTERN.test(hostName) || hostName.includes("..")) {
    throw new Error(
      `invalid host name ${JSON.stringify(hostName)}: ` +
        "use lowercase letters, digits, dots, dashes or underscores",
    );
  }
}

function resolvePaths(options) {
  validateHostName(options.hostName);

  const home = homeDir();
  // One shared path model: GEMINI_ADVICE_RUNTIME_DIR, then XDG_RUNTIME_DIR,
  // then the data-directory "run" fallback are resolved by config.mjs exactly
  // as the native host and MCP proxy resolve them.
  const shared = pathsFor({ env: process.env, home });
  const runtimeDir = options.runtimeDir
    ? path.resolve(options.runtimeDir)
    : shared.runtimeDir;

  const manifestDirs = {
    brave: shared.nativeHostDirs["brave-origin"],
    chrome: shared.nativeHostDirs.chrome,
    // Firefox on Linux ignores XDG_CONFIG_HOME for native messaging.
    firefox: path.join(home, ".mozilla", "native-messaging-hosts"),
  };
  const manifestDir = manifestDirs[options.browser];

  return {
    runtimeDir,
    dataDir: shared.dataDir,
    launcherPath: shared.launcherPath,
    tokenPath: path.join(runtimeDir, TOKEN_FILE_NAME),
    tokenOwnerPath: path.join(runtimeDir, TOKEN_OWNER_FILE_NAME),
    manifestDirs,
    manifestDir,
    manifestPath: path.join(manifestDir, `${options.hostName}.json`),
    hostName: options.hostName,
    browser: options.browser,
  };
}

// --- extension identity ----------------------------------------------------

function deriveExtensionId() {
  // Shared derivation with config.mjs and the validator: only the public key
  // embedded in the manifest template is read. Private keys are never opened.
  return resolveExtensionIdFromManifest(CHROME_MANIFEST_PATH);
}

function normalizeRuntime(runtime) {
  if (runtime === null || runtime === undefined) return null;
  if (typeof runtime !== "object" || Array.isArray(runtime)) {
    throw new Error("invalid standalone runtime metadata");
  }
  if (typeof runtime.binaryPath !== "string" || !path.isAbsolute(runtime.binaryPath)) {
    throw new Error("standalone runtime binaryPath must be an absolute path");
  }
  if (typeof runtime.extensionId !== "string" || !EXTENSION_ID_PATTERN.test(runtime.extensionId)) {
    throw new Error("standalone runtime extensionId must be 32 characters in a-p");
  }
  if (
    typeof runtime.firefoxGeckoId !== "string" ||
    runtime.firefoxGeckoId.length === 0 ||
    runtime.firefoxGeckoId.length > 200 ||
    /[\s\x00-\x1f\x7f]/.test(runtime.firefoxGeckoId)
  ) {
    throw new Error("standalone runtime firefoxGeckoId is invalid");
  }
  return runtime;
}

function resolveExtensionId(options) {
  const extensionId = options.extensionId ?? options.runtime?.extensionId ?? deriveExtensionId();
  if (!EXTENSION_ID_PATTERN.test(extensionId)) {
    throw new Error(
      `invalid extension ID ${JSON.stringify(extensionId)}: expected 32 characters in a-p`,
    );
  }
  return extensionId;
}

function firefoxGeckoId(runtime = null) {
  if (
    typeof runtime?.firefoxGeckoId === "string" &&
    runtime.firefoxGeckoId.length > 0
  ) {
    return runtime.firefoxGeckoId;
  }
  const manifest = readJsonFile(FIREFOX_MANIFEST_PATH, "manifests/firefox.json");
  const geckoId = manifest?.browser_specific_settings?.gecko?.id;
  if (typeof geckoId !== "string" || geckoId.length === 0) {
    throw new Error("manifests/firefox.json has no browser_specific_settings.gecko.id");
  }
  return geckoId;
}

// --- installed content -----------------------------------------------------

function launcherContent(runtimeDir, runtime = null, browser = "brave") {
  const lines = [
    "#!/bin/sh",
    `# ${MANAGED_MARKER}; reinstall instead of editing.`,
    `GEMINI_ADVICE_RUNTIME_DIR=${shQuote(runtimeDir)}`,
    "export GEMINI_ADVICE_RUNTIME_DIR",
  ];
  if (typeof runtime?.binaryPath === "string" && runtime.binaryPath.length > 0) {
    lines.push(`GEMINI_ADVICE_NATIVE_BROWSER=${shQuote(browser)}`, "export GEMINI_ADVICE_NATIVE_BROWSER");
    lines.push(
      `exec ${shQuote(runtime.binaryPath)} native-host "$@"`,
      "",
    );
    return lines.join("\n");
  }
  lines.push(`exec ${shQuote(process.execPath)} ${shQuote(NATIVE_HOST_PATH)} "$@"`, "");
  return lines.join("\n");
}

function expectedHostManifest(paths, extensionId, runtime = null) {
  const manifest = {
    name: paths.hostName,
    description: HOST_DESCRIPTION,
    path: paths.launcherPath,
    type: "stdio",
  };

  if (paths.browser === "firefox") {
    manifest.allowed_extensions = [firefoxGeckoId(runtime)];
  } else {
    manifest.allowed_origins = [`chrome-extension://${extensionId}/`];
  }

  return manifest;
}

function mcpSnippet(paths, runtime = null) {
  const standalone = typeof runtime?.binaryPath === "string" && runtime.binaryPath.length > 0;
  return {
    mcp: {
      servers: {
        gemini: {
          type: "local",
          command: standalone ? [runtime.binaryPath, "mcp"] : [process.execPath, MCP_SERVER_PATH],
          cwd: standalone ? path.dirname(runtime.binaryPath) : ROOT,
          environment: {
            GEMINI_ADVICE_RUNTIME_DIR: paths.runtimeDir,
          },
          timeout: { execution: 900000 },
          pool: true,
          codemode: true,
        },
      },
    },
  };
}

// --- filesystem safety -----------------------------------------------------

function assertNotSymlink(target, label) {
  const stats = lstatOrNull(target);
  if (stats?.isSymbolicLink()) {
    throw new Error(`refusing to use a symlink for the ${label}: ${target}`);
  }
  return stats;
}

// Refuse a world-writable directory anywhere in the parent chain unless it is
// sticky (like /tmp), so a token or launcher cannot be planted by another user.
function assertSafeParentChain(targetDir) {
  let current = path.resolve(targetDir);

  while (true) {
    const stats = statOrNull(current);
    if (stats) {
      if (!stats.isDirectory()) {
        throw new Error(`path component is not a directory: ${current}`);
      }
      if ((stats.mode & 0o002) !== 0 && (stats.mode & 0o1000) === 0) {
        throw new Error(
          `refusing to install under a world-writable directory without the sticky bit: ${current}`,
        );
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

function ensureDirTracked(targetDir, mode, tracker) {
  const missing = [];
  let current = path.resolve(targetDir);

  while (true) {
    const stats = lstatOrNull(current);
    if (stats) {
      if (stats.isSymbolicLink()) {
        throw new Error(`refusing to use a symlink as a managed directory: ${current}`);
      }
      if (!stats.isDirectory()) {
        throw new Error(`managed path is not a directory: ${current}`);
      }
      break;
    }

    missing.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  for (const directory of missing) {
    fs.mkdirSync(directory, { mode });
    tracker.dir(directory);
    fs.chmodSync(directory, mode);
  }
}

function isDirectoryEmpty(directory) {
  return fs.readdirSync(directory).length === 0;
}

// The runtime directory holds the bridge token, so it must be 0700. An
// existing directory is only tightened when it is empty or already holds our
// token; otherwise chmod could hit a directory the user pointed us at by
// mistake (for example $HOME).
function ensureRuntimeDir(runtimeDir, tracker) {
  const stats = lstatOrNull(runtimeDir);
  if (!stats) {
    ensureDirTracked(runtimeDir, RUNTIME_DIR_MODE, tracker);
    return;
  }

  if (stats.isSymbolicLink()) {
    throw new Error(`refusing to use a symlink as the runtime directory: ${runtimeDir}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`runtime directory is not a directory: ${runtimeDir}`);
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(`runtime directory is not owned by the current user: ${runtimeDir}`);
  }

  const mode = stats.mode & 0o777;
  if (mode === RUNTIME_DIR_MODE) {
    return;
  }

  const token = lstatOrNull(path.join(runtimeDir, TOKEN_FILE_NAME));
  if (token || isDirectoryEmpty(runtimeDir)) {
    fs.chmodSync(runtimeDir, RUNTIME_DIR_MODE);
    return;
  }

  throw new Error(
    `runtime directory ${runtimeDir} has mode ${modeString(mode)}, expected 0700; ` +
      "chmod it or choose another --runtime-dir",
  );
}

function fsyncDirectory(directory) {
  let fd = null;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is best effort; not all filesystems support it.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function writeFileAtomic(target, content, mode) {
  const directory = path.dirname(target);
  const existing = lstatOrNull(target);

  if (existing?.isSymbolicLink()) {
    throw new Error(`refusing to replace a symlink: ${target}`);
  }
  if (existing && !existing.isFile()) {
    throw new Error(`refusing to replace a non-file: ${target}`);
  }

  const tempPath = path.join(
    directory,
    `.${path.basename(target)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW;

  let fd = null;
  try {
    fd = fs.openSync(tempPath, flags, mode);
    fs.writeFileSync(fd, content);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, target);
    fsyncDirectory(directory);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors while unwinding.
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // The temp file may never have been created.
    }
    throw error;
  }
}

function snapshotFile(target) {
  const stats = lstatOrNull(target);
  if (!stats) {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`refusing to touch a non-file: ${target}`);
  }
  return { content: fs.readFileSync(target), mode: stats.mode & 0o777 };
}

function fileNeedsUpdate(target, content, mode) {
  const stats = assertNotSymlink(target, "managed file");
  if (!stats) {
    return { write: true, chmod: false };
  }
  if (!stats.isFile()) {
    throw new Error(`refusing to replace a non-file: ${target}`);
  }

  const current = fs.readFileSync(target);
  if (!current.equals(Buffer.from(content))) {
    return { write: true, chmod: false };
  }

  return { write: false, chmod: (stats.mode & 0o777) !== mode };
}

function createTracker() {
  const entries = [];

  return {
    dir(directory) {
      entries.push({ kind: "dir", path: directory });
    },
    file(target, backup) {
      entries.push({ kind: "file", path: target, backup });
    },
    rollback() {
      const problems = [];

      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        try {
          if (entry.kind === "dir") {
            fs.rmdirSync(entry.path);
          } else if (entry.backup) {
            writeFileAtomic(entry.path, entry.backup.content, entry.backup.mode);
          } else {
            fs.unlinkSync(entry.path);
          }
        } catch (error) {
          const ignorable =
            error.code === "ENOENT" ||
            error.code === "ENOTEMPTY" ||
            error.code === "EEXIST" ||
            error.code === "ENOTDIR";
          if (!ignorable) {
            problems.push(`${entry.path}: ${error.message}`);
          }
        }
      }

      entries.length = 0;
      return problems;
    },
  };
}

// --- token -----------------------------------------------------------------

function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// Token text is trimmed before validation: config.writeTokenAtomic appends a
// newline, while this installer writes a bare hex token. Both are the same
// token to config.readToken.
function readValidToken(tokenPath, stats) {
  if (stats.size > LIMITS.maxTokenBytes) return null;
  let text;
  try {
    text = fs.readFileSync(tokenPath, "utf8");
  } catch {
    return null;
  }
  return tokenProblem(text) === null ? text.trim() : null;
}

function ensureToken(tokenPath, rotate, tracker) {
  const stats = assertNotSymlink(tokenPath, "token file");
  if (stats && !stats.isFile()) {
    throw new Error(`token path is not a regular file: ${tokenPath}`);
  }
  if (stats && typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(`token file is not owned by the current user: ${tokenPath}`);
  }

  if (stats && !rotate && stats.size > 0) {
    const current = readValidToken(tokenPath, stats);
    if (current !== null) {
      if ((stats.mode & 0o777) !== TOKEN_MODE) {
        fs.chmodSync(tokenPath, TOKEN_MODE);
      }
      return { action: "preserved", token: current, written: false };
    }
    // A corrupt token helps nobody: fall through and regenerate it.
  }

  const backup = stats
    ? { content: fs.readFileSync(tokenPath), mode: stats.mode & 0o777 }
    : null;

  tracker.file(tokenPath, backup);
  const token = randomBytes(32).toString("hex");
  writeFileAtomic(tokenPath, token, TOKEN_MODE);

  if (!stats) {
    return { action: "created", token, written: true };
  }
  return { action: rotate ? "rotated" : "repaired", token, written: true };
}

function tokenOwnerContent(token) {
  return `${JSON.stringify({ version: 1, tokenSha256: sha256Text(token) })}\n`;
}

// Record which token this installer wrote so uninstall never removes a token
// file that appeared by other means.
function writeTokenOwner(ownerPath, token, tracker) {
  const content = tokenOwnerContent(token);
  const state = fileNeedsUpdate(ownerPath, content, TOKEN_MODE);
  if (state.write) {
    tracker.file(ownerPath, snapshotFile(ownerPath));
    writeFileAtomic(ownerPath, content, TOKEN_MODE);
  } else if (state.chmod) {
    fs.chmodSync(ownerPath, TOKEN_MODE);
  }
}

function tokenOwnerMatches(ownerPath, tokenPath) {
  const ownerStats = lstatOrNull(ownerPath);
  if (!ownerStats || ownerStats.isSymbolicLink() || !ownerStats.isFile()) return false;

  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  } catch {
    return false;
  }
  if (owner?.version !== 1 || typeof owner.tokenSha256 !== "string") return false;

  const tokenStats = lstatOrNull(tokenPath);
  if (!tokenStats || tokenStats.isSymbolicLink() || !tokenStats.isFile()) return false;
  const token = readValidToken(tokenPath, tokenStats);
  return token !== null && sha256Text(token) === owner.tokenSha256;
}

// --- install ---------------------------------------------------------------

function install(options) {
  const paths = resolvePaths(options);
  // Firefox only uses the gecko id, so a missing Chromium key must not block it.
  const extensionId =
    paths.browser === "firefox" && options.extensionId === null
      ? null
      : resolveExtensionId(options);

  const runtime = options.runtime ?? null;
  const runtimeExecutable = runtime?.binaryPath ?? process.execPath;
  assertExecutableFile(runtimeExecutable, runtime?.binaryPath ? "gemini-advice" : "node");

  assertSafeParentChain(paths.runtimeDir);
  assertSafeParentChain(paths.dataDir);
  assertSafeParentChain(paths.manifestDir);

  assertNotSymlink(paths.launcherPath, "launcher");
  assertNotSymlink(paths.manifestPath, "host manifest");

  const tracker = createTracker();
  const report = { token: null, launcher: null, manifest: null };

  try {
    ensureRuntimeDir(paths.runtimeDir, tracker);
    ensureDirTracked(paths.dataDir, 0o700, tracker);
    ensureDirTracked(paths.manifestDir, 0o700, tracker);

    const tokenState = ensureToken(paths.tokenPath, options.rotateToken, tracker);
    report.token = tokenState.action;
    if (tokenState.written) {
      writeTokenOwner(paths.tokenOwnerPath, tokenState.token, tracker);
    }

    const launcher = launcherContent(paths.runtimeDir, runtime, paths.browser);
    const launcherState = fileNeedsUpdate(paths.launcherPath, launcher, LAUNCHER_MODE);
    if (launcherState.write) {
      tracker.file(paths.launcherPath, snapshotFile(paths.launcherPath));
      writeFileAtomic(paths.launcherPath, launcher, LAUNCHER_MODE);
      report.launcher = "written";
    } else {
      if (launcherState.chmod) {
        fs.chmodSync(paths.launcherPath, LAUNCHER_MODE);
      }
      report.launcher = "unchanged";
    }

    const manifestText = `${JSON.stringify(expectedHostManifest(paths, extensionId, runtime), null, 2)}\n`;
    const manifestState = fileNeedsUpdate(paths.manifestPath, manifestText, MANIFEST_MODE);
    if (manifestState.write) {
      tracker.file(paths.manifestPath, snapshotFile(paths.manifestPath));
      writeFileAtomic(paths.manifestPath, manifestText, MANIFEST_MODE);
      report.manifest = "written";
    } else {
      if (manifestState.chmod) {
        fs.chmodSync(paths.manifestPath, MANIFEST_MODE);
      }
      report.manifest = "unchanged";
    }
  } catch (error) {
    const problems = tracker.rollback();
    for (const problem of problems) {
      console.error(`rollback warning: ${problem}`);
    }
    throw error;
  }

  printInstallReport(paths, extensionId, report, runtime);
}

function printInstallReport(paths, extensionId, report, runtime = null) {
  const lines = [
    `gemini-advice native messaging host installed for ${BROWSER_LABELS[paths.browser]}`,
  ];
  if (extensionId !== null) {
    lines.push(`  extension id: ${extensionId}`);
  }
  lines.push(
    `  host manifest: ${paths.manifestPath} (${report.manifest})`,
    `  launcher: ${paths.launcherPath} (${report.launcher}, mode ${modeString(LAUNCHER_MODE)})`,
    `  runtime dir: ${paths.runtimeDir} (mode ${modeString(RUNTIME_DIR_MODE)})`,
    `  token: ${paths.tokenPath} (mode ${modeString(TOKEN_MODE)}, ${report.token})`,
  );

  if (paths.browser === "firefox") {
    lines.push(
      `  firefox extension id: ${firefoxGeckoId(runtime)} (${runtime?.firefoxGeckoId ? "embedded" : "from manifests/firefox.json"})`,
    );
  }

  if (runtime?.inSetup) {
    // The standalone setup command reports the extension directory and config
    // results itself after host installation.
  } else if (typeof runtime?.binaryPath === "string" && runtime.binaryPath.length > 0) {
    lines.push(
      "",
      "  extension and OpenCode setup:",
      `    run ${shQuote(runtime.binaryPath)} setup`,
    );
  } else {
    const stageBrowser = paths.browser === "firefox" ? "firefox" : "chrome";

    lines.push(
      "",
      "  extension build:",
      `    npm run stage -- ${stageBrowser}`,
      `    load unpacked from ${path.join(ROOT, "dist", stageBrowser)}`,
      "",
      "  OpenCode MCP config:",
      ...JSON.stringify(mcpSnippet(paths, runtime), null, 2)
        .split("\n")
        .map((line) => `    ${line}`),
    );
  }

  console.log(lines.join("\n"));
}

// --- uninstall -------------------------------------------------------------

function removeEmptyDir(directory) {
  try {
    fs.rmdirSync(directory);
    return true;
  } catch (error) {
    if (
      error.code === "ENOENT" ||
      error.code === "ENOTEMPTY" ||
      error.code === "EEXIST" ||
      error.code === "ENOTDIR"
    ) {
      return false;
    }
    throw error;
  }
}

function manifestDependsOnLauncher(manifestPath, launcherPath) {
  const stats = lstatOrNull(manifestPath);
  if (!stats || stats.isSymbolicLink() || !stats.isFile()) return false;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return false;
  }
  return manifest?.path === launcherPath;
}

// Every host manifest (any browser, any host name) that still points at the
// shared launcher keeps the launcher and token alive.
function dependentManifests(paths) {
  const found = [];
  for (const directory of new Set(Object.values(paths.manifestDirs))) {
    let entries;
    try {
      entries = fs.readdirSync(directory);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const candidate = path.join(directory, entry);
      if (manifestDependsOnLauncher(candidate, paths.launcherPath)) found.push(candidate);
    }
  }
  return found;
}

function uninstall(options) {
  const paths = resolvePaths(options);
  const removed = [];
  const kept = [];

  const manifestStats = lstatOrNull(paths.manifestPath);
  if (manifestStats) {
    if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
      kept.push(`host manifest is not a regular file: ${paths.manifestPath}`);
    } else {
      let manifest = null;
      try {
        manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8"));
      } catch {
        manifest = null;
      }

      if (manifest?.name === paths.hostName && manifest?.path === paths.launcherPath) {
        fs.unlinkSync(paths.manifestPath);
        removed.push(paths.manifestPath);
      } else {
        kept.push(`host manifest was not created by this installer: ${paths.manifestPath}`);
      }
    }
  }

  // The launcher and token are shared by every browser host manifest that
  // points at this launcher, so they survive until the last one is gone.
  const dependents = dependentManifests(paths);

  const launcherStats = lstatOrNull(paths.launcherPath);
  if (launcherStats) {
    if (launcherStats.isSymbolicLink() || !launcherStats.isFile()) {
      kept.push(`launcher is not a regular file: ${paths.launcherPath}`);
    } else if (dependents.length > 0) {
      kept.push(
        `launcher is still used by ${dependents.length} host manifest(s): ${paths.launcherPath}`,
      );
    } else if (fs.readFileSync(paths.launcherPath, "utf8").includes(MANAGED_MARKER)) {
      fs.unlinkSync(paths.launcherPath);
      removed.push(paths.launcherPath);
    } else {
      kept.push(`launcher was not created by this installer: ${paths.launcherPath}`);
    }
  }

  const tokenStats = lstatOrNull(paths.tokenPath);
  const ownerStats = lstatOrNull(paths.tokenOwnerPath);
  const ownerMatches = tokenOwnerMatches(paths.tokenOwnerPath, paths.tokenPath);

  if (tokenStats) {
    if (tokenStats.isSymbolicLink() || !tokenStats.isFile()) {
      kept.push(`token is not a regular file: ${paths.tokenPath}`);
    } else if (dependents.length > 0) {
      kept.push(`token is still used by ${dependents.length} host manifest(s): ${paths.tokenPath}`);
    } else if (ownerMatches) {
      fs.unlinkSync(paths.tokenPath);
      removed.push(paths.tokenPath);
      if (ownerStats?.isFile() && !ownerStats.isSymbolicLink()) {
        fs.unlinkSync(paths.tokenOwnerPath);
        removed.push(paths.tokenOwnerPath);
      }
    } else {
      kept.push(`token was not created by this installer: ${paths.tokenPath}`);
    }
  }

  // A marker that no longer matches its token can never authorize a removal.
  if (ownerStats && !ownerMatches && dependents.length === 0 && lstatOrNull(paths.tokenOwnerPath)) {
    fs.unlinkSync(paths.tokenOwnerPath);
    removed.push(paths.tokenOwnerPath);
  }

  if (removeEmptyDir(paths.runtimeDir)) {
    removed.push(`${paths.runtimeDir} (empty directory)`);
  } else if (lstatOrNull(paths.runtimeDir)) {
    kept.push(`runtime directory is not empty: ${paths.runtimeDir}`);
  }

  if (removeEmptyDir(paths.dataDir)) {
    removed.push(`${paths.dataDir} (empty directory)`);
  } else if (lstatOrNull(paths.dataDir)) {
    kept.push(`data directory is not empty: ${paths.dataDir}`);
  }

  printUninstallReport(paths, removed, kept);
}

function printUninstallReport(paths, removed, kept) {
  if (removed.length === 0 && kept.length === 0) {
    console.log(
      `gemini-advice native messaging host is not installed for ` +
        `${BROWSER_LABELS[paths.browser]}; nothing to remove`,
    );
    return;
  }

  const lines = [
    removed.length > 0
      ? `gemini-advice native messaging host uninstalled for ${BROWSER_LABELS[paths.browser]}`
      : `gemini-advice native messaging host: nothing removed for ${BROWSER_LABELS[paths.browser]}`,
  ];
  for (const entry of removed) {
    lines.push(`  removed: ${entry}`);
  }
  for (const entry of kept) {
    lines.push(`  kept: ${entry}`);
  }
  console.log(lines.join("\n"));
}

// --- doctor ----------------------------------------------------------------

function checkRuntimeDir(paths, ok, issue) {
  const stats = lstatOrNull(paths.runtimeDir);
  if (!stats) {
    return issue(`runtime dir is missing: ${paths.runtimeDir}`);
  }
  if (stats.isSymbolicLink()) {
    return issue(`runtime dir is a symlink: ${paths.runtimeDir}`);
  }
  if (!stats.isDirectory()) {
    return issue(`runtime dir is not a directory: ${paths.runtimeDir}`);
  }

  const mode = stats.mode & 0o777;
  if (mode !== RUNTIME_DIR_MODE) {
    return issue(
      `runtime dir mode is ${modeString(mode)}, expected ${modeString(RUNTIME_DIR_MODE)}: ` +
        paths.runtimeDir,
    );
  }
  return ok(`runtime dir: ${paths.runtimeDir} (${modeString(mode)})`);
}

function checkToken(paths, ok, issue) {
  const stats = lstatOrNull(paths.tokenPath);
  if (!stats) {
    return issue(`token file is missing: ${paths.tokenPath}`);
  }
  if (stats.isSymbolicLink()) {
    return issue(`token file is a symlink: ${paths.tokenPath}`);
  }
  if (!stats.isFile()) {
    return issue(`token file is not a regular file: ${paths.tokenPath}`);
  }

  const mode = stats.mode & 0o777;
  if (mode !== TOKEN_MODE) {
    return issue(
      `token file mode is ${modeString(mode)}, expected ${modeString(TOKEN_MODE)}: ` +
        paths.tokenPath,
    );
  }

  if (stats.size > LIMITS.maxTokenBytes) {
    return issue(`token file is too large: ${paths.tokenPath}`);
  }
  const token = fs.readFileSync(paths.tokenPath, "utf8");
  const problem = tokenProblem(token);
  if (problem !== null) {
    return issue(`token file does not hold 32 random bytes as hex (${problem}): ${paths.tokenPath}`);
  }
  return ok(`token file: ${paths.tokenPath} (${modeString(mode)})`);
}

function checkLauncher(paths, ok, issue, runtime = null) {
  const stats = lstatOrNull(paths.launcherPath);
  if (!stats) {
    return issue(`launcher is missing: ${paths.launcherPath}`);
  }
  if (stats.isSymbolicLink()) {
    return issue(`launcher is a symlink: ${paths.launcherPath}`);
  }
  if (!stats.isFile()) {
    return issue(`launcher is not a regular file: ${paths.launcherPath}`);
  }

  const mode = stats.mode & 0o777;
  if ((mode & 0o111) === 0) {
    return issue(`launcher is not executable (mode ${modeString(mode)}): ${paths.launcherPath}`);
  }

  const content = fs.readFileSync(paths.launcherPath, "utf8");
  if (!content.startsWith("#!/bin/sh\n")) {
    return issue(`launcher does not start with a #!/bin/sh line: ${paths.launcherPath}`);
  }
  if (!content.includes(MANAGED_MARKER)) {
    return issue(`launcher is not managed by this installer: ${paths.launcherPath}`);
  }
  if (typeof runtime?.binaryPath === "string" && runtime.binaryPath.length > 0) {
    const expected = launcherContent(paths.runtimeDir, runtime, paths.browser);
    if (content !== expected) {
      return issue(
        `launcher does not match the current binary, runtime directory or browser ` +
          `(re-run setup after moving the binary): ${paths.launcherPath}`,
      );
    }
    try {
      assertExecutableFile(runtime.binaryPath, "gemini-advice runtime");
    } catch (error) {
      return issue(error.message);
    }
  }
  return ok(`launcher: ${paths.launcherPath} (${modeString(mode)})`);
}

function checkHostManifest(paths, extensionId, ok, issue, runtime = null) {
  const stats = lstatOrNull(paths.manifestPath);
  if (!stats) {
    return issue(`host manifest is missing: ${paths.manifestPath}`);
  }
  if (stats.isSymbolicLink()) {
    return issue(`host manifest is a symlink: ${paths.manifestPath}`);
  }
  if (!stats.isFile()) {
    return issue(`host manifest is not a regular file: ${paths.manifestPath}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8"));
  } catch (error) {
    return issue(`host manifest is not valid JSON: ${error.message}`);
  }

  const problems = [];
  if (manifest.name !== paths.hostName) {
    problems.push(
      `name is ${JSON.stringify(manifest.name)}, expected ${JSON.stringify(paths.hostName)}`,
    );
  }
  if (manifest.path !== paths.launcherPath) {
    problems.push(
      `path is ${JSON.stringify(manifest.path)}, expected ${JSON.stringify(paths.launcherPath)}`,
    );
  }
  if (manifest.type !== "stdio") {
    problems.push(`type is ${JSON.stringify(manifest.type)}, expected "stdio"`);
  }

  if (paths.browser === "firefox") {
    let geckoId = null;
    try {
      geckoId = firefoxGeckoId(runtime);
    } catch (error) {
      problems.push(error.message);
    }
    const allowed = Array.isArray(manifest.allowed_extensions)
      ? manifest.allowed_extensions
      : [];
    if (
      geckoId !== null &&
      (allowed.length !== 1 || allowed[0] !== geckoId)
    ) {
      problems.push(
        `allowed_extensions is ${JSON.stringify(manifest.allowed_extensions)}, ` +
          `expected ${JSON.stringify([geckoId])}`,
      );
    }
  } else if (extensionId !== null) {
    const expected = `chrome-extension://${extensionId}/`;
    const allowed = Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins : [];
    if (allowed.length !== 1 || allowed[0] !== expected) {
      problems.push(
        `allowed_origins is ${JSON.stringify(manifest.allowed_origins)}, ` +
          `expected ${JSON.stringify([expected])}`,
      );
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) {
      issue(`host manifest: ${problem}`);
    }
    return;
  }

  return ok(`host manifest: ${paths.manifestPath}`);
}

function doctor(options) {
  const rows = [];
  const ok = (message) => rows.push({ status: "ok", message });
  const issue = (message) => rows.push({ status: "issue", message });
  const runtime = options.runtime ?? null;
  const runtimeExecutable = runtime?.binaryPath ?? process.execPath;
  const runtimeLabel = runtime?.binaryPath ? "runtime" : "node";

  try {
    assertExecutableFile(runtimeExecutable, runtimeLabel);
    ok(`${runtimeLabel}: ${runtimeExecutable}`);
  } catch (error) {
    issue(error.message);
  }

  const paths = resolvePaths(options);

  let extensionId = null;
  if (paths.browser !== "firefox" || options.extensionId !== null) {
    try {
      extensionId = resolveExtensionId(options);
      ok(`extension id: ${extensionId}`);
    } catch (error) {
      issue(`extension id: ${error.message}`);
    }
  }

  checkRuntimeDir(paths, ok, issue);
  checkToken(paths, ok, issue);
  checkLauncher(paths, ok, issue, runtime);
  checkHostManifest(paths, extensionId, ok, issue, runtime);

  console.log(`gemini-advice bridge doctor (${BROWSER_LABELS[paths.browser]})`);
  for (const row of rows) {
    console.log(`  ${row.status.padEnd(5)} ${row.message}`);
  }

  const issues = rows.filter((row) => row.status === "issue").length;
  if (issues > 0) {
    console.log(`doctor found ${issues} issue${issues === 1 ? "" : "s"}`);
    return 1;
  }

  console.log("doctor: all checks passed");
  return 0;
}

// --- entry point -----------------------------------------------------------

function printId(options) {
  process.stdout.write(`${resolveExtensionId(options)}\n`);
}

function main(argv, runtime = null) {
  try {
    const options = parseArgs(argv);
    options.runtime = normalizeRuntime(runtime);

    if (options.help) {
      printUsage();
      return 0;
    }

    switch (options.command) {
      case "install":
        install(options);
        return 0;
      case "uninstall":
        uninstall(options);
        return 0;
      case "doctor":
        return doctor(options);
      case "print-id":
        printId(options);
        return 0;
      default:
        throw new UsageError(`unknown command: ${options.command}`);
    }
  } catch (error) {
    console.error(`gemini-advice install: ${error.message}`);
    if (error instanceof UsageError) {
      console.error("Run with --help for usage.");
    }
    return 1;
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entry);
  } catch {
    return false;
  }
}

export { main as runInstaller, mcpSnippet };

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
