#!/usr/bin/env node
// Strict validator for the blank gemini-advice extension scaffold.
// This blankness gate is temporary: replace or relax it in the change that
// starts implementing real extension behavior.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { inflateSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_DIR = path.join(ROOT, "extension");
const MANIFEST_DIR = path.join(ROOT, "manifests");

const CHROME_KEYS = [
  "manifest_version",
  "name",
  "version",
  "description",
  "minimum_chrome_version",
  "icons",
  "action",
  "background",
  "options_ui",
  "side_panel",
  "permissions",
];

const FIREFOX_KEYS = [
  "manifest_version",
  "name",
  "version",
  "description",
  "icons",
  "action",
  "background",
  "options_ui",
  "sidebar_action",
  "browser_specific_settings",
];

const SHARED_FIELDS = ["name", "version", "description", "icons", "action", "options_ui"];

const EXPECTED_ICONS = {
  16: "icons/icon16.png",
  32: "icons/icon32.png",
  48: "icons/icon48.png",
  128: "icons/icon128.png",
};

const EXPECTED_ACTION_ICONS = {
  16: "icons/icon16.png",
  32: "icons/icon32.png",
};

const EXPECTED_ACTION = {
  default_title: "gemini-advice",
  default_icon: EXPECTED_ACTION_ICONS,
  default_popup: "popup.html",
};

const EXPECTED_OPTIONS_UI = {
  page: "options.html",
  open_in_tab: true,
};

const EXPECTED_CHROME_BACKGROUND = {
  service_worker: "background.js",
  type: "module",
};

const EXPECTED_FIREFOX_BACKGROUND = {
  scripts: ["background.js"],
  type: "module",
};

const EXPECTED_SIDEBAR_KEYS = [
  "default_title",
  "default_panel",
  "default_icon",
  "open_at_install",
];

const EXPECTED_GECKO_KEYS = ["id", "strict_min_version", "data_collection_permissions"];

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>gemini-advice</title>
  </head>
  <body>
    <p>gemini-advice scaffold - no functionality yet.</p>
  </body>
</html>
`;

const EXPECTED_RUNTIME_FILES = [
  "background.js",
  "content/.gitkeep",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "options.html",
  "popup.html",
  "sidepanel.html",
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PNG_CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);

const PNG_BIT_DEPTHS = new Map([
  [0, new Set([1, 2, 4, 8, 16])],
  [2, new Set([8, 16])],
  [3, new Set([1, 2, 4, 8])],
  [4, new Set([8, 16])],
  [6, new Set([8, 16])],
]);

const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

const IGNORED_MANIFEST_DIRS = new Set([
  ".git",
  ".claude",
  ".idea",
  ".vscode",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "coverage",
  "test-results",
  "playwright-report",
  ".web-ext-artifacts",
  ".venv",
  "__pycache__",
  "tmp",
]);

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

const errors = [];

function fail(message) {
  errors.push(message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(relativePath) {
  const absolutePath = path.join(ROOT, relativePath);
  let text;

  try {
    text = fs.readFileSync(absolutePath, "utf8");
  } catch (error) {
    fail(`${relativePath} cannot be read: ${error.message}`);
    return null;
  }

  try {
    const value = JSON.parse(text);
    if (!isObject(value)) {
      fail(`${relativePath} must contain a JSON object`);
      return null;
    }
    return value;
  } catch (error) {
    fail(`${relativePath} is not valid JSON: ${error.message}`);
    return null;
  }
}

function listFiles(directory, relativeDirectory = "") {
  const files = [];

  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") {
      continue;
    }

    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
    const absolutePath = path.join(directory, entry.name);

    if (entry.isSymbolicLink()) {
      fail(`extension/${relativePath} must not be a symlink`);
      files.push(relativePath);
    } else if (entry.isDirectory()) {
      files.push(...listFiles(absolutePath, relativePath));
    } else {
      files.push(relativePath);
    }
  }

  return files;
}

function isValidVersion(value) {
  if (typeof value !== "string") {
    return false;
  }

  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    return false;
  }

  const parts = value.split(".").map(Number);
  return parts.every((part) => part <= 65535) && parts.some((part) => part > 0);
}

function isValidGeckoId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 80) {
    return false;
  }

  if (/^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/.test(value)) {
    return true;
  }

  return /^[a-zA-Z0-9._-]*@[a-zA-Z0-9._-]+$/.test(value);
}

function checkKeySet(label, object, expectedKeys) {
  if (!isObject(object)) {
    fail(`${label} must be a JSON object`);
    return false;
  }

  const actual = Object.keys(object);
  const missing = expectedKeys.filter((key) => !actual.includes(key));
  const extra = actual.filter((key) => !expectedKeys.includes(key));

  if (missing.length > 0 || extra.length > 0) {
    fail(
      `${label} must have the blank scaffold's exact top-level keys; ` +
        `missing: ${missing.join(", ") || "none"}; unexpected: ${extra.join(", ") || "none"}`,
    );
    return false;
  }

  return true;
}

