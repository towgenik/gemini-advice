#!/usr/bin/env node
// One-command local setup for gemini-advice.
//
//   setup [--browser brave|chrome|firefox]
//         [--opencode-config <path> | --no-opencode]
//         [--runtime-dir <path>] [--stage-out <dir>]
//
// Stages the browser extension, installs the native messaging host and its
// runtime token, merges the Gemini MCP server into the OpenCode configuration
// (with a backup of any changed file), then runs the installer doctor.
// It never reads browser cookies or profiles, never prints the bridge token,
// and never automates browser sign-in or CAPTCHA steps.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { pathsFor } from "../bridge/config.mjs";

const ROOT = (() => {
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
})();
const STAGE_SCRIPT = path.join(ROOT, "scripts", "stage.mjs");
const INSTALLER_SCRIPT = path.join(ROOT, "bridge", "install.mjs");
const MCP_SERVER_PATH = path.join(ROOT, "bridge", "mcp-server.mjs");

const BROWSERS = new Set(["brave", "chrome", "firefox"]);
const BROWSER_LABELS = {
  brave: "Brave Origin",
  chrome: "Google Chrome",
  firefox: "Firefox (experimental)",
};
const BROWSER_STAGE_TARGETS = {
  brave: "chrome",
  chrome: "chrome",
  firefox: "firefox",
};
const DEFAULT_STAGE_OUT = path.join(ROOT, "dist");
const MCP_EXECUTION_TIMEOUT_MS = 900000;
const CONFIG_MODE = 0o600;

class UsageError extends Error {}

function printUsage() {
  console.log(`Usage: npm run setup -- [options]

Options:
  --browser <name>          brave (Brave Origin, default), chrome or firefox
  --opencode-config <path>  OpenCode config to update (default: $OPENCODE_CONFIG,
                            else $XDG_CONFIG_HOME/opencode/opencode.json)
  --no-opencode             Do not update any OpenCode config; print the MCP snippet
  --runtime-dir <path>      Custom bridge runtime directory (default: XDG runtime path)
  --stage-out <dir>         Stage the extension under <dir>/<browser> (default: dist/)
  -h, --help                Show this help

Examples:
  npm run setup
  npm run setup -- --browser chrome
  npm run setup -- --opencode-config ./opencode.json`);
}

function parseArgs(argv) {
  const options = {
    browser: "brave",
    opencodeConfig: null,
    noOpencode: false,
    runtimeDir: null,
    stageOut: DEFAULT_STAGE_OUT,
    help: false,
  };
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--no-opencode") {
      if (seen.has("--no-opencode")) throw new UsageError("--no-opencode may only be given once");
      seen.add("--no-opencode");
      options.noOpencode = true;
      continue;
    }

    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const valueFlags = new Map([
      ["--browser", "browser"],
      ["--opencode-config", "opencodeConfig"],
      ["--runtime-dir", "runtimeDir"],
      ["--stage-out", "stageOut"],
    ]);

    if (valueFlags.has(flag)) {
      if (seen.has(flag)) throw new UsageError(`${flag} may only be given once`);
      seen.add(flag);

      let value;
      if (equals === -1) {
        index += 1;
        if (index >= argv.length) throw new UsageError(`${flag} requires a value`);
        value = argv[index];
      } else {
        value = arg.slice(equals + 1);
      }
      if (value.length === 0) throw new UsageError(`${flag} requires a value`);
      options[valueFlags.get(flag)] = value;
      continue;
    }

    throw new UsageError(`unknown argument: ${arg}`);
  }

  if (options.help) return options;
  if (!BROWSERS.has(options.browser)) {
    throw new UsageError(`unknown browser "${options.browser}": expected brave, chrome or firefox`);
  }
  if (options.noOpencode && options.opencodeConfig !== null) {
    throw new UsageError("--no-opencode cannot be combined with --opencode-config");
  }
  options.stageOut = path.resolve(options.stageOut);
  if (options.opencodeConfig !== null) options.opencodeConfig = path.resolve(options.opencodeConfig);
  if (options.runtimeDir !== null) options.runtimeDir = path.resolve(options.runtimeDir);
  return options;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function canonicalPath(targetPath) {
  const pendingParts = [];
  let current = path.resolve(targetPath);

  while (true) {
    try {
      const resolved = fs.realpathSync(current);
      return path.join(resolved, ...pendingParts);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`cannot resolve path: ${targetPath}`);
      }
      pendingParts.unshift(path.basename(current));
      current = parent;
    }
  }
}

