#!/usr/bin/env node
// Structural validator for the gemini-advice MV3 extension.
// It checks the un-staged manifest templates against extension/ without
// launching a browser or executing any extension code.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";
import { inflateSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_DIR = path.join(ROOT, "extension");

const GEMINI_MATCH = "https://gemini.google.com/*";
const GEMINI_MATCH_PREFIX = "https://gemini.google.com/";

// Brave Origin/Chromium keeps the Gemini work in its own tab group, so the
// extension needs the tabs and tabGroups APIs in addition to the bridge set.
// Chrome also gets the offscreen permission for the BLOBS document that
// materializes generated media without a downloadable URL.
const CHROME_PERMISSIONS = [
  "storage",
  "alarms",
  "nativeMessaging",
  "sidePanel",
  "downloads",
  "offscreen",
  "tabs",
  "tabGroups",
];

// Firefox has no tabGroups API and uses sidebar_action instead of sidePanel.
// It also has no offscreen API, so media capture stays Chromium-only there.
const FIREFOX_PERMISSIONS = ["storage", "alarms", "nativeMessaging", "downloads", "tabs"];

const FORBIDDEN_PERMISSIONS = new Set([
  "bookmarks",
  "browsingData",
  "cookies",
  "debugger",
  "declarativeNetRequest",
  "history",
  "identity",
  "management",
  "privacy",
  "proxy",
  "scripting",
  "webNavigation",
  "webRequest",
  "webRequestBlocking",
]);

const SHARED_FIELDS = [
  "name",
  "version",
  "description",
  "icons",
  "action",
  "options_ui",
  "content_scripts",
];

const CHROME_KEYS = new Set([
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
  "host_permissions",
  "content_scripts",
  "key",
  "content_security_policy",
  "author",
  "homepage_url",
]);

const FIREFOX_KEYS = new Set([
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
  "permissions",
  "host_permissions",
  "content_scripts",
  "content_security_policy",
  "author",
  "homepage_url",
]);

const EXPECTED_CHROME_BACKGROUND = {
  service_worker: "background.js",
  type: "module",
};

const EXPECTED_FIREFOX_BACKGROUND = {
  scripts: ["background.js"],
  type: "module",
};

// Classic content scripts execute in manifest order, so the bundles are pinned
// exactly: a missing, reordered, duplicated or extra file is a silent runtime
// break that no unit test can see.
const EXPECTED_CONTENT_SCRIPTS = [
  {
    world: "MAIN",
    js: ["content/gemini-parser.js", "content/gemini-main.js"],
  },
  {
    world: "ISOLATED",
    js: [
      "content/protocol-content.js",
      "content/selectors.js",
      "content/editor.js",
      "content/completion.js",
      "content/extract.js",
      "content/attachments.js",
      "content/gemini-isolated.js",
    ],
  },
];

// The public key in manifests/chrome.json pins this identity; the native host
// allowlist and every installed bridge depend on it staying stable.
const PINNED_EXTENSION_ID = "pmmdhfddglheeneepgmodfmioghcihin";

const EXPECTED_SIDEBAR_KEYS = [
  "default_title",
  "default_panel",
  "default_icon",
  "open_at_install",
];

const EXPECTED_GECKO_KEYS = ["id", "strict_min_version", "data_collection_permissions"];

const EXPECTED_ACTION_KEYS = ["default_title", "default_icon", "default_popup"];
const EXPECTED_OPTIONS_KEYS = ["page", "open_in_tab"];

const RSA_ENCRYPTION_OID = Buffer.from([
  0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
]);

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
const pngChecks = new Map();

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

function checkTopLevelKeys(label, manifest, allowed) {
  const unexpected = Object.keys(manifest).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) {
    fail(`${label}: unexpected top-level key(s): ${unexpected.join(", ")}`);
  }
}

function queuePng(relativePath, expectedSize) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    fail("manifest contains an empty icon reference");
    return;
  }

  if (!relativePath.endsWith(".png")) {
    fail(`icon "${relativePath}" must be a PNG file`);
    return;
  }

  const key = `${relativePath}:${expectedSize}`;
  if (!pngChecks.has(key)) {
    pngChecks.set(key, { relativePath, expectedSize });
  }
}

function validateIcons(label, icons) {
  if (!isObject(icons)) {
    fail(`${label}: icons must map PNG sizes to files`);
    return;
  }

  for (const [size, file] of Object.entries(icons)) {
    if (!/^\d+$/.test(size) || Number(size) < 1 || Number(size) > 1024) {
      fail(`${label}: icons has an invalid size key "${size}"`);
      continue;
    }
    queuePng(file, Number(size));
  }

  for (const size of [16, 32, 48, 128]) {
    if (!(size in icons)) {
      fail(`${label}: icons must define the ${size}px icon`);
    }
  }
}

