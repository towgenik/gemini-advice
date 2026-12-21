// Self-contained release CLI logic for gemini-advice.
//
// The compiled binary embeds the extension files and manifest templates, so a
// user needs only the single downloaded executable: no git clone, no npm
// install, no compiler and no Node.js runtime.

import fs from "node:fs";
import os from "node:os";
import process from "node:process";
import path from "node:path";

import { pathsFor } from "../bridge/config.mjs";
import { mcpSnippet, runInstaller } from "../bridge/install.mjs";
import { runNativeHost } from "../bridge/native-host.mjs";
import { runMcpServer } from "../bridge/mcp-server.mjs";
import {
  configureOpenCode,
  preflightOpenCodeConfig,
  resolveOpenCodeConfigPath,
} from "./setup.mjs";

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
const REPO_URL = "https://github.com/towgenik/gemini-advice";

class UsageError extends Error {}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function printHelp(version) {
  console.log(`gemini-advice ${version} — self-contained Gemini advice bridge and browser extension

Usage:
  gemini-advice setup [options]     Extract bundled extension, install native host, update OpenCode config, run doctor
  gemini-advice doctor [options]    Verify the native host installation
  gemini-advice install [options]   Install/update only the native host
  gemini-advice uninstall [options] Remove the native host files
  gemini-advice print-id            Print the pinned Chromium extension ID
  gemini-advice mcp                 Run the MCP stdio server (used by OpenCode)
  gemini-advice native-host         Run the native messaging host (launched by the browser)
  gemini-advice --version           Print version

Setup options:
  --browser <name>          brave (Brave Origin, default), chrome or firefox (experimental)
  --opencode-config <path>  OpenCode config to update (default: $OPENCODE_CONFIG or
                            $XDG_CONFIG_HOME/opencode/opencode.json)
  --no-opencode             Do not update OpenCode config; print the MCP snippet instead
  --runtime-dir <path>      Custom bridge runtime directory (default: XDG runtime path)
  --extension-dir <dir>     Where to extract the bundled extension
                            (default: <dataDir>/extension/<chrome|firefox>)
  -h, --help                Show this help

Host options (doctor/install/uninstall):
  --browser <name>, --runtime-dir <path>, --host-name <name>, --extension-id <id>, --rotate-token

After setup, load the printed extension directory as unpacked in your browser,
sign in to https://gemini.google.com/app, and restart OpenCode.
More: ${REPO_URL}`);
}

function parseSetupArgs(argv) {
  const options = {
    browser: "brave",
    opencodeConfig: null,
    noOpencode: false,
    runtimeDir: null,
    extensionDir: null,
    help: false,
  };
  const seen = new Set();
  const valueFlags = new Map([
    ["--browser", "browser"],
    ["--opencode-config", "opencodeConfig"],
    ["--runtime-dir", "runtimeDir"],
    ["--extension-dir", "extensionDir"],
  ]);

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
  if (options.opencodeConfig !== null) options.opencodeConfig = path.resolve(options.opencodeConfig);
  if (options.runtimeDir !== null) options.runtimeDir = path.resolve(options.runtimeDir);
  if (options.extensionDir !== null) options.extensionDir = path.resolve(options.extensionDir);
  return options;
}

function ensureDirectory(directory, label) {
  const stats = lstatOrNull(directory);
  if (stats) {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`refusing to use a non-directory ${label}: ${directory}`);
    }
    return;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const after = lstatOrNull(directory);
  if (!after || after.isSymbolicLink() || !after.isDirectory()) {
    throw new Error(`could not create ${label}: ${directory}`);
  }
}

