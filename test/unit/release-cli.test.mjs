/**
 * Unit tests for the embedded release CLI core (scripts/release-cli.mjs).
 *
 * These tests exercise the real embedded-extension extractor, OpenCode config
 * merge and in-process native-host installer/doctor without requiring Bun or
 * launching a browser. The compiled binary itself is built and smoke-tested by
 * scripts/build-release.mjs and the gated release verification procedure.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  extractBundledExtension,
  parseSetupArgs,
  runReleaseCli,
} from "../../scripts/release-cli.mjs";

const PINNED_ID = "pmmdhfddglheeneepgmodfmioghcihin";
const GECKO_ID = "gemini-advice@example.invalid";

function makeEmbedded(version = "9.9.9") {
  return {
    version,
    chromeExtensionId: PINNED_ID,
    firefoxGeckoId: GECKO_ID,
    manifests: {
      chrome: `${JSON.stringify({
        manifest_version: 3,
        name: "gemini-advice",
        version,
        key: "test-key",
      }, null, 2)}\n`,
      firefox: `${JSON.stringify({
        manifest_version: 3,
        name: "gemini-advice",
        version,
        browser_specific_settings: { gecko: { id: GECKO_ID } },
      }, null, 2)}\n`,
    },
    extensionFiles: {
      "background.js": Buffer.from("console.log('embedded');\n").toString("base64"),
      "content/driver.js": Buffer.from("export const ok = true;\n").toString("base64"),
      "icons/icon.svg": Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>\n").toString("base64"),
    },
  };
}

function makeSandbox(t) {
  const base = fs.mkdtempSync("/tmp/opencode/release-cli-unit-");
  const sandbox = {
    base,
    home: path.join(base, "home"),
    config: path.join(base, "config"),
    data: path.join(base, "data"),
    runtime: path.join(base, "runtime"),
  };
  for (const dir of [sandbox.home, sandbox.config, sandbox.data, sandbox.runtime]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return sandbox;
}

function withEnv(env, callback) {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return callback();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function envFor(sandbox) {
  return {
    HOME: sandbox.home,
    XDG_CONFIG_HOME: sandbox.config,
    XDG_DATA_HOME: sandbox.data,
    XDG_RUNTIME_DIR: sandbox.runtime,
  };
}

async function quietly(callback) {
  const originalLog = console.log;
  const originalError = console.error;
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  const lines = [];
  console.log = (...args) => lines.push(args.map(String).join(" "));
  console.error = (...args) => lines.push(args.map(String).join(" "));
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    const result = await callback();
    return { result, output: lines.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

function modeOf(file) {
  return fs.lstatSync(file).mode & 0o777;
}

describe("release CLI", () => {
  it("parses setup options and rejects conflicting or invalid arguments", () => {
    const parsed = parseSetupArgs([
      "--browser=chrome",
      "--opencode-config",
      "/tmp/custom-opencode.json",
      "--runtime-dir",
      "/tmp/custom-runtime",
      "--extension-dir",
      "/tmp/custom-extension",
    ]);
    assert.equal(parsed.browser, "chrome");
    assert.equal(parsed.opencodeConfig, "/tmp/custom-opencode.json");
    assert.equal(parsed.runtimeDir, "/tmp/custom-runtime");
    assert.equal(parsed.extensionDir, "/tmp/custom-extension");
    assert.equal(parsed.noOpencode, false);
    assert.throws(() => parseSetupArgs(["--no-opencode", "--opencode-config", "/tmp/x"]), /cannot be combined/);
    assert.throws(() => parseSetupArgs(["--browser", "netscape"]), /unknown browser/);
    assert.throws(() => parseSetupArgs(["--bogus"]), /unknown argument/);
    assert.equal(parseSetupArgs(["--help"]).help, true);
  });

  it("extracts embedded files atomically, is idempotent and refuses foreign directories", (t) => {
    const sandbox = makeSandbox(t);
    const embedded = makeEmbedded();
    const target = path.join(sandbox.data, "extension", "chrome");

    extractBundledExtension(embedded, "chrome", target);
    assert.equal(
      fs.readFileSync(path.join(target, "background.js"), "utf8"),
      "console.log('embedded');\n",
    );
    assert.equal(
      fs.readFileSync(path.join(target, "content", "driver.js"), "utf8"),
      "export const ok = true;\n",
    );
    assert.equal(fs.readFileSync(path.join(target, "manifest.json"), "utf8"), embedded.manifests.chrome);
    assert.equal(modeOf(path.join(target, "background.js")), 0o644);
    assert.equal(modeOf(path.join(target, "content")), 0o700);

    // Re-running replaces the managed gemini-advice directory in place.
    extractBundledExtension(embedded, "chrome", target);
    assert.equal(
      fs.readFileSync(path.join(target, "manifest.json"), "utf8"),
      embedded.manifests.chrome,
    );
    assert.deepEqual(
      fs.readdirSync(target).sort(),
      ["background.js", "content", "icons", "manifest.json"],
    );

    const foreign = path.join(sandbox.base, "foreign-dir");
    fs.mkdirSync(foreign, { mode: 0o700 });
    fs.writeFileSync(path.join(foreign, "keep.txt"), "keep");
    assert.throws(() => extractBundledExtension(embedded, "chrome", foreign), /without manifest\.json/);
    assert.equal(fs.readFileSync(path.join(foreign, "keep.txt"), "utf8"), "keep");

    const symlinkTarget = path.join(sandbox.base, "extension-link");
    fs.symlinkSync(target, symlinkTarget);
    assert.throws(
      () => extractBundledExtension(embedded, "chrome", symlinkTarget),
      /non-directory extension path/,
    );
    assert.ok(fs.lstatSync(symlinkTarget).isSymbolicLink());

    const badEmbedded = makeEmbedded();
    badEmbedded.extensionFiles["../escape.js"] = Buffer.from("x").toString("base64");
    assert.throws(
      () => extractBundledExtension(badEmbedded, "chrome", path.join(sandbox.base, "bad-ext")),
      /invalid embedded extension path/,
    );
  });

  it("runs setup end-to-end in a sandbox, preserves unrelated config and reruns idempotently", async (t) => {
    const sandbox = makeSandbox(t);
    const embedded = makeEmbedded("9.9.9");
    const binaryPath = process.execPath;
    const configPath = path.join(sandbox.config, "opencode", "opencode.json");
    const extensionDir = path.join(sandbox.data, "extension", "chrome");
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        plugins: ["keep-plugin"],
        mcp: {
          servers: {
            other: { type: "local", command: ["other-mcp"] },
          },
        },
      }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const first = await withEnv(envFor(sandbox), () =>
      quietly(() =>
        runReleaseCli(
          [
            "setup",
            "--opencode-config",
            configPath,
            "--extension-dir",
            extensionDir,
          ],
          { embedded, binaryPath },
        ),
      ),
    );
    assert.equal(first.result, 0, first.output);
    assert.match(first.output, /doctor: all checks passed/);
    assert.match(first.output, /OpenCode config updated:/);
    assert.ok(first.output.includes(extensionDir));

    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(config.plugins, ["keep-plugin"]);
    assert.deepEqual(config.mcp.servers.other, { type: "local", command: ["other-mcp"] });
    assert.deepEqual(config.mcp.servers.gemini, {
      type: "local",
      command: [binaryPath, "mcp"],
      cwd: path.dirname(binaryPath),
      environment: { GEMINI_ADVICE_RUNTIME_DIR: path.join(sandbox.runtime, "gemini-advice") },
      timeout: { execution: 900000 },
      pool: true,
      codemode: true,
    });

    const launcherPath = path.join(sandbox.data, "gemini-advice", "launch-host.sh");
    const launcher = fs.readFileSync(launcherPath, "utf8");
    assert.ok(launcher.includes("GEMINI_ADVICE_NATIVE_BROWSER='brave'"));
    assert.ok(launcher.includes(`exec '${binaryPath}' native-host "$@"`));
    assert.equal(modeOf(launcherPath), 0o755);
    const hostManifest = JSON.parse(
      fs.readFileSync(
        path.join(
          sandbox.config,
          "BraveSoftware",
          "Brave-Origin",
          "NativeMessagingHosts",
          "com.gemini.advice.json",
        ),
        "utf8",
      ),
    );
    assert.deepEqual(hostManifest.allowed_origins, [`chrome-extension://${PINNED_ID}/`]);
    assert.equal(hostManifest.path, launcherPath);
    assert.equal(modeOf(path.join(sandbox.runtime, "gemini-advice", "token")), 0o600);

    const configText = fs.readFileSync(configPath, "utf8");
    const backupDir = path.dirname(configPath);
    const backups = fs
      .readdirSync(backupDir)
      .filter((name) => name.startsWith("opencode.json.backup-gemini-advice-"));
    assert.equal(backups.length, 1);
    assert.equal(modeOf(path.join(backupDir, backups[0])), 0o600);

    const second = await withEnv(envFor(sandbox), () =>
      quietly(() =>
        runReleaseCli(
          [
            "setup",
            "--opencode-config",
            configPath,
            "--extension-dir",
            extensionDir,
          ],
          { embedded, binaryPath },
        ),
      ),
    );
    assert.equal(second.result, 0, second.output);
    assert.match(second.output, /OpenCode config already up to date:/);
    assert.match(second.output, /doctor: all checks passed/);
    assert.equal(fs.readFileSync(configPath, "utf8"), configText);
    assert.equal(
      fs.readdirSync(backupDir).filter((name) => name.startsWith("opencode.json.backup-gemini-advice-")).length,
      1,
    );

    const doctor = await withEnv(envFor(sandbox), () =>
      quietly(() =>
        runReleaseCli(
          ["doctor", "--browser", "brave", "--runtime-dir", path.join(sandbox.runtime, "gemini-advice")],
          { embedded, binaryPath },
        ),
      ),
    );
    assert.equal(doctor.result, 0, doctor.output);
    assert.match(doctor.output, /runtime: /);
    assert.match(doctor.output, /all checks passed/);

    const printId = await withEnv(envFor(sandbox), () =>
      quietly(() => runReleaseCli(["print-id"], { embedded, binaryPath })),
    );
    assert.equal(printId.result, 0);
    assert.equal(printId.output.trim(), PINNED_ID);
  });

  it("supports Firefox assets, --no-opencode and fails closed on invalid config", async (t) => {
    const sandbox = makeSandbox(t);
    const embedded = makeEmbedded("9.9.9");
    const binaryPath = process.execPath;
    const extensionDir = path.join(sandbox.data, "extension", "firefox");
    const configPath = path.join(sandbox.config, "opencode", "opencode.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const untouched = '{\n  "untouched": true\n}\n';
    fs.writeFileSync(configPath, untouched, { mode: 0o600 });

    const skipped = await withEnv(envFor(sandbox), () =>
      quietly(() =>
        runReleaseCli(
          [
            "setup",
            "--browser",
            "firefox",
            "--no-opencode",
            "--extension-dir",
            extensionDir,
          ],
          { embedded, binaryPath },
        ),
      ),
    );
    assert.equal(skipped.result, 0, skipped.output);
    assert.equal(fs.readFileSync(configPath, "utf8"), untouched);
    assert.match(skipped.output, /about:debugging#\/runtime\/this-firefox/);
    assert.match(skipped.output, /"servers"/);
    const firefoxManifest = JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));
    assert.equal(firefoxManifest.name, "gemini-advice");
    assert.equal(firefoxManifest.version, "9.9.9");
    const hostManifest = JSON.parse(
      fs.readFileSync(
        path.join(sandbox.home, ".mozilla", "native-messaging-hosts", "com.gemini.advice.json"),
        "utf8",
      ),
    );
    assert.deepEqual(hostManifest.allowed_extensions, [GECKO_ID]);
    const launcher = fs.readFileSync(
      path.join(sandbox.data, "gemini-advice", "launch-host.sh"),
      "utf8",
    );
    assert.ok(launcher.includes("GEMINI_ADVICE_NATIVE_BROWSER='firefox'"));
    const doctor = await withEnv(envFor(sandbox), () =>
      quietly(() =>
        runReleaseCli(
          ["doctor", "--browser", "firefox", "--runtime-dir", path.join(sandbox.runtime, "gemini-advice")],
          { embedded, binaryPath },
        ),
      ),
    );
    assert.equal(doctor.result, 0, doctor.output);
    assert.match(doctor.output, /Firefox \(experimental\)/);
    assert.match(doctor.output, /all checks passed/);

    const invalidSandbox = makeSandbox(t);
    const invalidConfig = path.join(invalidSandbox.config, "opencode", "opencode.json");
    fs.mkdirSync(path.dirname(invalidConfig), { recursive: true, mode: 0o700 });
    fs.writeFileSync(invalidConfig, '{ "mcp": ', { mode: 0o600 });
    const invalidExtensionDir = path.join(invalidSandbox.data, "extension", "chrome");
    const failed = await withEnv(envFor(invalidSandbox), () =>
      quietly(() =>
        runReleaseCli(
          ["setup", "--opencode-config", invalidConfig, "--extension-dir", invalidExtensionDir],
          { embedded, binaryPath },
        ),
      ),
    );
    assert.equal(failed.result, 1);
    assert.match(failed.output, /not valid JSON/);
    assert.ok(!fs.existsSync(invalidExtensionDir));
    assert.ok(!fs.existsSync(path.join(invalidSandbox.runtime, "gemini-advice", "token")));
  });

  it("handles version/help/unknown commands cleanly", async () => {
    const embedded = makeEmbedded("9.9.9");
    const version = await quietly(() => runReleaseCli(["--version"], { embedded, binaryPath: process.execPath }));
    assert.equal(version.result, 0);
    assert.equal(version.output.trim(), "9.9.9");

    const help = await quietly(() => runReleaseCli(["--help"], { embedded, binaryPath: process.execPath }));
    assert.equal(help.result, 0);
    assert.match(help.output, /self-contained Gemini advice bridge/);

    const unknown = await quietly(() => runReleaseCli(["bogus"], { embedded, binaryPath: process.execPath }));
    assert.equal(unknown.result, 1);
    assert.match(unknown.output, /unknown command/);
  });
});