function validateAction(label, action) {
  if (!isObject(action)) {
    fail(`${label}: action must be an object`);
    return;
  }

  const unexpected = Object.keys(action).filter((key) => !EXPECTED_ACTION_KEYS.includes(key));
  if (unexpected.length > 0) {
    fail(`${label}: action has unexpected key(s): ${unexpected.join(", ")}`);
  }

  if (typeof action.default_title !== "string" || action.default_title.length === 0) {
    fail(`${label}: action.default_title must be a non-empty string`);
  }

  if (typeof action.default_popup !== "string" || !action.default_popup.endsWith(".html")) {
    fail(`${label}: action.default_popup must be an HTML page`);
  }

  if (!isObject(action.default_icon)) {
    fail(`${label}: action.default_icon must map PNG sizes to files`);
  } else {
    for (const [size, file] of Object.entries(action.default_icon)) {
      if (!/^\d+$/.test(size)) {
        fail(`${label}: action.default_icon has an invalid size key "${size}"`);
        continue;
      }
      queuePng(file, Number(size));
    }
  }
}

function validateOptionsUi(label, optionsUi) {
  if (!isObject(optionsUi)) {
    fail(`${label}: options_ui must be an object`);
    return;
  }

  const unexpected = Object.keys(optionsUi).filter((key) => !EXPECTED_OPTIONS_KEYS.includes(key));
  if (unexpected.length > 0) {
    fail(`${label}: options_ui has unexpected key(s): ${unexpected.join(", ")}`);
  }

  if (typeof optionsUi.page !== "string" || !optionsUi.page.endsWith(".html")) {
    fail(`${label}: options_ui.page must be an HTML page`);
  }

  if (optionsUi.open_in_tab !== true) {
    fail(`${label}: options_ui.open_in_tab must be true`);
  }
}

function checkSharedMetadata(label, manifest, packageVersion) {
  if (typeof manifest.name !== "string" || manifest.name.trim().length === 0 || manifest.name.length > 75) {
    fail(`${label}: name must be a non-empty string of at most 75 characters`);
  }

  if (
    typeof manifest.description !== "string" ||
    manifest.description.trim().length === 0 ||
    manifest.description.length > 132
  ) {
    fail(`${label}: description must be a non-empty string of at most 132 characters`);
  }

  if (!isValidVersion(manifest.version)) {
    fail(`${label}: version must be a three-part numeric version (for example 0.2.0)`);
  } else if (packageVersion !== undefined && manifest.version !== packageVersion) {
    fail(`${label}: version must match package.json (${String(packageVersion)})`);
  }

  validateIcons(label, manifest.icons);
  validateAction(label, manifest.action);
  validateOptionsUi(label, manifest.options_ui);
}

function validateMatchPattern(label, context, field, pattern) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    fail(`${context}.${field} entries must be non-empty strings`);
    return;
  }

  if (pattern === "<all_urls>" || !pattern.startsWith(GEMINI_MATCH_PREFIX)) {
    fail(
      `${label}: ${context}.${field} must target https://gemini.google.com/* only ` +
        `(found "${pattern}")`,
    );
    return;
  }

  const rest = pattern.slice(GEMINI_MATCH_PREFIX.length);
  if (/[\s"'<>]/.test(rest)) {
    fail(`${label}: ${context}.${field} has an invalid match pattern "${pattern}"`);
  }
}