function isReplaceableExtensionDirectory(target) {
  const stats = lstatOrNull(target);
  if (!stats) return false;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`refusing to use a non-directory extension path: ${target}`);
  }
  const entries = fs.readdirSync(target);
  if (entries.length === 0) return true;

  const manifestPath = path.join(target, "manifest.json");
  const manifestStats = lstatOrNull(manifestPath);
  if (!manifestStats || manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
    throw new Error(`refusing to replace an extension directory without manifest.json: ${target}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error(`refusing to replace an extension directory with an invalid manifest.json: ${target}`);
  }
  if (!isObject(manifest) || manifest.name !== "gemini-advice") {
    throw new Error(`refusing to replace a directory that is not a gemini-advice extension: ${target}`);
  }
  return true;
}

function safeEmbeddedRelativePath(relativePath) {
  if (
    typeof relativePath !== "string" ||
    relativePath.length === 0 ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    relativePath.split("/").some((part) => part.length === 0 || part === "." || part === "..") ||
    relativePath === "manifest.json"
  ) {
    throw new Error(`invalid embedded extension path: ${JSON.stringify(relativePath)}`);
  }
  return relativePath;
}

function writeEmbeddedFile(root, relativePath, content) {
  const safePath = safeEmbeddedRelativePath(relativePath);
  const target = path.join(root, ...safePath.split("/"));
  const parent = path.dirname(target);
  const parentStats = lstatOrNull(parent);
  if (parentStats) {
    if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
      throw new Error(`invalid embedded extension directory: ${parent}`);
    }
  } else {
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const existing = lstatOrNull(target);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`invalid embedded extension file target: ${target}`);
    }
  }
  fs.writeFileSync(target, content, { mode: 0o644 });
}

function extractBundledExtension(embedded, stageTarget, targetDir) {
  if (!isObject(embedded?.extensionFiles) || !isObject(embedded?.manifests)) {
    throw new Error("release binary has no embedded extension data");
  }
  const manifestText = embedded.manifests[stageTarget];
  if (typeof manifestText !== "string") {
    throw new Error(`release binary has no embedded manifest for ${stageTarget}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new Error(`embedded manifest for ${stageTarget} is not valid JSON`);
  }
  if (!isObject(manifest) || manifest.name !== "gemini-advice") {
    throw new Error(`embedded manifest for ${stageTarget} is not a gemini-advice manifest`);
  }

  const parent = path.dirname(targetDir);
  ensureDirectory(parent, "extension parent directory");
  const hadExisting = isReplaceableExtensionDirectory(targetDir);
  const tempRoot = fs.mkdtempSync(path.join(parent, ".gemini-advice-ext-"));
  const fresh = path.join(tempRoot, "fresh");
  let preserveTempRoot = false;

  try {
    fs.mkdirSync(fresh, { mode: 0o700 });
    for (const [relativePath, base64] of Object.entries(embedded.extensionFiles)) {
      if (typeof base64 !== "string") {
        throw new Error(`embedded extension file is not base64 text: ${relativePath}`);
      }
      writeEmbeddedFile(fresh, relativePath, Buffer.from(base64, "base64"));
    }
    fs.writeFileSync(path.join(fresh, "manifest.json"), manifestText, { mode: 0o644 });

    if (hadExisting) {
      const previous = path.join(tempRoot, "previous");
      fs.renameSync(targetDir, previous);
      try {
        fs.renameSync(fresh, targetDir);
      } catch (error) {
        try {
          fs.renameSync(previous, targetDir);
        } catch {
          preserveTempRoot = true;
          throw new Error(`${error.message}; previous extension preserved at ${previous}`);
        }
        throw error;
      }
    } else {
      fs.renameSync(fresh, targetDir);
    }
  } finally {
    if (!preserveTempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  return targetDir;
}

function bridgeSocketStatus(runtimeDir) {
  const socket = path.join(runtimeDir, "bridge.sock");
  const stats = lstatOrNull(socket);
  if (!stats) {
    return `Bridge socket: not running yet (load the extension in the browser after setup).`;
  }
  if (!stats.isSocket()) {
    return `Bridge socket path exists but is not a socket (stale file?): ${socket}`;
  }
  return `Bridge socket present: ${socket} (connection not probed; confirm with gemini_status action "health").`;
}

function nextSteps(options, extensionDir, runtimeDir, binaryPath) {
  const lines = ["", "Setup complete. Finish the browser handoff:", ""];
  if (options.browser === "firefox") {
    lines.push(
      "  1. Open about:debugging#/runtime/this-firefox in Firefox (experimental).",
      "  2. Click Load Temporary Add-on and choose:",
      `       ${path.join(extensionDir, "manifest.json")}`,
      "  3. Open https://gemini.google.com/app in Firefox and sign in if prompted.",
      "     Restart Firefox if it reports the native messaging host missing.",
    );
  } else {
    const extensionsUrl = options.browser === "brave" ? "brave://extensions" : "chrome://extensions";
    lines.push(
      `  1. Open ${extensionsUrl} in ${BROWSER_LABELS[options.browser]}.`,
      "  2. Turn on Developer mode, click Load unpacked, and select:",
      `       ${extensionDir}`,
      "     (If gemini-advice is already loaded from this same directory, click Reload on its card; otherwise remove the old copy and load this one.)",
      "  3. Open https://gemini.google.com/app in that browser and sign in if prompted.",
      "     Restart the browser if it reports the native messaging host missing.",
    );
  }
  lines.push(
    "  4. Restart OpenCode so it starts the gemini MCP server.",
    "  5. Check the extension popup (Bridge on / Gemini ready), or call",
    "     gemini_status with action \"health\" and expect \"bridge: connected\".",
    "",
    `  Doctor: ${shQuote(binaryPath)} doctor --browser ${options.browser} --runtime-dir ${shQuote(runtimeDir)}`,
    `  Help: ${shQuote(binaryPath)} --help`,
  );
  return lines.join("\n");
}

function runSetup(options, { embedded, binaryPath }) {
  const paths = pathsFor({ env: process.env, home: os.homedir() });
  const stageTarget = BROWSER_STAGE_TARGETS[options.browser];
  const runtimeDir = options.runtimeDir ?? paths.runtimeDir;
  const extensionDir =
    options.extensionDir ?? path.join(paths.dataDir, "extension", stageTarget);
  const serverRuntime = {
    command: [binaryPath, "mcp"],
    cwd: path.dirname(binaryPath),
  };
  const runtime = {
    binaryPath,
    extensionId: embedded.chromeExtensionId,
    firefoxGeckoId: embedded.firefoxGeckoId,
  };
  const configPath = options.noOpencode ? null : resolveOpenCodeConfigPath(options.opencodeConfig);

  // Validate an existing OpenCode config before extracting or installing host
  // files, so an invalid/symlinked config fails without partial side effects.
  if (configPath !== null) {
    preflightOpenCodeConfig(configPath, runtimeDir, serverRuntime);
  }

  console.log(`gemini-advice ${embedded.version} setup (${BROWSER_LABELS[options.browser]})`);
  console.log("\n==> Extracting bundled extension");
  extractBundledExtension(embedded, stageTarget, extensionDir);
  console.log(`Extension ready: ${extensionDir}`);

  console.log("\n==> Installing the native messaging host");
  const installCode = runInstaller(
    ["install", "--browser", options.browser, "--runtime-dir", runtimeDir],
    { ...runtime, inSetup: true },
  );
  if (installCode !== 0) throw new Error("native messaging host installation failed");

  let configReport = null;
  if (options.noOpencode) {
    console.log("\n==> OpenCode MCP configuration");
    console.log("Skipped (--no-opencode). Add this server to your OpenCode config:");
    console.log(JSON.stringify(mcpSnippet({ ...paths, runtimeDir }, runtime), null, 2));
  } else {
    console.log("\n==> Configuring OpenCode MCP server");
    configReport = configureOpenCode(configPath, runtimeDir, serverRuntime);
    if (configReport.action === "unchanged") {
      console.log(`OpenCode config already up to date: ${configReport.path}`);
    } else if (configReport.action === "created") {
      console.log(`OpenCode config created: ${configReport.path}`);
    } else {
      console.log(`OpenCode config updated: ${configReport.path}`);
      console.log(`  backup: ${configReport.backup}`);
    }
  }

  console.log("\n==> Checking the installation");
  const doctorCode = runInstaller(
    ["doctor", "--browser", options.browser, "--runtime-dir", runtimeDir],
    runtime,
  );
  if (doctorCode !== 0) throw new Error("doctor found installation issues");

  console.log(`\n${bridgeSocketStatus(runtimeDir)}`);
  console.log(nextSteps(options, extensionDir, runtimeDir, binaryPath));
  return 0;
}

function releaseRuntime(embedded, binaryPath) {
  return {
    binaryPath,
    extensionId: embedded.chromeExtensionId,
    firefoxGeckoId: embedded.firefoxGeckoId,
  };
}

async function runReleaseCli(argv, { embedded, binaryPath = process.execPath } = {}) {
  if (!isObject(embedded) || typeof embedded.version !== "string") {
    throw new TypeError("runReleaseCli: embedded release data is required");
  }
  const runtime = releaseRuntime(embedded, binaryPath);
  const args = [...argv];

  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    printHelp(embedded.version);
    return 0;
  }
  if (args[0] === "--version" || args[0] === "version") {
    console.log(embedded.version);
    return 0;
  }

  // If a browser ever launches this binary directly with a Chromium origin,
  // route to the native-host mode (the normal install uses a launcher script).
  if (args[0].startsWith("chrome-extension://")) {
    process.env.GEMINI_ADVICE_EXTENSION_ID ??= embedded.chromeExtensionId;
    await runNativeHost();
    return process.exitCode ?? 0;
  }

  const command = args[0];
  const rest = args.slice(1);

  try {
    switch (command) {
      case "setup": {
        const options = parseSetupArgs(rest);
        if (options.help) {
          printHelp(embedded.version);
          return 0;
        }
        return runSetup(options, { embedded, binaryPath });
      }
      case "doctor":
      case "install":
      case "uninstall":
      case "print-id": {
        return runInstaller([command, ...rest], runtime);
      }
      case "mcp": {
        runMcpServer();
        return 0;
      }
      case "native-host": {
        if (process.env.GEMINI_ADVICE_NATIVE_BROWSER === "firefox") {
          process.env.GEMINI_ADVICE_FIREFOX_GECKO_ID = embedded.firefoxGeckoId;
        } else {
          process.env.GEMINI_ADVICE_EXTENSION_ID ??= embedded.chromeExtensionId;
        }
        await runNativeHost();
        return process.exitCode ?? 0;
      }
      default:
        throw new UsageError(`unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`gemini-advice: ${error.message}`);
    if (error instanceof UsageError) console.error("Run 'gemini-advice --help' for usage.");
    return 1;
  }
}

export {
  BROWSER_LABELS,
  BROWSER_STAGE_TARGETS,
  extractBundledExtension,
  parseSetupArgs,
  runReleaseCli,
};