function checkSharedFields(label, manifest, packageVersion) {
  if (typeof manifest.name !== "string" || manifest.name.length === 0 || manifest.name.length > 75) {
    fail(`${label}: name must be a non-empty string of at most 75 characters`);
  }

  if (
    typeof manifest.description !== "string" ||
    manifest.description.length === 0 ||
    manifest.description.length > 132
  ) {
    fail(`${label}: description must be a non-empty string of at most 132 characters`);
  }

  if (!isValidVersion(manifest.version)) {
    fail(`${label}: version must be a three-part numeric version (for example 0.1.0)`);
  } else if (packageVersion !== manifest.version) {
    fail(`${label}: version must match package.json (${String(packageVersion)})`);
  }

  if (!isDeepStrictEqual(manifest.icons, EXPECTED_ICONS)) {
    fail(`${label}: icons must map 16, 32, 48, and 128 to the blank PNG placeholders`);
  }

  if (!isDeepStrictEqual(manifest.action, EXPECTED_ACTION)) {
    fail(
      `${label}: action must be the exact blank toolbar action ` +
        `(title "gemini-advice", popup.html, 16 and 32 px placeholder icons)`,
    );
  }

  if (!isDeepStrictEqual(manifest.options_ui, EXPECTED_OPTIONS_UI)) {
    fail(`${label}: options_ui must open options.html in a full tab`);
  }
}

function validateChrome(manifest, packageVersion) {
  const label = "manifests/chrome.json";
  checkKeySet(label, manifest, CHROME_KEYS);
  checkSharedFields(label, manifest, packageVersion);

  if (manifest.manifest_version !== 3) {
    fail(`${label}: manifest_version must be 3`);
  }

  if (
    typeof manifest.minimum_chrome_version !== "string" ||
    !/^\d+$/.test(manifest.minimum_chrome_version) ||
    Number(manifest.minimum_chrome_version) < 148
  ) {
    fail(`${label}: minimum_chrome_version must be 148 or newer for the standard browser.* namespace`);
  }

  if (!isDeepStrictEqual(manifest.background, EXPECTED_CHROME_BACKGROUND)) {
    fail(`${label}: background must be the background.js ES module service worker`);
  }

  if (!isDeepStrictEqual(manifest.side_panel, { default_path: "sidepanel.html" })) {
    fail(`${label}: side_panel must open the blank sidepanel.html`);
  }

  if (!isDeepStrictEqual(manifest.permissions, ["sidePanel"])) {
    fail(`${label}: permissions must be exactly ["sidePanel"] for the blank side panel`);
  }
}