function validateContentScripts(label, manifest) {
  const scripts = manifest.content_scripts;

  if (!Array.isArray(scripts) || scripts.length === 0) {
    fail(`${label}: content_scripts must register the Gemini MAIN and ISOLATED scripts`);
    return;
  }

  const worlds = new Set();

  scripts.forEach((entry, index) => {
    const context = `content_scripts[${index}]`;

    if (!isObject(entry)) {
      fail(`${label}: ${context} must be an object`);
      return;
    }

    if (!Array.isArray(entry.js) || entry.js.length === 0) {
      fail(`${label}: ${context}.js must be a non-empty array of script files`);
    } else {
      entry.js.forEach((file, fileIndex) => {
        if (typeof file !== "string" || !file.endsWith(".js")) {
          fail(`${label}: ${context}.js[${fileIndex}] must be a .js path`);
        }
      });
    }

    if (entry.css !== undefined) {
      if (!Array.isArray(entry.css)) {
        fail(`${label}: ${context}.css must be an array of style files`);
      } else {
        entry.css.forEach((file, fileIndex) => {
          if (typeof file !== "string" || !file.endsWith(".css")) {
            fail(`${label}: ${context}.css[${fileIndex}] must be a .css path`);
          }
        });
      }
    }

    if (entry.run_at !== "document_start") {
      fail(`${label}: ${context}.run_at must be "document_start"`);
    }

    if (entry.world === "MAIN" || entry.world === "ISOLATED") {
      worlds.add(entry.world);
    } else {
      fail(`${label}: ${context}.world must be "MAIN" or "ISOLATED"`);
    }

    if (!Array.isArray(entry.matches) || entry.matches.length === 0) {
      fail(`${label}: ${context}.matches must be a non-empty array`);
    } else {
      entry.matches.forEach((pattern) => validateMatchPattern(label, context, "matches", pattern));
    }

    if (entry.exclude_matches !== undefined) {
      if (!Array.isArray(entry.exclude_matches)) {
        fail(`${label}: ${context}.exclude_matches must be an array`);
      } else {
        entry.exclude_matches.forEach((pattern) =>
          validateMatchPattern(label, context, "exclude_matches", pattern),
        );
      }
    }

    for (const flag of ["all_frames", "match_about_blank"]) {
      if (entry[flag] !== undefined && typeof entry[flag] !== "boolean") {
        fail(`${label}: ${context}.${flag} must be a boolean`);
      }
    }
  });

  if (!worlds.has("MAIN")) {
    fail(`${label}: content_scripts must register a MAIN world entry for the passive page observer`);
  }

  if (!worlds.has("ISOLATED")) {
    fail(`${label}: content_scripts must register an ISOLATED world entry for the DOM driver`);
  }

  if (scripts.length !== EXPECTED_CONTENT_SCRIPTS.length) {
    fail(
      `${label}: content_scripts must register exactly ${EXPECTED_CONTENT_SCRIPTS.length} entries ` +
        `(the MAIN and ISOLATED bundles, no duplicates or extras); found ${scripts.length}`,
    );
  }

  EXPECTED_CONTENT_SCRIPTS.forEach((expected, index) => {
    const entry = scripts[index];
    if (!isObject(entry)) {
      return;
    }

    if (entry.world !== expected.world) {
      fail(`${label}: content_scripts[${index}].world must be "${expected.world}"`);
    }

    if (!Array.isArray(entry.js) || !isDeepStrictEqual(entry.js, expected.js)) {
      fail(
        `${label}: content_scripts[${index}] (${expected.world}) .js must be exactly ` +
          `${JSON.stringify(expected.js)} in order`,
      );
    }
  });

  // Chromium injects a duplicate content-script URL only once per frame, so a
  // file registered in two worlds runs in the first one only and the other
  // world silently loses its global.
  const scriptWorlds = new Map();
  for (const entry of scripts) {
    if (!isObject(entry) || !Array.isArray(entry.js)) {
      continue;
    }
    for (const file of entry.js) {
      if (typeof file !== "string") {
        continue;
      }
      const worlds = scriptWorlds.get(file) ?? new Set();
      worlds.add(entry.world);
      scriptWorlds.set(file, worlds);
    }
  }

  for (const [file, worlds] of scriptWorlds) {
    if (worlds.size > 1) {
      fail(
        `${label}: content script "${file}" must not be registered in more than one world ` +
          `(${[...worlds].join(", ")}); Chromium injects a duplicate URL only once per frame`,
      );
    }
  }
}

function validateHostPermissions(label, manifest, browser) {
  const hosts = manifest.host_permissions;

  if (hosts === undefined) {
    if (browser === "chrome") {
      fail(`${label}: host_permissions must be exactly ["https://gemini.google.com/*"]`);
    }
    return;
  }

  if (!Array.isArray(hosts)) {
    fail(`${label}: host_permissions must be an array`);
    return;
  }

  for (const host of hosts) {
    if (typeof host !== "string") {
      fail(`${label}: host_permissions entries must be strings`);
    } else if (
      host === "<all_urls>" ||
      /^\*:\/\//.test(host) ||
      !host.startsWith(GEMINI_MATCH_PREFIX)
    ) {
      fail(
        `${label}: host permission "${host}" is not allowed; only https://gemini.google.com/*`,
      );
    }
  }

  if (!isDeepStrictEqual(hosts, [GEMINI_MATCH])) {
    fail(`${label}: host_permissions must be exactly ["https://gemini.google.com/*"]`);
  }
}

function validateCsp(label, csp) {
  if (csp === undefined) {
    return;
  }

  if (!isObject(csp)) {
    fail(`${label}: content_security_policy must be an object`);
    return;
  }

  const unexpected = Object.keys(csp).filter((key) => key !== "extension_pages");
  if (unexpected.length > 0) {
    fail(`${label}: content_security_policy may only define extension_pages in MV3`);
  }

  if (typeof csp.extension_pages !== "string" || csp.extension_pages.trim().length === 0) {
    fail(`${label}: content_security_policy.extension_pages must be a non-empty string`);
    return;
  }

  for (const token of csp.extension_pages.split(/[\s;]+/)) {
    if (
      token === "'unsafe-eval'" ||
      token === "'unsafe-inline'" ||
      token === "*" ||
      token === "http:" ||
      token === "https:" ||
      token === "data:" ||
      /^https?:\/\//.test(token)
    ) {
      fail(
        `${label}: content_security_policy.extension_pages must not allow ${token}`,
      );
    }
  }
}

