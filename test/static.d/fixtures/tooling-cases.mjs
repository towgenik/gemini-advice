// Regression cases for the extension validator, staging script, link checker,
// and shell scanner. Every case runs against a scratch copy of the repository.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const SOURCE_ROOT = process.argv[2];
if (!SOURCE_ROOT) {
  console.error("usage: node tooling-cases.mjs <repo-root>");
  process.exit(2);
}

const GEMINI_MATCH = "https://gemini.google.com/*";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

let caseCount = 0;

function run(command, args, cwd, env = {}) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 10 * 1024 * 1024,
  });
}

function copyRepo(base, name) {
  const destination = path.join(base, name);
  fs.cpSync(SOURCE_ROOT, destination, {
    recursive: true,
    filter(source) {
      const relative = path.relative(SOURCE_ROOT, source);
      return (
        relative !== ".git" &&
        !relative.startsWith(`.git${path.sep}`) &&
        relative !== "dist" &&
        !relative.startsWith(`dist${path.sep}`)
      );
    },
  });
  return destination;
}

function checkScaffold(repo) {
  return run(process.execPath, ["scripts/check-scaffold.mjs"], repo);
}

function stage(repo, args) {
  return run(process.execPath, ["scripts/stage.mjs", ...args], repo);
}

function expectCheckOk(repo, label) {
  const result = checkScaffold(repo);
  assert.equal(result.status, 0, `${label}\n${result.stdout}\n${result.stderr}`);
  caseCount += 1;
}

function expectCheckFail(repo, fragment, label) {
  const result = checkScaffold(repo);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, `${label}: validator unexpectedly passed\n${output}`);
  assert.ok(output.includes(fragment), `${label}: expected "${fragment}" in:\n${output}`);
  caseCount += 1;
}

function expectStageFail(repo, args, fragment, label) {
  const result = stage(repo, args);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, `${label}: staging unexpectedly passed\n${output}`);
  assert.ok(output.includes(fragment), `${label}: expected "${fragment}" in:\n${output}`);
  caseCount += 1;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

