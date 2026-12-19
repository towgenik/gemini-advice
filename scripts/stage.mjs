#!/usr/bin/env node
// Materialize the blank extension scaffold plus one manifest template for a
// deliberate browser smoke test. Generated output is never committed.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const EXTENSION_DIR = path.join(ROOT, "extension");
const MANIFEST_DIR = path.join(ROOT, "manifests");
const DEFAULT_DIST = path.join(ROOT, "dist");
const BROWSERS = ["chrome", "firefox"];

function usage() {
  console.error("Usage: node scripts/stage.mjs [chrome|firefox|all] [--out <dir>]");
}

function parseArgs(argv) {
  let browser = null;
  let out = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }

    if (arg === "--out") {
      if (out !== null) {
        throw new Error("--out may only be given once");
      }
      index += 1;
      if (index >= argv.length || argv[index].length === 0) {
        throw new Error("--out requires a directory");
      }
      out = argv[index];
      continue;
    }

    if (arg.startsWith("--out=")) {
      if (out !== null) {
        throw new Error("--out may only be given once");
      }
      out = arg.slice("--out=".length);
      if (out.length === 0) {
        throw new Error("--out requires a directory");
      }
      continue;
    }

    if (BROWSERS.includes(arg) || arg === "all") {
      if (browser !== null) {
        throw new Error("choose the browser target only once");
      }
      browser = arg;
      continue;
    }

    throw new Error(`unknown argument: ${arg}`);
  }

  return {
    browser: browser ?? "all",
    out: path.resolve(out ?? DEFAULT_DIST),
    help: false,
  };
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function canonicalPath(targetPath) {
  const pendingParts = [];
  let current = path.resolve(targetPath);

  while (true) {
    try {
      const resolved = fs.realpathSync(current);
      return path.join(resolved, ...pendingParts);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`cannot resolve output path: ${targetPath}`);
      }
      pendingParts.unshift(path.basename(current));
      current = parent;
    }
  }
}

function validateOutputRoot(outRoot) {
  const rootStat = lstatOrNull(outRoot);
  if (rootStat && rootStat.isSymbolicLink()) {
    throw new Error(`refusing to use a symlink as the output root: ${outRoot}`);
  }

  const canonicalOut = canonicalPath(outRoot);
  if (canonicalOut === DEFAULT_DIST) {
    const distStat = lstatOrNull(canonicalOut);
    if (distStat && !distStat.isDirectory()) {
      throw new Error(`refusing to stage into non-directory dist path: ${canonicalOut}`);
    }
    return { outRoot: canonicalOut, replaceExisting: true };
  }

  const relativeToRepo = path.relative(ROOT, canonicalOut);
  const insideRepo =
    relativeToRepo === "" ||
    (!relativeToRepo.startsWith("..") && !path.isAbsolute(relativeToRepo));

  if (insideRepo) {
    throw new Error(
      "refusing to stage anywhere inside the repository except dist/; use dist/ or a scratch directory outside the repo",
    );
  }

  const outStat = lstatOrNull(canonicalOut);
  if (outStat && !outStat.isDirectory()) {
    throw new Error(`output root is not a directory: ${canonicalOut}`);
  }

  return { outRoot: canonicalOut, replaceExisting: false };
}

function preflightTarget(browser, outRoot, replaceExisting) {
  const template = path.join(MANIFEST_DIR, `${browser}.json`);
  const templateStat = lstatOrNull(template);

  if (!templateStat || !templateStat.isFile()) {
    throw new Error(`missing manifest template: ${template}`);
  }

  const target = path.join(outRoot, browser);
  if (!replaceExisting && lstatOrNull(target)) {
    throw new Error(`refusing to overwrite existing path ${target}; choose an empty --out directory`);
  }

  return { browser, template, target };
}

function copyExtension(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === ".gitkeep" || entry.name === ".DS_Store") {
      continue;
    }

    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      copyExtension(source, target);
    } else if (entry.isFile()) {
      fs.copyFileSync(source, target);
    } else {
      throw new Error(`unsupported file type in extension/: ${source}`);
    }
  }
}

function stageAll(plans, outRoot, replaceExisting) {
  const extensionStat = lstatOrNull(EXTENSION_DIR);
  if (!extensionStat || !extensionStat.isDirectory() || extensionStat.isSymbolicLink()) {
    throw new Error(`extension directory is missing or not a real directory: ${EXTENSION_DIR}`);
  }

  const outRootExisted = Boolean(lstatOrNull(outRoot));
  fs.mkdirSync(outRoot, { recursive: true });

  const staged = [];
  const published = [];

  try {
    for (const plan of plans) {
      const temporary = fs.mkdtempSync(path.join(outRoot, `.stage-${plan.browser}-`));
      staged.push({ ...plan, temporary });
    }

    for (const item of staged) {
      copyExtension(EXTENSION_DIR, item.temporary);
      fs.copyFileSync(item.template, path.join(item.temporary, "manifest.json"));
    }

    if (replaceExisting) {
      for (const item of staged) {
        fs.rmSync(item.target, { recursive: true, force: true });
      }
    }

    for (const item of staged) {
      fs.renameSync(item.temporary, item.target);
      published.push(item.target);
    }
  } catch (error) {
    for (const target of published) {
      fs.rmSync(target, { recursive: true, force: true });
    }
    for (const item of staged) {
      if (lstatOrNull(item.temporary)) {
        fs.rmSync(item.temporary, { recursive: true, force: true });
      }
    }
    if (!outRootExisted) {
      try {
        fs.rmdirSync(outRoot);
      } catch {
        // Leave a non-empty or already-removed directory alone.
      }
    }
    throw error;
  }

  for (const item of staged) {
    console.log(`Staged blank ${item.browser} scaffold: ${item.target}`);
  }
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`stage: ${error.message}`);
  usage();
  process.exit(1);
}

if (options.help) {
  usage();
  process.exit(0);
}

try {
  const { outRoot, replaceExisting } = validateOutputRoot(options.out);
  const targets = options.browser === "all" ? BROWSERS : [options.browser];
  const plans = targets.map((browser) => preflightTarget(browser, outRoot, replaceExisting));
  stageAll(plans, outRoot, replaceExisting);
} catch (error) {
  console.error(`stage: ${error.message}`);
  process.exit(1);
}

console.log("Blank scaffold only: no extension behavior is implemented.");