function validatePermissionsAndSecurity(label, manifest, browser) {
  const expected = browser === "chrome" ? CHROME_PERMISSIONS : FIREFOX_PERMISSIONS;
  const permissions = manifest.permissions;

  if (!Array.isArray(permissions)) {
    fail(`${label}: permissions must be an array`);
  } else {
    for (const permission of permissions) {
      if (typeof permission !== "string") {
        fail(`${label}: permissions entries must be strings`);
        continue;
      }

      if (FORBIDDEN_PERMISSIONS.has(permission)) {
        fail(`${label}: permission "${permission}" is not allowed in v1`);
      }

      if (
        permission === "<all_urls>" ||
        permission.includes("://") ||
        permission.startsWith("*://")
      ) {
        fail(
          `${label}: host access must use host_permissions with ` +
            `https://gemini.google.com/* only (found "${permission}")`,
        );
      }
    }

    if (browser === "firefox" && permissions.includes("tabGroups")) {
      fail(
        `${label}: Firefox does not support the tabGroups permission; ` +
          `keep ${JSON.stringify(FIREFOX_PERMISSIONS)}`,
      );
    }

    if (browser === "firefox" && permissions.includes("sidePanel")) {
      fail(`${label}: Firefox uses sidebar_action instead of the sidePanel permission`);
    }

    if (browser === "firefox" && permissions.includes("offscreen")) {
      fail(
        `${label}: Firefox does not support the offscreen permission; ` +
          `media capture is Chromium-only. Keep ${JSON.stringify(FIREFOX_PERMISSIONS)}`,
      );
    }

    if (!isDeepStrictEqual(permissions, expected)) {
      fail(`${label}: permissions must be exactly ${JSON.stringify(expected)}`);
    }
  }

  validateHostPermissions(label, manifest, browser);

  if (manifest.optional_permissions !== undefined) {
    fail(`${label}: optional_permissions is not allowed in v1`);
  }

  if (manifest.optional_host_permissions !== undefined) {
    fail(`${label}: optional_host_permissions is not allowed in v1`);
  }

  if (manifest.web_accessible_resources !== undefined) {
    fail(`${label}: web_accessible_resources is not allowed in v1; content scripts do not need it`);
  }

  if (manifest.externally_connectable !== undefined) {
    fail(`${label}: externally_connectable is not allowed in v1`);
  }

  validateCsp(label, manifest.content_security_policy);
}

function readDer(buffer, offset, limit = buffer.length) {
  if (offset + 2 > limit) {
    throw new Error("truncated DER element");
  }

  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let header = 2;

  if ((length & 0x80) !== 0) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || offset + 2 + count > limit) {
      throw new Error("unsupported DER length encoding");
    }
    length = 0;
    for (let index = 0; index < count; index += 1) {
      length = length * 256 + buffer[offset + 2 + index];
    }
    header = 2 + count;
  }

  const valueStart = offset + header;
  const end = valueStart + length;
  if (end > limit) {
    throw new Error("DER element overruns its container");
  }

  return { tag, valueStart, end, length };
}

// Parses a DER SubjectPublicKeyInfo and returns the RSA modulus size in bits.
function parseRsaSpki(der) {
  if (der.length < 64 || der.length > 65536) {
    throw new Error("unexpected DER length");
  }

  const outer = readDer(der, 0);
  if (outer.tag !== 0x30 || outer.end !== der.length) {
    throw new Error("not a single DER SEQUENCE");
  }

  const algorithm = readDer(der, outer.valueStart, outer.end);
  if (algorithm.tag !== 0x30) {
    throw new Error("missing SubjectPublicKeyInfo algorithm");
  }

  const oid = readDer(der, algorithm.valueStart, algorithm.end);
  if (oid.tag !== 0x06 || !der.subarray(oid.valueStart, oid.end).equals(RSA_ENCRYPTION_OID)) {
    throw new Error("not an rsaEncryption SubjectPublicKeyInfo");
  }

  let cursor = oid.end;
  if (cursor < algorithm.end) {
    const parameters = readDer(der, cursor, algorithm.end);
    if (parameters.tag !== 0x05 || parameters.length !== 0) {
      throw new Error("unexpected RSA algorithm parameters");
    }
    cursor = parameters.end;
  }

  if (cursor !== algorithm.end) {
    throw new Error("unexpected bytes in the algorithm identifier");
  }

  const bitString = readDer(der, algorithm.end, outer.end);
  if (bitString.tag !== 0x03 || bitString.end !== outer.end) {
    throw new Error("missing SubjectPublicKeyInfo bit string");
  }

  if (bitString.length < 2 || der[bitString.valueStart] !== 0) {
    throw new Error("unsupported public key bit string");
  }

  const rsa = readDer(der, bitString.valueStart + 1, bitString.end);
  if (rsa.tag !== 0x30 || rsa.end !== bitString.end) {
    throw new Error("public key is not an RSAPublicKey sequence");
  }

  const modulus = readDer(der, rsa.valueStart, rsa.end);
  if (modulus.tag !== 0x02 || modulus.length === 0) {
    throw new Error("missing RSA modulus");
  }

  const exponent = readDer(der, modulus.end, rsa.end);
  if (exponent.tag !== 0x02 || exponent.length === 0 || exponent.end !== rsa.end) {
    throw new Error("missing RSA exponent");
  }

  if ((der[modulus.valueStart] & 0x80) !== 0) {
    throw new Error("RSA modulus must be a positive integer");
  }

  let modulusStart = modulus.valueStart;
  while (modulusStart < modulus.end && der[modulusStart] === 0) {
    modulusStart += 1;
  }

  if (modulusStart === modulus.end) {
    throw new Error("RSA modulus is zero");
  }

  const firstByte = der[modulusStart];
  const bits = (modulus.end - modulusStart - 1) * 8 + (32 - Math.clz32(firstByte));
  if (bits < 2048) {
    throw new Error(`RSA modulus is only ${bits} bits`);
  }

  let exponentNonZero = false;
  for (let index = exponent.valueStart; index < exponent.end; index += 1) {
    if (der[index] !== 0) {
      exponentNonZero = true;
    }
  }
  if (!exponentNonZero || der[exponent.end - 1] % 2 === 0) {
    throw new Error("RSA exponent must be an odd positive integer");
  }

  return bits;
}