function pngWithInvalidFilter(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;

  const rowSize = 1 + size * 4;
  const raw = Buffer.alloc(size * rowSize);
  for (let row = 0; row < size; row += 1) {
    raw[row * rowSize] = 5;
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function mutateJson(filePath, mutate) {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  mutate(data);
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function testValidator(scratch) {
  const repo = copyRepo(scratch, "validator-repo");
  expectCheckOk(repo, "unmodified extension copy passes the validator");

  const extension = path.join(repo, "extension");
  const chromeManifest = path.join(repo, "manifests/chrome.json");
  const firefoxManifest = path.join(repo, "manifests/firefox.json");
  const packageJson = path.join(repo, "package.json");
  const popup = path.join(extension, "popup.html");
  const originalPopup = fs.readFileSync(popup);

  const chromeData = () => JSON.parse(fs.readFileSync(chromeManifest, "utf8"));
  const icon = path.join(extension, chromeData().icons["16"]);
  const originalIcon = fs.readFileSync(icon);

  function expectManifestFail(file, mutate, fragment, label) {
    const original = fs.readFileSync(file);
    try {
      mutateJson(file, mutate);
      expectCheckFail(repo, fragment, label);
    } finally {
      fs.writeFileSync(file, original);
    }
  }

  function expectManifestsFail(files, mutate, fragment, label) {
    const originals = new Map(files.map((file) => [file, fs.readFileSync(file)]));
    try {
      for (const file of files) {
        mutateJson(file, mutate);
      }
      expectCheckFail(repo, fragment, label);
    } finally {
      for (const [file, original] of originals) {
        fs.writeFileSync(file, original);
      }
    }
  }

  function expectFileFail(file, content, fragment, label) {
    const original = fs.readFileSync(file);
    try {
      fs.writeFileSync(file, content);
      expectCheckFail(repo, fragment, label);
    } finally {
      fs.writeFileSync(file, original);
    }
  }

  function replaceOnce(source, search, replacement) {
    assert.ok(source.includes(search), `fixture HTML must contain ${search}`);
    return source.replace(search, replacement);
  }

  // Permissions, hosts, and security shape.
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.permissions.push("cookies");
    },
    'permission "cookies" is not allowed',
    "forbidden Chrome permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.permissions = data.permissions.filter((permission) => permission !== "tabs");
    },
    "permissions must be exactly",
    "missing required Chrome permission",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.permissions.push("tabGroups");
    },
    "does not support the tabGroups permission",
    "Firefox tabGroups permission",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.permissions.push("sidePanel");
    },
    "sidebar_action instead of the sidePanel",
    "Firefox sidePanel permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.permissions = data.permissions.filter((permission) => permission !== "offscreen");
    },
    "permissions must be exactly",
    "missing required Chrome offscreen permission",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.permissions.push("offscreen");
    },
    "does not support the offscreen permission",
    "Firefox offscreen permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.permissions = data.permissions.filter((permission) => permission !== "offscreen");
    },
    "extension/offscreen.html is not referenced",
    "offscreen page without the permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.permissions.push("<all_urls>");
    },
    "host access must use host_permissions",
    "host permission in permissions",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.host_permissions.push("https://example.com/*");
    },
    "host_permissions must be exactly",
    "extra host permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.host_permissions = ["<all_urls>"];
    },
    "<all_urls>",
    "all_urls host permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.web_accessible_resources = [
        { resources: ["content/gemini-main.js"], matches: [GEMINI_MATCH] },
      ];
    },
    "web_accessible_resources",
    "web accessible resource",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.externally_connectable = { matches: [GEMINI_MATCH] };
    },
    "externally_connectable",
    "externally connectable",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.optional_permissions = ["debugger"];
    },
    "optional_permissions",
    "optional debugger permission",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.optional_host_permissions = ["https://example.com/*"];
    },
    "optional_host_permissions",
    "optional host permissions",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_security_policy = {
        extension_pages: "script-src 'self' 'unsafe-eval'; object-src 'self'",
      };
    },
    "unsafe-eval",
    "unsafe eval CSP",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_security_policy = "script-src 'self'";
    },
    "content_security_policy must be an object",
    "CSP string",
  );

  // Manifest structure and metadata.
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.background.type = "classic";
    },
    "background must be",
    "classic background",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.side_panel.default_path = "panel.html";
    },
    "side_panel",
    "wrong side panel",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.minimum_chrome_version = "140";
    },
    "minimum_chrome_version",
    "old Chrome minimum",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      delete data.icons["128"];
    },
    "icons must define the 128px icon",
    "missing 128px icon",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.options_ui.open_in_tab = false;
    },
    "open_in_tab must be true",
    "options page opens in tab",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.action.default_popup = "missing.html";
    },
    "missing file",
    "missing popup file",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.background = { scripts: ["background.js"] };
    },
    "background must be the background.js ES module event page",
    "Firefox background without module type",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.name = "other-extension";
    },
    'shared field "name"',
    "shared metadata mismatch",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.devtools_page = "devtools.html";
    },
    "unexpected top-level key",
    "unexpected manifest key",
  );

  // Chrome key and pinned extension ID.
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.key = "not base64!";
    },
    "key must be standard base64 DER",
    "malformed Chrome key",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.key = Buffer.from("hello world").toString("base64");
    },
    "DER-encoded RSA public key",
    "non-DER Chrome key",
  );

  const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .publicKey.export({ type: "spki", format: "der" })
    .toString("base64");
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.key = otherKey;
    },
    "pinned extension ID",
    "different valid RSA key changes the extension ID",
  );

  // Content script registration.
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts = data.content_scripts.filter((entry) => entry.world !== "MAIN");
    },
    "MAIN world",
    "missing MAIN content script",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts.find((entry) => entry.world === "MAIN").world = "MAINX";
    },
    'world must be "MAIN" or "ISOLATED"',
    "invalid content script world",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].run_at = "document_idle";
    },
    'run_at must be "document_start"',
    "late content script",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].matches = ["https://example.com/*"];
    },
    "must target https://gemini.google.com/*",
    "wrong content script match",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts = data.content_scripts.filter((entry) => entry.world !== "ISOLATED");
    },
    "ISOLATED world",
    "missing ISOLATED content script",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].css = ["content/missing.css"];
    },
    "manifest references missing file",
    "missing content stylesheet",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].js[0] = "../escape.js";
    },
    "unsafe manifest path",
    "escaping content script path",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].exclude_matches = ["https://example.com/*"];
    },
    "must target https://gemini.google.com/*",
    "wrong excluded match",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].all_frames = "yes";
    },
    "all_frames must be a boolean",
    "non-boolean all_frames",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].css = "content/overlay.css";
    },
    ".css must be an array",
    "non-array content stylesheet",
  );
  expectManifestsFail(
    [chromeManifest, firefoxManifest],
    (data) => {
      const isolated = data.content_scripts.find((entry) => entry.world === "ISOLATED");
      isolated.js = isolated.js.filter((file) => file !== "content/completion.js");
    },
    "(ISOLATED) .js must be exactly",
    "missing completion content script in both templates",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[0].js.unshift("content/selectors.js");
    },
    "must not be registered in more than one world",
    "duplicate content script URL across worlds",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts.push(structuredClone(data.content_scripts[1]));
    },
    "exactly 2 entries",
    "duplicate ISOLATED content script entry",
  );
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.content_scripts[1].js.push("content/orphan.js");
    },
    "must be exactly",
    "extra content script file",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      const isolated = data.content_scripts.find((entry) => entry.world === "ISOLATED");
      isolated.js = [
        isolated.js[1],
        isolated.js[0],
        ...isolated.js.slice(2),
      ];
    },
    'shared field "content_scripts"',
    "content script drift between templates",
  );

  // Referenced files.
  const contentScriptPath = chromeData()
    .content_scripts.flatMap((entry) => entry.js)
    .find((file) => fs.existsSync(path.join(extension, file)));
  assert.ok(contentScriptPath, "extension copy must contain a content script file");
  const contentScriptFile = path.join(extension, contentScriptPath);
  const contentScriptSource = fs.readFileSync(contentScriptFile);
  fs.rmSync(contentScriptFile);
  try {
    expectCheckFail(repo, "manifest references missing file", "missing content script file");
  } finally {
    fs.writeFileSync(contentScriptFile, contentScriptSource);
  }

  const background = path.join(extension, "background.js");
  const backgroundSource = fs.readFileSync(background);
  fs.rmSync(background);
  try {
    expectCheckFail(repo, "manifest references missing file", "missing background script");
  } finally {
    fs.writeFileSync(background, backgroundSource);
  }

  // Script syntax: modules and classic content scripts are checked without
  // being executed.
  expectFileFail(background, "import { broken from;\n", "ES module syntax", "broken background module");
  expectFileFail(contentScriptFile, "const = ;\n", "classic script syntax", "broken content script");

  // HTML surfaces.
  expectFileFail(
    popup,
    replaceOnce(originalPopup.toString(), "</body>", "<script>alert(1)</script></body>"),
    "inline <script>",
    "inline script in popup",
  );
  expectFileFail(
    popup,
    replaceOnce(originalPopup.toString(), "<body>", '<body onclick="alert(1)">'),
    "inline event handler",
    "inline handler in popup",
  );
  expectFileFail(
    popup,
    replaceOnce(
      originalPopup.toString(),
      "</body>",
      '<script src="https://example.com/remote.js"></script></body>',
    ),
    "remote URL",
    "remote script in popup",
  );
  expectFileFail(
    popup,
    replaceOnce(originalPopup.toString(), "</body>", '<script src="missing-page.js"></script></body>'),
    "missing file",
    "missing page script",
  );
  expectFileFail(
    popup,
    replaceOnce(originalPopup.toString(), "</body>", '<iframe src="popup.html"></iframe></body>'),
    "<iframe> is not allowed",
    "iframe in popup",
  );
  expectFileFail(
    popup,
    replaceOnce(originalPopup.toString(), "</body>", '<a href="javascript:alert(1)">x</a></body>'),
    "javascript: URLs are not allowed",
    "javascript URL in popup",
  );

  // The offscreen document is rooted by the Chrome permission, not by a
  // manifest key: it must stay reachable, and its script must stay referenced.
  const offscreen = path.join(extension, "offscreen.html");
  assert.equal(
    fs.existsSync(offscreen),
    true,
    "extension copy must contain offscreen.html for the offscreen validator cases",
  );
  const originalOffscreen = fs.readFileSync(offscreen, "utf8");
  const offscreenScriptTag = originalOffscreen.match(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/i);
  assert.ok(offscreenScriptTag, "offscreen.html must reference an external script");
  const offscreenScriptPath = offscreenScriptTag[1];
  const offscreenScriptFile = path.join(extension, offscreenScriptPath);
  assert.equal(
    fs.existsSync(offscreenScriptFile),
    true,
    `offscreen.html script ${offscreenScriptPath} must exist`,
  );
  const originalOffscreenScript = fs.readFileSync(offscreenScriptFile);
  expectFileFail(
    offscreen,
    replaceOnce(originalOffscreen, "</body>", "<script>alert(1)</script></body>"),
    "inline <script>",
    "inline script in offscreen page",
  );
  expectFileFail(
    offscreen,
    originalOffscreen.replace(offscreenScriptTag[0], ""),
    "is not referenced",
    "offscreen page without its script",
  );
  fs.rmSync(offscreenScriptFile);
  try {
    expectCheckFail(repo, "references missing file", "missing offscreen script");
  } finally {
    fs.writeFileSync(offscreenScriptFile, originalOffscreenScript);
  }
  fs.rmSync(offscreen);
  try {
    expectCheckFail(
      repo,
      "offscreen permission requires extension/offscreen.html",
      "missing offscreen page",
    );
  } finally {
    fs.writeFileSync(offscreen, originalOffscreen);
  }

  // PNG structure and symlinks.
  expectFileFail(icon, originalIcon.subarray(0, 24), "icon16.png", "truncated PNG");
  const corruptedIcon = Buffer.from(originalIcon);
  corruptedIcon[corruptedIcon.length - 1] ^= 0xff;
  expectFileFail(icon, corruptedIcon, "bad CRC", "corrupt PNG CRC");
  expectFileFail(icon, Buffer.concat([originalIcon, Buffer.from("garbage")]), "trailing data after IEND", "PNG trailing data");
  expectFileFail(icon, pngWithInvalidFilter(16), "invalid PNG scanline filter byte", "PNG invalid filter byte");

  const externalIcon = path.join(repo, "external-icon.png");
  fs.writeFileSync(externalIcon, originalIcon);
  fs.rmSync(icon);
  try {
    fs.symlinkSync(externalIcon, icon);
    expectCheckFail(repo, "must not be a symlink", "symlinked runtime icon");
  } finally {
    fs.rmSync(icon, { force: true });
    fs.rmSync(externalIcon, { force: true });
    fs.writeFileSync(icon, originalIcon);
  }

  // Orphan runtime files are rejected even when they are syntactically valid.
  const orphan = path.join(extension, "orphan.js");
  fs.writeFileSync(orphan, "export const orphan = true;\n");
  try {
    expectCheckFail(repo, "is not referenced by a manifest", "orphan runtime file");
  } finally {
    fs.rmSync(orphan, { force: true });
  }

  // .gitkeep files may exist but must stay empty.
  const gitkeep = path.join(extension, "content/.gitkeep");
  const hadGitkeep = fs.existsSync(gitkeep);
  const originalGitkeep = hadGitkeep ? fs.readFileSync(gitkeep) : null;
  try {
    fs.writeFileSync(gitkeep, "stale\n");
    expectCheckFail(repo, "must be an empty file", "non-empty .gitkeep");
  } finally {
    if (hadGitkeep) {
      fs.writeFileSync(gitkeep, originalGitkeep);
    } else {
      fs.rmSync(gitkeep, { force: true });
    }
  }

  // Gecko identity and data declaration.
  for (const badId of ["@", "gemini-advice@", "not an id@x"]) {
    expectManifestFail(
      firefoxManifest,
      (data) => {
        data.browser_specific_settings.gecko.id = badId;
      },
      "gecko",
      `invalid gecko id ${badId}`,
    );
  }
  for (const goodId of ["@addon-example", "{daf44bf7-a45e-4450-974c-91cf07434c3d}"]) {
    const original = fs.readFileSync(firefoxManifest);
    try {
      mutateJson(firefoxManifest, (data) => {
        data.browser_specific_settings.gecko.id = goodId;
      });
      expectCheckOk(repo, `accepted gecko id ${goodId}`);
    } finally {
      fs.writeFileSync(firefoxManifest, original);
    }
  }
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.browser_specific_settings.gecko.data_collection_permissions.required = ["none"];
    },
    "data_collection_permissions",
    "none data collection",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.browser_specific_settings.gecko.data_collection_permissions.required = [];
    },
    "required must be a non-empty array",
    "empty data collection",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.browser_specific_settings.gecko.data_collection_permissions.optional = ["none"];
    },
    "optional entries",
    "none optional data collection",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.browser_specific_settings.gecko.strict_min_version = "141.0";
    },
    "strict_min_version",
    "old Firefox minimum",
  );
  expectManifestFail(
    firefoxManifest,
    (data) => {
      data.sidebar_action.open_at_install = true;
    },
    "open_at_install",
    "sidebar steals install",
  );

  // Versions.
  expectManifestFail(
    chromeManifest,
    (data) => {
      data.version = "9.9.9";
    },
    "must match package.json",
    "manifest version mismatch",
  );
  expectManifestFail(
    packageJson,
    (data) => {
      data.type = "commonjs";
    },
    '"type" must be "module"',
    "package is not an ES module",
  );
  const versionFiles = [packageJson, chromeManifest, firefoxManifest];
  const versionOriginals = new Map(
    versionFiles.map((file) => [file, fs.readFileSync(file)]),
  );
  try {
    for (const file of versionFiles) {
      mutateJson(file, (data) => {
        data.version = "1.2.3.4";
      });
    }
    expectCheckFail(repo, "three-part", "four-part version");
  } finally {
    for (const [file, original] of versionOriginals) {
      fs.writeFileSync(file, original);
    }
  }

  // No manifest.json at rest, at the root, in manifests/ or in extension/.
  for (const stray of ["manifest.json", "manifests/manifest.json", "extension/manifest.json"]) {
    const strayPath = path.join(repo, stray);
    fs.writeFileSync(strayPath, "{}\n");
    try {
      expectCheckFail(repo, "must not exist", `stray ${stray}`);
    } finally {
      fs.rmSync(strayPath, { force: true });
    }
  }

  expectCheckOk(repo, "restored extension copy passes the validator");
}