function validateFirefox(manifest, packageVersion) {
  const label = "manifests/firefox.json";
  checkKeySet(label, manifest, FIREFOX_KEYS);
  checkSharedFields(label, manifest, packageVersion);

  if (manifest.manifest_version !== 3) {
    fail(`${label}: manifest_version must be 3`);
  }

  if (!isDeepStrictEqual(manifest.background, EXPECTED_FIREFOX_BACKGROUND)) {
    fail(`${label}: background must be the background.js ES module event page`);
  }

  const sidebar = manifest.sidebar_action;
  if (!isObject(sidebar)) {
    fail(`${label}: sidebar_action must be an object`);
  } else {
    const extraKeys = Object.keys(sidebar).filter((key) => !EXPECTED_SIDEBAR_KEYS.includes(key));
    if (
      extraKeys.length > 0 ||
      typeof sidebar.default_title !== "string" ||
      sidebar.default_title.length === 0 ||
      sidebar.default_panel !== "sidepanel.html" ||
      sidebar.open_at_install !== false ||
      !isDeepStrictEqual(sidebar.default_icon, EXPECTED_ACTION_ICONS)
    ) {
      fail(
        `${label}: sidebar_action must define the blank sidepanel.html, placeholder icons, ` +
          `a title, and open_at_install: false`,
      );
    }
  }

  const settings = manifest.browser_specific_settings;
  const gecko = isObject(settings) ? settings.gecko : null;
  if (!isObject(settings) || !isObject(gecko) || Object.keys(settings).some((key) => key !== "gecko")) {
    fail(`${label}: browser_specific_settings must contain only gecko settings`);
    return;
  }

  const geckoKeys = Object.keys(gecko);
  const extraGeckoKeys = geckoKeys.filter((key) => !EXPECTED_GECKO_KEYS.includes(key));
  const geckoId = gecko.id;
  const minVersion = gecko.strict_min_version;
  const minMajor = typeof minVersion === "string" ? Number.parseInt(minVersion, 10) : Number.NaN;

  if (
    extraGeckoKeys.length > 0 ||
    !isValidGeckoId(geckoId) ||
    typeof minVersion !== "string" ||
    !/^\d+(\.\d+)*$/.test(minVersion) ||
    Number.isNaN(minMajor) ||
    minMajor < 142 ||
    !isDeepStrictEqual(gecko.data_collection_permissions, { required: ["none"] })
  ) {
    fail(
      `${label}: gecko settings must pin a valid id (up to 80 characters), ` +
        `a minimum version of 142 or newer, and data_collection_permissions.required ["none"]`,
    );
  }
}

function collectManifestReferences(manifest) {
  const references = new Set();

  const add = (value) => {
    if (typeof value === "string") {
      references.add(value);
    }
  };
  const addValues = (value) => {
    if (isObject(value)) {
      Object.values(value).forEach(add);
    }
  };

  addValues(manifest.icons);

  if (isObject(manifest.action)) {
    add(manifest.action.default_popup);
    addValues(manifest.action.default_icon);
  }

  if (isObject(manifest.background)) {
    add(manifest.background.service_worker);
    if (Array.isArray(manifest.background.scripts)) {
      manifest.background.scripts.forEach(add);
    }
  }

  if (isObject(manifest.options_ui)) {
    add(manifest.options_ui.page);
  }

  if (isObject(manifest.side_panel)) {
    add(manifest.side_panel.default_path);
  }

  if (isObject(manifest.sidebar_action)) {
    add(manifest.sidebar_action.default_panel);
    addValues(manifest.sidebar_action.default_icon);
  }

  return references;
}