function deriveExtensionId(der) {
  const digest = createHash("sha256").update(der).digest();
  const hex = digest.subarray(0, 16).toString("hex");
  return [...hex]
    .map((character) => String.fromCharCode(97 + Number.parseInt(character, 16)))
    .join("");
}

function validateChromeKey(label, manifest) {
  const key = manifest.key;

  if (typeof key !== "string" || key.length === 0) {
    fail(`${label}: key must pin the extension ID with a base64 DER public key`);
    return null;
  }

  if (key.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) {
    fail(`${label}: key must be standard base64 DER`);
    return null;
  }

  const der = Buffer.from(key, "base64");
  if (der.length === 0 || der.toString("base64") !== key) {
    fail(`${label}: key is not canonical base64`);
    return null;
  }

  try {
    parseRsaSpki(der);
  } catch (error) {
    fail(`${label}: key must be a DER-encoded RSA public key: ${error.message}`);
    return null;
  }

  const extensionId = deriveExtensionId(der);
  if (extensionId !== PINNED_EXTENSION_ID) {
    fail(
      `${label}: key must derive the pinned extension ID ${PINNED_EXTENSION_ID} ` +
        `(derived ${extensionId}); changing the key changes the extension identity and ` +
        `breaks the native-host allowed_origins pin`,
    );
  }

  return extensionId;
}

function validateChrome(manifest, packageVersion) {
  const label = "manifests/chrome.json";
  checkTopLevelKeys(label, manifest, CHROME_KEYS);
  checkSharedMetadata(label, manifest, packageVersion);

  if (manifest.manifest_version !== 3) {
    fail(`${label}: manifest_version must be 3`);
  }

  if (
    typeof manifest.minimum_chrome_version !== "string" ||
    !/^\d+$/.test(manifest.minimum_chrome_version) ||
    Number(manifest.minimum_chrome_version) < 148
  ) {
    fail(`${label}: minimum_chrome_version must be 148 or newer`);
  }

  if (!isDeepStrictEqual(manifest.background, EXPECTED_CHROME_BACKGROUND)) {
    fail(`${label}: background must be the background.js ES module service worker`);
  }

  if (!isDeepStrictEqual(manifest.side_panel, { default_path: "sidepanel.html" })) {
    fail(`${label}: side_panel must open sidepanel.html`);
  }

  validatePermissionsAndSecurity(label, manifest, "chrome");
  validateContentScripts(label, manifest);
  return validateChromeKey(label, manifest);
}

function validateSidebar(label, sidebar) {
  if (!isObject(sidebar)) {
    fail(`${label}: sidebar_action must be an object`);
    return;
  }

  const unexpected = Object.keys(sidebar).filter((key) => !EXPECTED_SIDEBAR_KEYS.includes(key));
  if (unexpected.length > 0) {
    fail(`${label}: sidebar_action has unexpected key(s): ${unexpected.join(", ")}`);
  }

  if (typeof sidebar.default_title !== "string" || sidebar.default_title.length === 0) {
    fail(`${label}: sidebar_action.default_title must be a non-empty string`);
  }

  if (sidebar.default_panel !== "sidepanel.html") {
    fail(`${label}: sidebar_action.default_panel must be sidepanel.html`);
  }

  if (sidebar.open_at_install !== false) {
    fail(`${label}: sidebar_action.open_at_install must be false`);
  }

  if (!isObject(sidebar.default_icon)) {
    fail(`${label}: sidebar_action.default_icon must map PNG sizes to files`);
  } else {
    for (const [size, file] of Object.entries(sidebar.default_icon)) {
      if (!/^\d+$/.test(size)) {
        fail(`${label}: sidebar_action.default_icon has an invalid size key "${size}"`);
        continue;
      }
      queuePng(file, Number(size));
    }
  }
}