function testStaging(scratch) {
  const repo = copyRepo(scratch, "staging-repo");

  expectStageFail(repo, ["chrome", "--out", ".github"], "inside the repository except dist/", "stage into .github");
  assert.equal(fs.existsSync(path.join(repo, ".github/chrome")), false);

  fs.symlinkSync(path.join(repo, "extension"), path.join(repo, "link-to-extension"));
  expectStageFail(repo, ["chrome", "--out", "link-to-extension"], "symlink as the output root", "stage through symlink");
  assert.equal(fs.existsSync(path.join(repo, "extension/chrome")), false);
  fs.rmSync(path.join(repo, "link-to-extension"));

  const partial = path.join(scratch, "partial-out");
  fs.mkdirSync(partial);
  fs.mkdirSync(path.join(partial, "firefox"));
  expectStageFail(repo, ["all", "--out", partial], "refusing to overwrite existing path", "preflight all before writing");
  assert.equal(fs.existsSync(path.join(partial, "chrome")), false);

  fs.symlinkSync(path.join(repo, "README.md"), path.join(repo, "extension/unsupported-link"));
  const failedOut = path.join(scratch, "failed-out");
  fs.mkdirSync(failedOut);
  expectStageFail(repo, ["all", "--out", failedOut], "unsupported file type", "cleanup after copy failure");
  assert.deepEqual(fs.readdirSync(failedOut), []);
  fs.rmSync(path.join(repo, "extension/unsupported-link"));

  const scratchOut = path.join(scratch, "good-out");
  fs.mkdirSync(scratchOut);
  const staged = stage(repo, ["all", "--out", scratchOut]);
  assert.equal(staged.status, 0, `${staged.stdout}\n${staged.stderr}`);
  assert.equal(fs.existsSync(path.join(scratchOut, "chrome/manifest.json")), true);
  assert.equal(fs.existsSync(path.join(scratchOut, "firefox/manifest.json")), true);
  assert.equal(fs.readdirSync(scratchOut).filter((name) => name.startsWith(".stage-")).length, 0);
  caseCount += 1;

  const distStaged = stage(repo, ["all"]);
  assert.equal(distStaged.status, 0, `${distStaged.stdout}\n${distStaged.stderr}`);
  const staleFile = path.join(repo, "dist/chrome/stale.txt");
  fs.writeFileSync(staleFile, "stale\n");
  const refreshed = stage(repo, ["all"]);
  assert.equal(refreshed.status, 0, `${refreshed.stdout}\n${refreshed.stderr}`);
  assert.equal(fs.existsSync(staleFile), false);
  expectCheckOk(repo, "validator ignores generated dist when it is present");
}