function checkReference(label, reference) {
  if (typeof reference !== "string" || reference.length === 0) {
    fail(`${label}: manifest contains an empty file reference`);
    return;
  }

  if (
    path.isAbsolute(reference) ||
    reference.includes("\\") ||
    reference.split("/").includes("..") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(reference)
  ) {
    fail(`${label}: unsafe manifest path "${reference}" (must be relative to extension/)`);
    return;
  }

  const resolved = path.resolve(EXTENSION_DIR, reference);
  if (!resolved.startsWith(EXTENSION_DIR + path.sep)) {
    fail(`${label}: manifest path "${reference}" escapes extension/`);
    return;
  }

  let stats;
  try {
    stats = fs.lstatSync(resolved);
  } catch {
    fail(`${label}: manifest references missing file "${reference}"`);
    return;
  }

  if (stats.isSymbolicLink()) {
    fail(`${label}: manifest path "${reference}" must not be a symlink`);
  } else if (!stats.isFile()) {
    fail(`${label}: manifest path "${reference}" must be a regular file`);
  }
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function expectedImageDataLength(width, height, bitsPerPixel, interlace) {
  if (interlace === 0) {
    return height * (1 + Math.ceil((width * bitsPerPixel) / 8));
  }

  let total = 0;
  for (const [startX, startY, stepX, stepY] of ADAM7_PASSES) {
    if (width <= startX || height <= startY) {
      continue;
    }
    const passWidth = Math.ceil((width - startX) / stepX);
    const passHeight = Math.ceil((height - startY) / stepY);
    total += passHeight * (1 + Math.ceil((passWidth * bitsPerPixel) / 8));
  }
  return total;
}

function hasValidFilterBytes(data, width, height, bitsPerPixel, interlace) {
  const passes = interlace === 0 ? [[0, 0, 1, 1]] : ADAM7_PASSES;
  let offset = 0;

  for (const [startX, startY, stepX, stepY] of passes) {
    if (width <= startX || height <= startY) {
      continue;
    }

    const passWidth = Math.ceil((width - startX) / stepX);
    const passHeight = Math.ceil((height - startY) / stepY);
    const stride = 1 + Math.ceil((passWidth * bitsPerPixel) / 8);

    for (let row = 0; row < passHeight; row += 1) {
      if (data[offset] > 4) {
        return false;
      }
      offset += stride;
    }
  }

  return offset === data.length;
}

function checkPng(relativePath, expectedSize) {
  const label = `extension/${relativePath}`;
  const absolutePath = path.join(EXTENSION_DIR, relativePath);
  let fileStats;
  let buffer;

  try {
    fileStats = fs.lstatSync(absolutePath);
  } catch (error) {
    fail(`${label} cannot be read: ${error.message}`);
    return;
  }

  if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
    fail(`${label} must be a regular file, not a symlink`);
    return;
  }

  try {
    buffer = fs.readFileSync(absolutePath);
  } catch (error) {
    fail(`${label} cannot be read: ${error.message}`);
    return;
  }

  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    fail(`${label} must be a PNG image`);
    return;
  }

  let offset = 8;
  let sawHeader = false;
  let paletteEntries = 0;
  let sawEnd = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) {
      fail(`${label} has a truncated PNG chunk header`);
      return;
    }

    const length = buffer.readUInt32BE(offset);
    if (length > 0x7fffffff) {
      fail(`${label} has an invalid PNG chunk length`);
      return;
    }

    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buffer.length) {
      fail(`${label} has a truncated PNG chunk`);
      return;
    }

    const type = buffer.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      fail(`${label} has an invalid PNG chunk type`);
      return;
    }

    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(buffer.subarray(offset + 4, dataEnd));
    if (expectedCrc !== actualCrc) {
      fail(`${label} has a PNG chunk with a bad CRC (${type})`);
      return;
    }

    const data = buffer.subarray(dataStart, dataEnd);

    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) {
        fail(`${label} must start with a 13-byte IHDR chunk`);
        return;
      }

      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];

      const allowedDepths = PNG_BIT_DEPTHS.get(colorType);
      if (
        width === 0 ||
        height === 0 ||
        !allowedDepths?.has(bitDepth) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        fail(`${label} has an invalid PNG IHDR`);
        return;
      }

      sawHeader = true;
    } else if (type === "IHDR") {
      fail(`${label} has more than one IHDR chunk`);
      return;
    } else if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0 || length > 768) {
        fail(`${label} has an invalid PLTE chunk`);
        return;
      }
      paletteEntries = length / 3;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      if (length !== 0) {
        fail(`${label} has a non-empty IEND chunk`);
        return;
      }
      sawEnd = true;
    }

    offset = crcEnd;
    if (sawEnd) {
      if (offset !== buffer.length) {
        fail(`${label} has trailing data after IEND`);
      }
      break;
    }
  }

  if (!sawHeader || !sawEnd) {
    fail(`${label} is missing its IHDR or IEND chunk`);
    return;
  }

  if (width !== expectedSize || height !== expectedSize) {
    fail(`${label} must be ${expectedSize}x${expectedSize} (found ${width}x${height})`);
    return;
  }

  if (idatChunks.length === 0) {
    fail(`${label} has no IDAT image data`);
    return;
  }

  if (colorType === 3 && paletteEntries === 0) {
    fail(`${label} uses an indexed palette without a valid PLTE chunk`);
    return;
  }

  let inflated;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch (error) {
    fail(`${label} has invalid compressed image data: ${error.message}`);
    return;
  }

  const channels = PNG_CHANNELS.get(colorType);
  const bitsPerPixel = channels * bitDepth;
  const expectedLength = expectedImageDataLength(width, height, bitsPerPixel, interlace);
  if (inflated.length !== expectedLength) {
    fail(
      `${label} image data has the wrong size ` +
        `(expected ${expectedLength} bytes, found ${inflated.length})`,
    );
    return;
  }

  if (!hasValidFilterBytes(inflated, width, height, bitsPerPixel, interlace)) {
    fail(`${label} has an invalid PNG scanline filter byte`);
  }
}

