#!/usr/bin/env node
// Build the self-contained Linux release binary with Bun.
//
//   node scripts/build-release.mjs [--out <path>] [--target bun-linux-x64]
//
// The binary embeds the extension tree and both manifest templates at compile
// time, so users download one executable and run `gemini-advice setup`; no
// clone, npm install, compiler or Node.js runtime is required on their machine.
// Requires Bun only on the maintainer's build machine.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveExtensionIdFromManifest } from "../bridge/config.mjs";

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const EXTENSION_DIR = path.join(ROOT, "extension");
const CHROME_MANIFEST = path.join(ROOT, "manifests", "chrome.json");
const FIREFOX_MANIFEST = path.join(ROOT, "manifests", "firefox.json");
const RELEASE_CLI = path.join(ROOT, "scripts", "release-cli.mjs");

class UsageError extends Error {}

function usage() {
  console.log(`Usage: node scripts/build-release.mjs [options]

Options:
  --out <path>       Output asset path (default: dist-release/gemini-advice-<target-platform>)
  --target <target>  Bun compile target (default: bun-linux-x64)
  -h, --help         Show this help

Requires bun on PATH (or BUN=/path/to/bun).`);
}

function parseArgs(argv) {
  let out = null;
  let target = "bun-linux-x64";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--out" || arg === "--target") {
      const value = argv[index + 1];
      if (typeof value !== "string" || value.length === 0 || value.startsWith("-")) {
        throw new UsageError(`${arg} requires a value`);
      }
      index += 1;
      if (arg === "--out") out = path.resolve(value);
      else target = value;
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = path.resolve(arg.slice("--out=".length));
      continue;
    }
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
      continue;
    }
    throw new UsageError(`unknown argument: ${arg}`);
  }
  if (!/^bun-[a-z0-9-]+-[a-z0-9]+$/.test(target)) {
    throw new UsageError(`invalid Bun target: ${target}`);
  }
  if (target !== "bun-linux-x64") {
    // Keep release naming honest: only Linux targets are supported for now.
    if (!target.startsWith("bun-linux-")) {
      throw new UsageError(`only Linux Bun targets are supported: ${target}`);
    }
  }
  return { help: false, out, target };
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${label}: ${error.message}`);
  }
  try {
    return { text, json: JSON.parse(text) };
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function collectExtensionFiles(directory, relative = "", files = {}) {
  const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === ".gitkeep" || entry.name === ".DS_Store") continue;
    const absolute = path.join(directory, entry.name);
    const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new Error(`refusing to package symlink in extension/: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      collectExtensionFiles(absolute, relativePath, files);
    } else if (entry.isFile()) {
      if (relativePath === "manifest.json") {
        throw new Error("extension/ must not contain manifest.json at rest");
      }
      files[relativePath] = fs.readFileSync(absolute).toString("base64");
    } else {
      throw new Error(`unsupported file type in extension/: ${relativePath}`);
    }
  }
  return files;
}

function buildEmbedded() {
  const packageFile = readJsonFile(path.join(ROOT, "package.json"), "package.json");
  const chromeFile = readJsonFile(CHROME_MANIFEST, "manifests/chrome.json");
  const firefoxFile = readJsonFile(FIREFOX_MANIFEST, "manifests/firefox.json");
  const version = packageFile.json.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("package.json has no version");
  }
  if (chromeFile.json.version !== version || firefoxFile.json.version !== version) {
    throw new Error(
      `version mismatch: package.json ${version}, chrome ${chromeFile.json.version}, firefox ${firefoxFile.json.version}`,
    );
  }
  if (chromeFile.json.name !== "gemini-advice" || firefoxFile.json.name !== "gemini-advice") {
    throw new Error("manifest templates must have name gemini-advice");
  }
  const firefoxGeckoId = firefoxFile.json.browser_specific_settings?.gecko?.id;
  if (typeof firefoxGeckoId !== "string" || firefoxGeckoId.length === 0) {
    throw new Error("manifests/firefox.json has no gecko id");
  }
  const chromeExtensionId = resolveExtensionIdFromManifest(CHROME_MANIFEST);
  const extensionFiles = collectExtensionFiles(EXTENSION_DIR);
  if (Object.keys(extensionFiles).length === 0) {
    throw new Error("extension/ is empty");
  }
  return {
    version,
    chromeExtensionId,
    firefoxGeckoId,
    manifests: {
      chrome: chromeFile.text,
      firefox: firefoxFile.text,
    },
    extensionFiles,
  };
}

function tempBase() {
  const preferred = "/tmp/opencode";
  try {
    if (fs.lstatSync(preferred).isDirectory()) return preferred;
  } catch {
    // fall through
  }
  return os.tmpdir();
}

function findBun() {
  return process.env.BUN && process.env.BUN.length > 0 ? process.env.BUN : "bun";
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`build-release: ${error.message}`);
    usage();
    return 1;
  }
  if (options.help) {
    usage();
    return 0;
  }

  const embedded = buildEmbedded();
  const platformName = options.target.replace(/^bun-/, "");
  const assetName = `gemini-advice-${platformName}`;
  const outPath = options.out ?? path.join(ROOT, "dist-release", assetName);
  const outDir = path.dirname(outPath);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o755 });

  const tempDir = fs.mkdtempSync(path.join(tempBase(), "gemini-advice-release-"));
  try {
    fs.writeFileSync(
      path.join(tempDir, "embedded.mjs"),
      `export default ${JSON.stringify(embedded)};\n`,
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(tempDir, "entry.mjs"),
      [
        `import { runReleaseCli } from ${JSON.stringify(RELEASE_CLI)};`,
        `import embedded from "./embedded.mjs";`,
        `const code = await runReleaseCli(process.argv.slice(2), { embedded, binaryPath: process.execPath });`,
        `process.exitCode = code;`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const bun = findBun();
    const compileOut = path.join(tempDir, assetName);
    const args = [
      "build",
      "--compile",
      `--target=${options.target}`,
      path.join(tempDir, "entry.mjs"),
      "--outfile",
      compileOut,
    ];
    console.log(`Building ${assetName} with ${bun} (${options.target})...`);
    const result = spawnSync(bun, args, {
      cwd: tempDir,
      env: process.env,
      stdio: "inherit",
    });
    if (result.error) throw new Error(`could not start bun: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`bun build --compile failed with exit code ${result.status ?? "unknown"}`);

    const compiled = fs.readFileSync(compileOut);
    if (compiled.length < 4 || compiled[0] !== 0x7f || compiled[1] !== 0x45 || compiled[2] !== 0x4c || compiled[3] !== 0x46) {
      throw new Error("bun produced an invalid (non-ELF) output; refusing to publish");
    }

    const publishedTemp = path.join(
      outDir,
      `.${assetName}.tmp-${process.pid}-${Date.now()}`,
    );
    try {
      fs.copyFileSync(compileOut, publishedTemp);
      fs.chmodSync(publishedTemp, 0o755);
      fs.renameSync(publishedTemp, outPath);
    } catch (error) {
      try {
        fs.unlinkSync(publishedTemp);
      } catch {
        // Temp publish file may not exist.
      }
      throw error;
    }

    const bytes = fs.readFileSync(outPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const checksumPath = `${outPath}.sha256`;
    fs.writeFileSync(checksumPath, `${sha256}  ${path.basename(outPath)}\n`, { mode: 0o644 });
    console.log(`Built: ${outPath} (${bytes.length} bytes, mode 0755)`);
    console.log(`Checksum: ${checksumPath} (${sha256})`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`build-release: ${error.message}`);
  process.exitCode = 1;
}