function testLinkChecker(scratch) {
  const repo = copyRepo(scratch, "links-repo");
  const docs = path.join(repo, "docs");
  fs.writeFileSync(path.join(docs, "valid.md"), "# Valid\n");
  fs.writeFileSync(path.join(docs, "foo(bar).md"), "# Balanced\n");
  fs.writeFileSync(path.join(docs, "img.png"), "placeholder\n");

  const invalidDoc = path.join(docs, "edge-invalid.md");
  fs.writeFileSync(
    invalidDoc,
    [
      "# Edge cases",
      "",
      "Inline code with a comment opener: `<!--` here, then [broken after code](missing-after-code.md).",
      "",
      "```md",
      "<!-- literal inside fence",
      "```",
      "[broken after fence](missing-after-fence.md).",
      "",
      "Linked image: [![alt](img.png)](missing-outer.md).",
      "",
      "Nested label: [outer [inner]](missing-nested.md).",
      "",
      'Title: [ok](valid.md "see [fake](missing-in-title.md)").',
      "",
      "Balanced: [balanced](foo(bar).md).",
      "",
      "Comment: <!-- [ignored](missing-in-comment.md) -->.",
      "",
      "Code: `[ignored](missing-in-code.md)`.",
      "",
      "[multi](",
      "  missing-multiline.md",
      '  "title [fake](missing-title-2.md)"',
      ").",
      "",
      "Escaped: \\[escaped](missing-escaped.md).",
      "",
      'Escaped comment opener: \\<!-- [broken after escaped comment](missing-after-escaped-comment.md).',
      "",
      "Escaped backticks: \\` [broken after escaped tick](missing-after-escaped-tick.md) \\`.",
      "",
      '[ref-double]: valid.md "title [fake](missing-ref-title.md)"',
      "[ref-single]: valid.md 'title [fake](missing-ref-title.md)'",
      "[ref-paren]: valid.md (title [fake](missing-ref-title.md))",
      "[broken-ref]: missing-ref-target.md",
      "",
    ].join("\n"),
  );

  const invalidResult = run("python3", ["scripts/check-doc-links.py"], repo);
  const output = invalidResult.stderr;
  assert.equal(invalidResult.status, 1, `invalid links unexpectedly passed:\n${invalidResult.stdout}`);
  for (const target of [
    "missing-after-code.md",
    "missing-after-fence.md",
    "missing-outer.md",
    "missing-nested.md",
    "missing-multiline.md",
    "missing-after-escaped-comment.md",
    "missing-after-escaped-tick.md",
    "missing-ref-target.md",
  ]) {
    assert.ok(output.includes(target), `expected broken link ${target} in:\n${output}`);
  }
  for (const ignored of [
    "missing-in-title.md",
    "missing-in-comment.md",
    "missing-in-code.md",
    "missing-title-2.md",
    "missing-escaped.md",
    "missing-ref-title.md",
  ]) {
    assert.equal(output.includes(ignored), false, `unexpected false positive ${ignored} in:\n${output}`);
  }
  caseCount += 1;

  fs.writeFileSync(
    invalidDoc,
    [
      "# Edge cases",
      "",
      "Inline: `<!--` and [ok](valid.md).",
      "[![alt](img.png)](valid.md)",
      "[outer [inner]](valid.md)",
      '[ok](valid.md "see [fake](missing.md)")',
      "[balanced](foo(bar).md)",
      "<!-- [ignored](missing.md) -->",
      "`[ignored](missing.md)`",
      "[multi](",
      "  valid.md",
      '  "title"',
      ")",
      "\\[escaped](missing.md)",
      '\\<!-- [ok](valid.md)',
      "\\` [ok](valid.md) \\`",
      '[ref]: valid.md "title [fake](missing.md)"',
    ].join("\n"),
  );
  const validResult = run("python3", ["scripts/check-doc-links.py"], repo);
  assert.equal(validResult.status, 0, `${validResult.stdout}\n${validResult.stderr}`);
  caseCount += 1;
}