function isCommentOrWhitespaceOnly(source) {
  const lineTerminators = new Set(["\n", "\r", "\u2028", "\u2029"]);
  let index = 0;

  while (index < source.length) {
    const character = source[index];

    if (/\s/.test(character)) {
      index += 1;
      continue;
    }

    if (character === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && !lineTerminators.has(source[index])) {
        index += 1;
      }
      continue;
    }

    if (character === "/" && source[index + 1] === "*") {
      const closing = source.indexOf("*/", index + 2);
      if (closing === -1) {
        return false;
      }
      index = closing + 2;
      continue;
    }

    return false;
  }

  return true;
}

function findManifestFiles(directory, relativeDirectory = "") {
  const found = [];

  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && IGNORED_MANIFEST_DIRS.has(entry.name)) {
      continue;
    }

    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
    const absolutePath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      found.push(...findManifestFiles(absolutePath, relativePath));
    } else if (entry.name === "manifest.json") {
      found.push(relativePath);
    }
  }

  return found;
}

function checkRuntimeFiles() {
  let actualFiles;

  try {
    const extensionStats = fs.lstatSync(EXTENSION_DIR);
    if (extensionStats.isSymbolicLink() || !extensionStats.isDirectory()) {
      fail("extension/ must be a real directory, not a symlink");
      return;
    }
    actualFiles = listFiles(EXTENSION_DIR).sort();
  } catch (error) {
    fail(`extension/ cannot be read: ${error.message}`);
    return;
  }

  const expectedFiles = [...EXPECTED_RUNTIME_FILES].sort();
  if (!isDeepStrictEqual(actualFiles, expectedFiles)) {
    const missing = expectedFiles.filter((file) => !actualFiles.includes(file));
    const extra = actualFiles.filter((file) => !expectedFiles.includes(file));
    fail(
      `extension/ must contain exactly the blank runtime files; ` +
        `missing: ${missing.join(", ") || "none"}; unexpected: ${extra.join(", ") || "none"}`,
    );
  }

  for (const page of ["popup.html", "options.html", "sidepanel.html"]) {
    try {
      const content = fs.readFileSync(path.join(EXTENSION_DIR, page), "utf8");
      if (content !== PLACEHOLDER_HTML) {
        fail(`extension/${page} must remain the canonical static placeholder shell`);
      }
    } catch (error) {
      fail(`extension/${page} cannot be read: ${error.message}`);
    }
  }

  try {
    const background = fs.readFileSync(path.join(EXTENSION_DIR, "background.js"), "utf8");
    if (!isCommentOrWhitespaceOnly(background)) {
      fail("extension/background.js must contain only comments and whitespace");
    }
  } catch (error) {
    fail(`extension/background.js cannot be read: ${error.message}`);
  }
}

const packageJson = readJson("package.json");
const packageVersion = isObject(packageJson) ? packageJson.version : undefined;

if (isObject(packageJson) && packageJson.type !== "module") {
  fail('package.json: "type" must be "module" for the ES module tooling');
}

for (const manifestFile of findManifestFiles(ROOT)) {
  fail(
    `${manifestFile} must not exist; manifest templates are staged on demand into ignored dist/`,
  );
}

const chromeManifest = readJson("manifests/chrome.json");
const firefoxManifest = readJson("manifests/firefox.json");

if (chromeManifest) {
  validateChrome(chromeManifest, packageVersion);
}

if (firefoxManifest) {
  validateFirefox(firefoxManifest, packageVersion);
}

if (chromeManifest && firefoxManifest) {
  for (const field of SHARED_FIELDS) {
    if (!isDeepStrictEqual(chromeManifest[field], firefoxManifest[field])) {
      fail(`manifest templates disagree on shared field "${field}"`);
    }
  }

  const references = new Set([
    ...collectManifestReferences(chromeManifest),
    ...collectManifestReferences(firefoxManifest),
  ]);
  for (const reference of [...references].sort()) {
    checkReference("manifests", reference);
  }
}

checkRuntimeFiles();

for (const [size, relativePath] of Object.entries(EXPECTED_ICONS)) {
  checkPng(relativePath, Number(size));
}

if (errors.length > 0) {
  console.error(`blank extension scaffold has ${errors.length} problem(s):`);
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

console.log(
  "blank extension scaffold is valid (Chrome 148+, Firefox 142+, 0 content scripts, no manifest.json at rest)",
);