function validateDataCollection(label, declaration) {
  if (!isObject(declaration)) {
    fail(`${label}: gecko data_collection_permissions must be an object`);
    return;
  }

  const unexpected = Object.keys(declaration).filter(
    (key) => key !== "required" && key !== "optional",
  );
  if (unexpected.length > 0) {
    fail(
      `${label}: gecko data_collection_permissions has unexpected key(s): ` +
        unexpected.join(", "),
    );
  }

  const required = declaration.required;
  if (!Array.isArray(required) || required.length === 0) {
    fail(`${label}: gecko data_collection_permissions.required must be a non-empty array`);
  } else if (required.some((value) => typeof value !== "string" || value.length === 0)) {
    fail(`${label}: gecko data_collection_permissions.required entries must be strings`);
  } else if (required.includes("none")) {
    fail(
      `${label}: gecko data_collection_permissions.required must not declare ["none"]; ` +
        `prompts and page content leave the browser`,
    );
  } else if (new Set(required).size !== required.length) {
    fail(`${label}: gecko data_collection_permissions.required must not repeat entries`);
  }

  if (declaration.optional !== undefined) {
    if (!Array.isArray(declaration.optional)) {
      fail(`${label}: gecko data_collection_permissions.optional must be an array`);
    } else if (
      declaration.optional.some(
        (value) => typeof value !== "string" || value.length === 0 || value === "none",
      )
    ) {
      fail(
        `${label}: gecko data_collection_permissions.optional entries must be ` +
          `non-empty strings other than "none"`,
      );
    }
  }
}

function validateGecko(label, settings) {
  if (!isObject(settings)) {
    fail(`${label}: browser_specific_settings must be an object`);
    return;
  }

  const unexpected = Object.keys(settings).filter((key) => key !== "gecko");
  if (unexpected.length > 0) {
    fail(`${label}: browser_specific_settings may only define gecko settings`);
  }

  const gecko = settings.gecko;
  if (!isObject(gecko)) {
    fail(`${label}: browser_specific_settings.gecko must be an object`);
    return;
  }

  const extraGeckoKeys = Object.keys(gecko).filter((key) => !EXPECTED_GECKO_KEYS.includes(key));
  if (extraGeckoKeys.length > 0) {
    fail(`${label}: gecko has unexpected key(s): ${extraGeckoKeys.join(", ")}`);
  }

  if (!isValidGeckoId(gecko.id)) {
    fail(`${label}: gecko id must be an email-like id or a GUID of at most 80 characters`);
  }

  const minVersion = gecko.strict_min_version;
  if (
    typeof minVersion !== "string" ||
    !/^\d+(\.\d+)*$/.test(minVersion) ||
    Number.parseInt(minVersion, 10) < 142
  ) {
    fail(`${label}: gecko strict_min_version must be 142 or newer`);
  }

  validateDataCollection(label, gecko.data_collection_permissions);
}

function validateFirefox(manifest, packageVersion) {
  const label = "manifests/firefox.json";
  checkTopLevelKeys(label, manifest, FIREFOX_KEYS);
  checkSharedMetadata(label, manifest, packageVersion);

  if (manifest.manifest_version !== 3) {
    fail(`${label}: manifest_version must be 3`);
  }

  if (!isDeepStrictEqual(manifest.background, EXPECTED_FIREFOX_BACKGROUND)) {
    fail(`${label}: background must be the background.js ES module event page`);
  }

  validateSidebar(label, manifest.sidebar_action);
  validateGecko(label, manifest.browser_specific_settings);
  validatePermissionsAndSecurity(label, manifest, "firefox");
  validateContentScripts(label, manifest);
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

  if (Array.isArray(manifest.content_scripts)) {
    for (const entry of manifest.content_scripts) {
      if (!isObject(entry)) {
        continue;
      }
      if (Array.isArray(entry.js)) {
        entry.js.forEach(add);
      }
      if (Array.isArray(entry.css)) {
        entry.css.forEach(add);
      }
    }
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

function checkExtensionTree() {
  let stats;

  try {
    stats = fs.lstatSync(EXTENSION_DIR);
  } catch (error) {
    fail(`extension/ cannot be read: ${error.message}`);
    return [];
  }

  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    fail("extension/ must be a real directory, not a symlink");
    return [];
  }

  const files = listFiles(EXTENSION_DIR).sort();

  for (const file of files) {
    if (path.posix.basename(file) !== ".gitkeep") {
      continue;
    }

    try {
      const fileStats = fs.lstatSync(path.join(EXTENSION_DIR, file));
      if (!fileStats.isFile() || fileStats.size !== 0) {
        fail(`extension/${file} must be an empty file`);
      }
    } catch (error) {
      fail(`extension/${file} cannot be read: ${error.message}`);
    }
  }

  return files;
}

function relativeImportSpecifiers(source) {
  const specifiers = new Set();
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*["']([^"']+)["']/g,
  ];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const specifier = match[1];
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        specifiers.add(specifier);
      }
    }
  }

  return specifiers;
}