function shellCount(output) {
  const match = output.match(/bash -n passed for (\d+) shell files/);
  return match ? Number(match[1]) : null;
}

function testShellScanner(scratch) {
  const repo = copyRepo(scratch, "shell-repo");
  const env = { CI: "" };

  const baseline = run("bash", ["test/static.d/shell-test.sh"], repo, env);
  assert.equal(baseline.status, 0, `${baseline.stdout}\n${baseline.stderr}`);
  const baselineCount = shellCount(`${baseline.stdout}\n${baseline.stderr}`);
  assert.ok(baselineCount !== null && baselineCount > 0, "baseline shell count missing");
  caseCount += 1;

  const bin = path.join(repo, "bin");
  const script = path.join(bin, "args-noext");
  fs.mkdirSync(bin);
  fs.writeFileSync(script, "#!/bin/bash -e\nif then\n");
  fs.chmodSync(script, 0o755);

  const broken = run("bash", ["test/static.d/shell-test.sh"], repo, env);
  const brokenOutput = `${broken.stdout}\n${broken.stderr}`;
  assert.equal(broken.status, 1, `broken extensionless shebang script was not scanned:\n${brokenOutput}`);
  assert.ok(brokenOutput.includes("args-noext"), `scanner did not name args-noext:\n${brokenOutput}`);
  caseCount += 1;

  fs.writeFileSync(script, "#!/bin/bash -e\nprintf 'ok\\n'\n");
  const fixed = run("bash", ["test/static.d/shell-test.sh"], repo, env);
  const fixedOutput = `${fixed.stdout}\n${fixed.stderr}`;
  assert.equal(fixed.status, 0, `${fixedOutput}`);
  assert.ok(
    fixedOutput.includes(`bash -n passed for ${baselineCount + 1} shell files`),
    `scanner did not count the extensionless script:\n${fixedOutput}`,
  );
  caseCount += 1;
}

