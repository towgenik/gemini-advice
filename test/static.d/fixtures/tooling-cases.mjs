// Regression cases for the scaffold validator, staging script, link checker,
// and shell scanner. Every case runs against a scratch copy of the repository.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const SOURCE_ROOT = process.argv[2];
if (!SOURCE_ROOT) {
  console.error("usage: node tooling-cases.mjs <repo-root>");
  process.exit(2);
}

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
  expectCheckOk(repo, "unmodified scaffold copy passes the validator");

  const extension = path.join(repo, "extension");
  const popup = path.join(extension, "popup.html");
  const background = path.join(extension, "background.js");
  const icon = path.join(extension, "icons/icon16.png");
  const chromeManifest = path.join(repo, "manifests/chrome.json");
  const firefoxManifest = path.join(repo, "manifests/firefox.json");
  const packageJson = path.join(repo, "package.json");

  const originalPopup = fs.readFileSync(popup);
  const originalBackground = fs.readFileSync(background);
  const originalIcon = fs.readFileSync(icon);
  const originalChrome = fs.readFileSync(chromeManifest);
  const originalFirefox = fs.readFileSync(firefoxManifest);
  const originalPackage = fs.readFileSync(packageJson);

  fs.writeFileSync(path.join(extension, "extra.js"), "// extra\n");
  expectCheckFail(repo, "extension/ must contain exactly", "extra runtime file");
  fs.rmSync(path.join(extension, "extra.js"));

  fs.writeFileSync(popup, originalPopup.toString().replace("</body>", "<script>alert(1)</script></body>"));
  expectCheckFail(repo, "popup.html must remain the canonical static placeholder shell", "script in popup");
  fs.writeFileSync(popup, originalPopup);

  fs.writeFileSync(background, "// /*\nalert(1);\n// */\n");
  expectCheckFail(repo, "background.js must contain only comments and whitespace", "comment-stripper bypass");
  fs.writeFileSync(background, originalBackground);

  fs.writeFileSync(icon, originalIcon.subarray(0, 24));
  expectCheckFail(repo, "icon16.png", "truncated PNG");
  const corruptedIcon = Buffer.from(originalIcon);
  corruptedIcon[corruptedIcon.length - 1] ^= 0xff;
  fs.writeFileSync(icon, corruptedIcon);
  expectCheckFail(repo, "bad CRC", "corrupt PNG CRC");
  fs.writeFileSync(icon, Buffer.concat([originalIcon, Buffer.from("garbage")]));
  expectCheckFail(repo, "trailing data after IEND", "PNG trailing data");
  fs.writeFileSync(icon, pngWithInvalidFilter(16));
  expectCheckFail(repo, "invalid PNG scanline filter byte", "PNG invalid filter byte");
  fs.writeFileSync(icon, originalIcon);

  const externalIcon = path.join(repo, "external-icon.png");
  fs.writeFileSync(externalIcon, originalIcon);
  fs.rmSync(icon);
  fs.symlinkSync(externalIcon, icon);
  expectCheckFail(repo, "must not be a symlink", "symlinked runtime icon");
  fs.rmSync(icon);
  fs.rmSync(externalIcon);
  fs.writeFileSync(icon, originalIcon);

  for (const badId of ["@", "gemini-advice@", "not an id@x"]) {
    fs.writeFileSync(firefoxManifest, originalFirefox);
    mutateJson(firefoxManifest, (data) => {
      data.browser_specific_settings.gecko.id = badId;
    });
    expectCheckFail(repo, "gecko settings", `invalid gecko id ${badId}`);
  }
  for (const goodId of ["@addon-example", "{daf44bf7-a45e-4450-974c-91cf07434c3d}"]) {
    fs.writeFileSync(firefoxManifest, originalFirefox);
    mutateJson(firefoxManifest, (data) => {
      data.browser_specific_settings.gecko.id = goodId;
    });
    expectCheckOk(repo, `accepted gecko id ${goodId}`);
  }
  fs.writeFileSync(firefoxManifest, originalFirefox);

  mutateJson(chromeManifest, (data) => {
    data.action.default_area = "navbar";
  });
  expectCheckFail(repo, "action must be the exact blank toolbar action", "extra action key");
  fs.writeFileSync(chromeManifest, originalChrome);

  mutateJson(chromeManifest, (data) => {
    data.permissions.push("tabs");
  });
  expectCheckFail(repo, 'permissions must be exactly ["sidePanel"]', "extra Chrome permission");
  fs.writeFileSync(chromeManifest, originalChrome);

  fs.writeFileSync(path.join(repo, "manifests/manifest.json"), "{}\n");
  expectCheckFail(repo, "manifests/manifest.json must not exist", "manifest.json in manifests/");
  fs.rmSync(path.join(repo, "manifests/manifest.json"));

  for (const filePath of [packageJson, chromeManifest, firefoxManifest]) {
    mutateJson(filePath, (data) => {
      data.version = "1.2.3.4";
    });
  }
  expectCheckFail(repo, "version must be a three-part numeric version", "four-part version");
  fs.writeFileSync(packageJson, originalPackage);
  fs.writeFileSync(chromeManifest, originalChrome);
  fs.writeFileSync(firefoxManifest, originalFirefox);

  expectCheckOk(repo, "restored scaffold copy passes the validator");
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
  assert.equal(fs.existsSync(path.join(scratchOut, "chrome/content/.gitkeep")), false);
  assert.deepEqual(
    fs.readdirSync(scratchOut).filter((name) => name.startsWith(".stage-")),
    [],
  );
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