// Every runtime file must be reachable from a manifest, an extension page, or a
// module import from one of those roots. This catches orphan scripts that would
// otherwise ship in the staged extension unnoticed.
function checkRuntimeFiles(extensionFiles, references) {
  const allowed = new Set(references);
  const queue = [...allowed];

  while (queue.length > 0) {
    const relativePath = queue.pop();
    if (!relativePath.endsWith(".js")) {
      continue;
    }

    let source;
    try {
      source = fs.readFileSync(path.join(EXTENSION_DIR, relativePath), "utf8");
    } catch {
      continue;
    }

    for (const specifier of relativeImportSpecifiers(source)) {
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(relativePath), specifier),
      );
      if (resolved.startsWith("../") || path.posix.isAbsolute(resolved) || allowed.has(resolved)) {
        continue;
      }
      allowed.add(resolved);
      queue.push(resolved);
    }
  }

  for (const file of extensionFiles) {
    if (path.posix.basename(file) === ".gitkeep") {
      continue;
    }
    if (!allowed.has(file)) {
      fail(
        `extension/${file} is not referenced by a manifest, extension page, or reachable module import`,
      );
    }
  }
}

function parseAttributes(raw) {
  const attributes = [];
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;

  while ((match = pattern.exec(raw)) !== null) {
    attributes.push({
      name: match[1],
      value: match[2] ?? match[3] ?? match[4] ?? "",
    });
  }

  return attributes;
}

function attributeValue(attributes, name) {
  const attribute = attributes.find((entry) => entry.name.toLowerCase() === name);
  return attribute?.value;
}