function runNodeStep(title, args, { capture = false } = {}) {
  console.log(`\n==> ${title}`);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: process.env,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
  });
  if (capture && result.stdout) process.stdout.write(result.stdout);
  if (result.error) {
    throw new Error(`${title} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (capture && result.stderr) process.stderr.write(result.stderr);
    throw new Error(`${title} failed with exit code ${result.status ?? "unknown"}`);
  }
  return result;
}

function assertReplaceableStageTarget(target) {
  const stats = lstatOrNull(target);
  if (!stats) return false;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`refusing to replace a non-directory staging target: ${target}`);
  }
  const manifestPath = path.join(target, "manifest.json");
  const manifestStats = lstatOrNull(manifestPath);
  if (!manifestStats || manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
    throw new Error(`refusing to replace a directory without a staged manifest: ${target}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error(`refusing to replace a directory with an invalid staged manifest: ${target}`);
  }
  if (!isObject(manifest) || manifest.name !== "gemini-advice") {
    throw new Error(`refusing to replace a directory that is not a gemini-advice stage: ${target}`);
  }
  return true;
}

function stageExtension(stageTarget, stageOut) {
  if (stageOut === DEFAULT_STAGE_OUT) {
    runNodeStep("Staging the extension", [STAGE_SCRIPT, stageTarget, "--out", stageOut]);
    return;
  }

  const rootStats = lstatOrNull(stageOut);
  if (rootStats?.isSymbolicLink()) {
    throw new Error(`refusing to use a symlink as the stage output root: ${stageOut}`);
  }
  if (rootStats && !rootStats.isDirectory()) {
    throw new Error(`stage output root is not a directory: ${stageOut}`);
  }
  const canonical = canonicalPath(stageOut);
  const relativeToRepo = path.relative(ROOT, canonical);
  const insideRepo =
    relativeToRepo === "" ||
    (!relativeToRepo.startsWith("..") && !path.isAbsolute(relativeToRepo));
  if (insideRepo) {
    throw new Error(
      "refusing to stage anywhere inside the repository except dist/; use dist/ or a scratch directory outside the repo",
    );
  }

  fs.mkdirSync(stageOut, { recursive: true, mode: 0o700 });
  const target = path.join(stageOut, stageTarget);
  const hadExisting = assertReplaceableStageTarget(target);
  const tempRoot = fs.mkdtempSync(path.join(stageOut, ".gemini-advice-stage-"));
  let preserveTempRoot = false;

  try {
    runNodeStep(
      "Staging the extension",
      [STAGE_SCRIPT, stageTarget, "--out", tempRoot],
      { capture: true },
    );
    const freshTarget = path.join(tempRoot, stageTarget);
    if (hadExisting) {
      const previous = path.join(tempRoot, "previous");
      fs.renameSync(target, previous);
      try {
        fs.renameSync(freshTarget, target);
      } catch (error) {
        try {
          fs.renameSync(previous, target);
        } catch {
          preserveTempRoot = true;
          throw new Error(
            `${error.message}; previous staged copy preserved at ${previous}`,
          );
        }
        throw error;
      }
    } else {
      fs.renameSync(freshTarget, target);
    }
    console.log(`Staged ${stageTarget} extension: ${target}`);
  } finally {
    if (!preserveTempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function resolveOpenCodeConfigPath(explicit) {
  if (explicit !== null) return explicit;
  const fromEnv = process.env.OPENCODE_CONFIG;
  if (typeof fromEnv === "string" && fromEnv.length > 0) return path.resolve(fromEnv);
  const paths = pathsFor({ env: process.env, home: os.homedir() });
  return path.join(paths.configRoot, "opencode", "opencode.json");
}

function buildGeminiServer(existing, runtimeDir, serverRuntime = null) {
  const current = isObject(existing) ? existing : {};
  const currentEnvironment = isObject(current.environment) ? current.environment : {};
  const currentTimeout = isObject(current.timeout) ? current.timeout : {};
  const existingExecution =
    Number.isInteger(currentTimeout.execution) && currentTimeout.execution > 0
      ? currentTimeout.execution
      : MCP_EXECUTION_TIMEOUT_MS;
  const command =
    Array.isArray(serverRuntime?.command) && serverRuntime.command.length > 0
      ? serverRuntime.command
      : [process.execPath, MCP_SERVER_PATH];
  const cwd =
    typeof serverRuntime?.cwd === "string" && serverRuntime.cwd.length > 0
      ? serverRuntime.cwd
      : ROOT;
  return {
    ...current,
    type: "local",
    command,
    cwd,
    environment: {
      ...currentEnvironment,
      GEMINI_ADVICE_RUNTIME_DIR: runtimeDir,
    },
    timeout: {
      ...currentTimeout,
      execution: Math.max(MCP_EXECUTION_TIMEOUT_MS, existingExecution),
    },
    pool: true,
    codemode: true,
  };
}

function looksLikeServerEntry(value) {
  return (
    isObject(value) &&
    (typeof value.type === "string" ||
      Array.isArray(value.command) ||
      typeof value.command === "string")
  );
}

function mergeOpenCodeConfig(existing, runtimeDir, serverRuntime = null) {
  if (!isObject(existing)) {
    throw new Error("OpenCode config root must be a JSON object");
  }
  const config = JSON.parse(JSON.stringify(existing));

  let servers;
  if (!Object.hasOwn(config, "mcp")) {
    config.mcp = { servers: {} };
    servers = config.mcp.servers;
  } else if (!isObject(config.mcp)) {
    throw new Error('OpenCode config "mcp" must be an object');
  } else if (Object.hasOwn(config.mcp, "servers")) {
    if (!isObject(config.mcp.servers)) {
      throw new Error('OpenCode config "mcp.servers" must be an object');
    }
    servers = config.mcp.servers;
  } else if (
    Object.hasOwn(config.mcp, "gemini") ||
    Object.values(config.mcp).some(looksLikeServerEntry)
  ) {
    // Older OpenCode shape: server entries live directly under "mcp".
    servers = config.mcp;
  } else {
    config.mcp.servers = {};
    servers = config.mcp.servers;
  }

  const existingEntry = isObject(servers.gemini) ? servers.gemini : undefined;
  servers.gemini = buildGeminiServer(existingEntry, runtimeDir, serverRuntime);
  return config;
}

function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

function fsyncDirectory(directory) {
  let fd = null;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch {
    // Best effort: not every filesystem permits directory fsync.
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

function ensureConfigDirectory(directory) {
  const stats = lstatOrNull(directory);
  if (stats) {
    if (stats.isSymbolicLink()) {
      throw new Error(`refusing to use a symlink as the OpenCode config directory: ${directory}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`OpenCode config directory is not a directory: ${directory}`);
    }
    return;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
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

  ensureConfigDirectory(directory);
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
    writeAll(fd, Buffer.from(content, "utf8"));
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
      // Temp file may never have been created.
    }
    throw error;
  }
}

function writeBackup(target, content, mode) {
  const directory = path.dirname(target);
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+$/, "");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? "" : `-${attempt}`;
    const candidate = `${target}.backup-gemini-advice-${stamp}${suffix}`;
    let fd;
    try {
      fd = fs.openSync(
        candidate,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        mode,
      );
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    try {
      writeAll(fd, content);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors while unwinding.
      }
      fd = null;
      try {
        fs.unlinkSync(candidate);
      } catch {
        // Best effort cleanup of the partial backup.
      }
      throw error;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
    fsyncDirectory(directory);
    return candidate;
  }
  throw new Error(`could not allocate a unique backup path next to ${target}`);
}

function assertConfigDirectoryUsable(directory) {
  let current = path.resolve(directory);
  while (true) {
    const stats = lstatOrNull(current);
    if (stats) {
      if (stats.isSymbolicLink()) {
        throw new Error(`refusing to use a symlink as the OpenCode config directory: ${current}`);
      }
      if (!stats.isDirectory()) {
        throw new Error(`OpenCode config directory is not a directory: ${current}`);
      }
      return;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function loadOpenCodeConfig(configPath, runtimeDir, serverRuntime = null) {
  assertConfigDirectoryUsable(path.dirname(configPath));
  const stats = lstatOrNull(configPath);
  if (stats?.isSymbolicLink()) {
    throw new Error(`refusing to update a symlinked OpenCode config: ${configPath}`);
  }
  if (stats && !stats.isFile()) {
    throw new Error(`OpenCode config is not a regular file: ${configPath}`);
  }

  let existing = {};
  let existingText = null;
  let mode = CONFIG_MODE;
  if (stats) {
    existingText = fs.readFileSync(configPath, "utf8");
    mode = stats.mode & 0o777;
    try {
      existing = JSON.parse(existingText);
    } catch {
      // Do not echo parser excerpts: they can contain pieces of adjacent
      // provider keys in an OpenCode config.
      throw new Error(`OpenCode config at ${configPath} is not valid JSON; fix the syntax and re-run setup`);
    }
  }

  const merged = mergeOpenCodeConfig(existing, runtimeDir, serverRuntime);
  const nextText = `${JSON.stringify(merged, null, 2)}\n`;
  return { stats, existingText, mode, nextText };
}

function preflightOpenCodeConfig(configPath, runtimeDir, serverRuntime = null) {
  loadOpenCodeConfig(configPath, runtimeDir, serverRuntime);
}

function configureOpenCode(configPath, runtimeDir, serverRuntime = null) {
  const { stats, existingText, mode, nextText } = loadOpenCodeConfig(configPath, runtimeDir, serverRuntime);

  if (existingText === nextText) {
    return { action: "unchanged", path: configPath, backup: null };
  }

  let backup = null;
  if (stats) {
    backup = writeBackup(configPath, Buffer.from(existingText, "utf8"), CONFIG_MODE);
  }
  try {
    writeFileAtomic(configPath, nextText, mode);
  } catch (error) {
    if (backup !== null) {
      try {
        fs.unlinkSync(backup);
      } catch {
        // Best effort: the original config was not modified.
      }
    }
    throw error;
  }
  return { action: stats ? "updated" : "created", path: configPath, backup };
}

function nextSteps(options, stageDir, runtimeDir) {
  const lines = ["", "Setup complete. Finish the browser handoff:", ""];
  if (options.browser === "firefox") {
    lines.push(
      "  1. Open about:debugging#/runtime/this-firefox in Firefox (experimental).",
      "  2. Click Load Temporary Add-on and choose:",
      `       ${path.join(stageDir, "manifest.json")}`,
      "  3. Open https://gemini.google.com/app in Firefox and sign in if prompted.",
    );
  } else {
    const extensionsUrl = options.browser === "brave" ? "brave://extensions" : "chrome://extensions";
    const browserLabel = BROWSER_LABELS[options.browser];
    lines.push(
      `  1. Open ${extensionsUrl} in ${browserLabel}.`,
      "  2. Turn on Developer mode, click Load unpacked, and select:",
      `       ${stageDir}`,
      "     (If gemini-advice is already loaded, click Reload on its card only when its loaded path is this same directory; otherwise remove it and Load unpacked again.)",
      "  3. Open https://gemini.google.com/app in that browser and sign in if prompted.",
      "     Restart the browser if it reports the native messaging host missing or the host manifest/launcher changed.",
    );
  }
  lines.push(
    "  4. Restart OpenCode so it starts the gemini MCP server.",
    "  5. Check the extension popup (Bridge on / Gemini ready), or call",
    "     gemini_status with action \"health\" and expect \"bridge: connected\".",
    "",
    `  Native host doctor: node bridge/install.mjs doctor --browser ${options.browser} --runtime-dir ${shQuote(runtimeDir)}`,
    "  Manual: manual/install.md    Troubleshooting: manual/troubleshooting.md",
  );
  return lines.join("\n");
}

function runSetupCliMain() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`setup: ${error.message}`);
    printUsage();
    process.exit(1);
  }

  if (options.help) {
    printUsage();
    process.exit(0);
  }

  try {
    console.log(`gemini-advice setup (${BROWSER_LABELS[options.browser]})`);
    const stageTarget = BROWSER_STAGE_TARGETS[options.browser];
    const stageOut = options.stageOut;
    const runtimeDir = options.runtimeDir ?? pathsFor({ env: process.env, home: os.homedir() }).runtimeDir;
    const configPath = options.noOpencode ? null : resolveOpenCodeConfigPath(options.opencodeConfig);

    // Validate an existing OpenCode config before staging or installing any host
    // files, so an invalid/symlinked config fails without partial side effects.
    if (configPath !== null) preflightOpenCodeConfig(configPath, runtimeDir);

    stageExtension(stageTarget, stageOut);

    runNodeStep("Installing the native messaging host", [
      INSTALLER_SCRIPT,
      "install",
      "--browser",
      options.browser,
      "--runtime-dir",
      runtimeDir,
    ]);

    let configReport = null;
    if (options.noOpencode) {
      console.log("\n==> OpenCode MCP configuration");
      console.log("Skipped (--no-opencode). Copy the snippet printed above into your OpenCode config.");
    } else {
      console.log("\n==> Configuring OpenCode MCP server");
      configReport = configureOpenCode(configPath, runtimeDir);
      if (configReport.action === "unchanged") {
        console.log(`OpenCode config already up to date: ${configReport.path}`);
      } else if (configReport.action === "created") {
        console.log(`OpenCode config created: ${configReport.path}`);
      } else {
        console.log(`OpenCode config updated: ${configReport.path}`);
        console.log(`  backup: ${configReport.backup}`);
      }
    }

    runNodeStep("Checking the installation", [
      INSTALLER_SCRIPT,
      "doctor",
      "--browser",
      options.browser,
      "--runtime-dir",
      runtimeDir,
    ]);

    const socket = path.join(runtimeDir, "bridge.sock");
    const socketStats = lstatOrNull(socket);
    if (!socketStats) {
      console.log("\nBridge socket: not running yet (load or reload the extension in the browser).");
    } else if (!socketStats.isSocket()) {
      console.log(`\nBridge socket path exists but is not a socket (stale file?): ${socket}`);
    } else {
      console.log(
        `\nBridge socket present: ${socket} (connection not probed; confirm with gemini_status action "health").`,
      );
    }

    console.log(nextSteps(options, path.join(stageOut, stageTarget), runtimeDir));
  } catch (error) {
    console.error(`\nsetup: ${error.message}`);
    process.exit(1);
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

export {
  buildGeminiServer,
  configureOpenCode,
  mergeOpenCodeConfig,
  preflightOpenCodeConfig,
  resolveOpenCodeConfigPath,
};

if (isMainModule()) runSetupCliMain();