function testRunnerSummary(scratch) {
  const repo = path.join(scratch, "runner-repo");
  const testDir = path.join(repo, "test/static.d");
  fs.mkdirSync(testDir, { recursive: true });
  fs.copyFileSync(path.join(SOURCE_ROOT, "test/static"), path.join(repo, "test/static"));
  fs.copyFileSync(
    path.join(SOURCE_ROOT, "test/static.d/base-test.sh"),
    path.join(testDir, "base-test.sh"),
  );
  const sourceLine =
    'source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"';

  const skipTest = path.join(testDir, "zz-skip-test.sh");
  fs.writeFileSync(skipTest, `#!/bin/bash\nset -euo pipefail\n${sourceLine}\nskip "demo skip" "not available"\n`);

  const skippedRun = run("bash", ["test/static"], repo, { CI: "" });
  const skippedOutput = `${skippedRun.stdout}\n${skippedRun.stderr}`;
  assert.equal(skippedRun.status, 0, `skip-only run failed:\n${skippedOutput}`);
  assert.ok(skippedOutput.includes("static test file(s) reported skips:"), skippedOutput);
  assert.ok(skippedOutput.includes("zz-skip-test.sh"), skippedOutput);
  caseCount += 1;

  const failTest = path.join(testDir, "zz-fail-test.sh");
  fs.writeFileSync(failTest, `#!/bin/bash\nset -euo pipefail\n${sourceLine}\nfail "demo failure" "detail"\n`);

  const failedRun = run("bash", ["test/static"], repo, { CI: "" });
  const failedOutput = `${failedRun.stdout}\n${failedRun.stderr}`;
  assert.equal(failedRun.status, 1, `failing run unexpectedly passed:\n${failedOutput}`);
  assert.ok(failedOutput.includes("static test file(s) reported skips:"), failedOutput);
  assert.ok(failedOutput.includes("zz-skip-test.sh"), failedOutput);
  assert.ok(failedOutput.includes("zz-fail-test.sh"), failedOutput);
  assert.ok(failedOutput.includes("static test files failed:"), failedOutput);
  caseCount += 1;
}

function testLayoutProtection(scratch) {
  const repo = copyRepo(scratch, "layout-repo");
  const workflow = path.join(repo, ".github/workflows/test.yml");
  const replacement = path.join(scratch, "external-workflow.yml");
  fs.writeFileSync(replacement, "name: Tests\n");
  fs.rmSync(workflow);
  fs.symlinkSync(replacement, workflow);

  const result = run("bash", ["test/static.d/layout-test.sh"], repo, { CI: "" });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 1, `symlinked required file unexpectedly passed:\n${output}`);
  assert.ok(
    output.includes("required file exists, is non-empty, and is not a symlink: .github/workflows/test.yml"),
    output,
  );
  caseCount += 1;
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-advice-tooling-"));
try {
  testValidator(scratch);
  testStaging(scratch);
  testLinkChecker(scratch);
  testShellScanner(scratch);
  testRunnerSummary(scratch);
  testLayoutProtection(scratch);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(`tooling regression cases passed (${caseCount} checks)`);