function checkLocalPageAsset(label, context, rawValue) {
  const value = rawValue.trim();

  if (value.length === 0) {
    fail(`${label}: ${context} must not be empty`);
    return null;
  }

  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) {
    fail(`${label}: ${context} must be a local extension file, not a remote URL`);
    return null;
  }

  const clean = value.split(/[?#]/, 1)[0];
  if (
    clean.length === 0 ||
    clean.startsWith("/") ||
    clean.includes("\\") ||
    clean.split("/").includes("..")
  ) {
    fail(`${label}: ${context} must be relative to extension/`);
    return null;
  }

  const resolved = path.resolve(EXTENSION_DIR, clean);
  if (!resolved.startsWith(EXTENSION_DIR + path.sep)) {
    fail(`${label}: ${context} escapes extension/`);
    return null;
  }

  let stats;
  try {
    stats = fs.lstatSync(resolved);
  } catch {
    fail(`${label}: ${context} references missing file "${clean}"`);
    return null;
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    fail(`${label}: ${context} must reference a regular file, not a symlink`);
    return null;
  }

  return clean;
}

function checkHtmlPage(relativePath, classicScripts, pageAssets) {
  const label = `extension/${relativePath}`;
  let source;

  try {
    source = fs.readFileSync(path.join(EXTENSION_DIR, relativePath), "utf8");
  } catch (error) {
    fail(`${label} cannot be read: ${error.message}`);
    return;
  }

  const withoutComments = source.replace(/<!--[\s\S]*?-->/g, "");
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;

  while ((match = scriptPattern.exec(withoutComments)) !== null) {
    const attributes = parseAttributes(match[1]);
    const body = match[2];
    const src = attributeValue(attributes, "src");
    const type = (attributeValue(attributes, "type") ?? "").toLowerCase();

    if (body.trim().length > 0) {
      fail(`${label}: inline <script> code is not allowed; move it to an external file`);
    }

    if (src === undefined) {
      if (body.trim().length === 0) {
        fail(`${label}: <script> must reference an external file`);
      }
      continue;
    }

    const target = checkLocalPageAsset(label, `<script src="${src}">`, src);
    if (target === null) {
      continue;
    }
    pageAssets.add(target);

    if (!target.endsWith(".js")) {
      fail(`${label}: script src "${src}" must be a .js file`);
      continue;
    }

    if (type !== "module") {
      classicScripts.add(target);
    }
  }

  const withoutScripts = withoutComments.replace(scriptPattern, "");
  if (/<script\b/i.test(withoutScripts)) {
    fail(`${label}: every <script> tag must be closed`);
  }

  const tagPattern = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g;

  while ((match = tagPattern.exec(withoutScripts)) !== null) {
    const tag = match[1].toLowerCase();
    const attributes = parseAttributes(match[2]);

    for (const { name, value } of attributes) {
      if (/^on/i.test(name)) {
        fail(`${label}: inline event handler "${name}" is not allowed; add a listener in an external script`);
      }
      if (/^javascript:/i.test(value.trim())) {
        fail(`${label}: javascript: URLs are not allowed (${name})`);
      }
    }

    if (["iframe", "object", "embed", "base"].includes(tag)) {
      fail(`${label}: <${tag}> is not allowed in extension pages`);
    }

    if (tag === "meta") {
      const httpEquiv = (attributeValue(attributes, "http-equiv") ?? "").toLowerCase();
      const content = attributeValue(attributes, "content") ?? "";
      if (httpEquiv === "content-security-policy" && /unsafe-eval|unsafe-inline/i.test(content)) {
        fail(`${label}: meta CSP must not allow unsafe-eval or unsafe-inline`);
      }
    }

    if (tag === "script") {
      continue;
    }

    const urlAttributes =
      tag === "link"
        ? ["href"]
        : tag === "form"
          ? ["action"]
          : ["img", "source", "audio", "video", "track"].includes(tag)
            ? ["src"]
            : [];

    for (const name of urlAttributes) {
      const value = attributeValue(attributes, name);
      if (value === undefined) {
        continue;
      }
      if (tag === "form" && value.trim().length === 0) {
        continue;
      }
      if (tag === "img" && /^data:image\//i.test(value.trim())) {
        continue;
      }
      const target = checkLocalPageAsset(label, `<${tag} ${name}="${value}">`, value);
      if (target !== null) {
        pageAssets.add(target);
      }
    }
  }
}

function checkClassicScript(relativePath, source) {
  try {
    new vm.Script(source, { filename: `extension/${relativePath}` });
  } catch (error) {
    fail(`extension/${relativePath} is not valid classic script syntax: ${error.message}`);
  }
}

function checkModuleScript(relativePath, source) {
  const result = spawnSync(process.execPath, ["--check", "--input-type=module", "-"], {
    input: source,
    encoding: "utf8",
  });

  if (result.error) {
    fail(`extension/${relativePath} cannot be syntax-checked: ${result.error.message}`);
  } else if (result.status !== 0) {
    fail(
      `extension/${relativePath} is not valid ES module syntax: ` +
        `${(result.stderr ?? "").trim()}`,
    );
  }
}

function checkScriptSyntax(files, classicScripts) {
  for (const relativePath of files) {
    if (!relativePath.endsWith(".js")) {
      continue;
    }

    let source;
    try {
      source = fs.readFileSync(path.join(EXTENSION_DIR, relativePath), "utf8");
    } catch {
      continue;
    }

    if (classicScripts.has(relativePath)) {
      checkClassicScript(relativePath, source);
    } else {
      checkModuleScript(relativePath, source);
    }
  }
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

const packageJson = readJson("package.json");
const packageVersion = isObject(packageJson) ? packageJson.version : undefined;

if (isObject(packageJson)) {
  if (packageJson.type !== "module") {
    fail('package.json: "type" must be "module" for the ES module tooling');
  }
  if (!isValidVersion(packageJson.version)) {
    fail("package.json: version must be a three-part numeric version");
  }
}

for (const manifestFile of findManifestFiles(ROOT)) {
  fail(
    `${manifestFile} must not exist; manifest templates are staged on demand into ignored dist/`,
  );
}

const chromeManifest = readJson("manifests/chrome.json");
const firefoxManifest = readJson("manifests/firefox.json");
const classicScripts = new Set();
let extensionId = null;

function collectContentScripts(manifest) {
  if (!Array.isArray(manifest.content_scripts)) {
    return;
  }
  for (const entry of manifest.content_scripts) {
    if (isObject(entry) && Array.isArray(entry.js)) {
      for (const file of entry.js) {
        if (typeof file === "string") {
          classicScripts.add(file);
        }
      }
    }
  }
}

if (chromeManifest) {
  extensionId = validateChrome(chromeManifest, packageVersion);
  collectContentScripts(chromeManifest);
}

if (firefoxManifest) {
  validateFirefox(firefoxManifest, packageVersion);
  collectContentScripts(firefoxManifest);
}

if (chromeManifest && firefoxManifest) {
  for (const field of SHARED_FIELDS) {
    if (!isDeepStrictEqual(chromeManifest[field], firefoxManifest[field])) {
      fail(`manifest templates disagree on shared field "${field}"`);
    }
  }
}

const references = new Set();
for (const manifest of [chromeManifest, firefoxManifest]) {
  if (manifest) {
    for (const reference of collectManifestReferences(manifest)) {
      references.add(reference);
    }
  }
}

// An offscreen document has no manifest key: the permission is its only
// manifest evidence. Keep the two together - a permission without the page is
// dead, and the page without the permission is an unreachable runtime file.
const OFFSCREEN_PAGE = "offscreen.html";
if (
  isObject(chromeManifest) &&
  Array.isArray(chromeManifest.permissions) &&
  chromeManifest.permissions.includes("offscreen")
) {
  if (fs.existsSync(path.join(EXTENSION_DIR, OFFSCREEN_PAGE))) {
    references.add(OFFSCREEN_PAGE);
  } else {
    fail(`manifests/chrome.json: the offscreen permission requires extension/${OFFSCREEN_PAGE}`);
  }
}

for (const reference of [...references].sort()) {
  checkReference("manifests", reference);
}

const extensionFiles = checkExtensionTree();
const pageAssets = new Set();

for (const file of extensionFiles) {
  if (file.endsWith(".html")) {
    checkHtmlPage(file, classicScripts, pageAssets);
  }
}

checkRuntimeFiles(extensionFiles, new Set([...references, ...pageAssets]));
checkScriptSyntax(extensionFiles, classicScripts);

for (const { relativePath, expectedSize } of pngChecks.values()) {
  checkPng(relativePath, expectedSize);
}

if (errors.length > 0) {
  console.error(`gemini-advice extension has ${errors.length} problem(s):`);
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

console.log(
  `gemini-advice extension is valid: Chrome ${chromeManifest.minimum_chrome_version}+, ` +
    `Firefox ${firefoxManifest.browser_specific_settings.gecko.strict_min_version} experimental, ` +
    `pinned id ${extensionId}, no manifest.json at rest`,
);
