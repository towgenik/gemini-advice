/**
 * Unit tests for bridge/install.mjs, the native messaging host installer.
 *
 * Every case runs the real CLI as a child process inside a throwaway sandbox
 * under /tmp/opencode with HOME and the XDG base directories redirected, so
 * the developer's real home, config, data and runtime directories are never
 * read or written. No browser is launched and no network is used.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INSTALL_SCRIPT = path.join(ROOT, "bridge", "install.mjs");
const CHROME_MANIFEST = path.join(ROOT, "manifests", "chrome.json");
const FIREFOX_MANIFEST = path.join(ROOT, "manifests", "firefox.json");
const TMP_ROOT = "/tmp/opencode";
const HOST_NAME = "com.gemini.advice";

const CHROMIUM_HOST_DIRS = {
  brave: ["BraveSoftware", "Brave-Origin", "NativeMessagingHosts"],
  chrome: ["google-chrome", "NativeMessagingHosts"],
};

// --- sandbox helpers -------------------------------------------------------

function makeSandbox(t) {
  fs.mkdirSync(TMP_ROOT, { recursive: true, mode: 0o755 });
  const base = fs.mkdtempSync(path.join(TMP_ROOT, "test107-"));
  const sandbox = {
    base,
    home: path.join(base, "home"),
    config: path.join(base, "config"),
    data: path.join(base, "data"),
    runtime: path.join(base, "runtime"),
  };
  for (const directory of [sandbox.home, sandbox.config, sandbox.data, sandbox.runtime]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return sandbox;
}

function envFor(sandbox, overrides = {}) {
  const env = {
    HOME: sandbox.home,
    XDG_CONFIG_HOME: sandbox.config,
    XDG_DATA_HOME: sandbox.data,
    XDG_RUNTIME_DIR: sandbox.runtime,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function runCli(sandbox, args, { env = {} } = {}) {
  return spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    cwd: sandbox.base,
    env: envFor(sandbox, env),
    encoding: "utf8",
    timeout: 60_000,
  });
}

function layoutFor(sandbox, { browser = "brave", hostName = HOST_NAME, runtimeDir } = {}) {
  const resolvedRuntime = runtimeDir ?? path.join(sandbox.runtime, "gemini-advice");
  const dataDir = path.join(sandbox.data, "gemini-advice");
  const manifestDir =
    browser === "firefox"
      ? path.join(sandbox.home, ".mozilla", "native-messaging-hosts")
      : path.join(sandbox.config, ...CHROMIUM_HOST_DIRS[browser]);
  return {
    runtimeDir: resolvedRuntime,
    tokenPath: path.join(resolvedRuntime, "token"),
    dataDir,
    launcherPath: path.join(dataDir, "launch-host.sh"),
    manifestDir,
    manifestPath: path.join(manifestDir, `${hostName}.json`),
  };
}

function modeOf(target) {
  return fs.lstatSync(target).mode & 0o777;
}

function readJson(target) {
  return JSON.parse(fs.readFileSync(target, "utf8"));
}

function snapshotFile(target) {
  const stats = fs.lstatSync(target, { bigint: true });
  return { ino: stats.ino, mtimeNs: stats.mtimeNs, content: fs.readFileSync(target) };
}

/** Chromium's id_util algorithm, computed independently of install.mjs. */
function extensionIdFromManifest() {
  const manifest = readJson(CHROME_MANIFEST);
  const digest = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest();
  let id = "";
  for (let index = 0; index < 16; index += 1) {
    id += String.fromCharCode(97 + (digest[index] >> 4));
    id += String.fromCharCode(97 + (digest[index] & 0x0f));
  }
  return id;
}

function installOk(sandbox, args = [], options = {}) {
  const result = runCli(sandbox, ["install", ...args], options);
  assert.equal(result.status, 0, `install failed:\n${result.stderr}`);
  return result;
}

function doctorOk(sandbox, args = [], options = {}) {
  const result = runCli(sandbox, ["doctor", ...args], options);
  assert.equal(result.status, 0, `doctor failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /doctor: all checks passed/);
  return result;
}

function doctorFails(sandbox, args = [], options = {}) {
  const result = runCli(sandbox, ["doctor", ...args], options);
  assert.equal(result.status, 1, `doctor unexpectedly passed:\n${result.stdout}`);
  return result;
}

// --- install ---------------------------------------------------------------

describe("installer: install", () => {
  it("writes the host manifest, launcher and token with owner-only modes", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    const expectedId = extensionIdFromManifest();

    const result = installOk(sandbox);

    for (const file of [layout.manifestPath, layout.launcherPath, layout.tokenPath]) {
      assert.ok(fs.lstatSync(file).isFile(), `${file} should be a regular file`);
    }

    // 0700 directories, 0600 token, 0755 launcher, 0644 manifest.
    assert.equal(modeOf(layout.runtimeDir), 0o700);
    assert.equal(modeOf(layout.dataDir), 0o700);
    assert.equal(modeOf(layout.manifestDir), 0o700);
    assert.equal(modeOf(layout.tokenPath), 0o600);
    assert.equal(modeOf(layout.launcherPath), 0o755);
    assert.equal(modeOf(layout.manifestPath), 0o644);

    const token = fs.readFileSync(layout.tokenPath, "utf8");
    assert.match(token, /^[0-9a-f]{64}$/);

    const manifest = readJson(layout.manifestPath);
    assert.equal(manifest.name, HOST_NAME);
    assert.equal(manifest.type, "stdio");
    assert.equal(manifest.path, layout.launcherPath);
    assert.equal(typeof manifest.description, "string");
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${expectedId}/`]);
    assert.equal(manifest.allowed_extensions, undefined);

    const launcher = fs.readFileSync(layout.launcherPath, "utf8");
    assert.ok(launcher.startsWith("#!/bin/sh\n"));
    assert.match(launcher, /Managed by gemini-advice bridge\/install\.mjs/);
    assert.ok(launcher.includes(`GEMINI_ADVICE_RUNTIME_DIR='${layout.runtimeDir}'`));
    assert.ok(launcher.includes(process.execPath));

    assert.match(result.stdout, /installed for Brave Origin/);
    assert.ok(result.stdout.includes(layout.manifestPath));
    assert.ok(result.stdout.includes(layout.tokenPath));

    // The token is a secret: the report may name its path, never its value.
    assert.ok(!result.stdout.includes(token));
    assert.ok(!result.stderr.includes(token));
  });

  it("installs into the configured browser's native messaging directory", (t) => {
    const chromeSandbox = makeSandbox(t);
    const chromeLayout = layoutFor(chromeSandbox, { browser: "chrome" });
    installOk(chromeSandbox, ["--browser", "chrome"]);
    assert.ok(fs.existsSync(chromeLayout.manifestPath));
    assert.ok(!fs.existsSync(path.join(chromeSandbox.config, "BraveSoftware")));
    doctorOk(chromeSandbox, ["--browser", "chrome"]);

    const firefoxSandbox = makeSandbox(t);
    const firefoxLayout = layoutFor(firefoxSandbox, { browser: "firefox" });
    const firefoxResult = installOk(firefoxSandbox, ["--browser", "firefox"]);
    const manifest = readJson(firefoxLayout.manifestPath);
    const geckoId = readJson(FIREFOX_MANIFEST).browser_specific_settings.gecko.id;
    assert.deepEqual(manifest.allowed_extensions, [geckoId]);
    assert.equal(manifest.allowed_origins, undefined);
    assert.match(firefoxResult.stdout, /Firefox \(experimental\)/);
    assert.ok(firefoxResult.stdout.includes(geckoId));
    doctorOk(firefoxSandbox, ["--browser", "firefox"]);
  });

  it("falls back to a run directory under the data directory without XDG_RUNTIME_DIR", (t) => {
    const sandbox = makeSandbox(t);
    const runtimeDir = path.join(sandbox.data, "gemini-advice", "run");
    const layout = layoutFor(sandbox, { runtimeDir });
    const options = { env: { XDG_RUNTIME_DIR: undefined } };

    installOk(sandbox, [], options);
    assert.equal(modeOf(runtimeDir), 0o700);
    assert.match(fs.readFileSync(layout.tokenPath, "utf8"), /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(layout.launcherPath));
    doctorOk(sandbox, [], options);
  });

  it("honors --runtime-dir, --host-name and --extension-id", (t) => {
    const sandbox = makeSandbox(t);
    const runtimeDir = path.join(sandbox.base, "custom-runtime");
    const hostName = "com.example.custom-host";
    const extensionId = "b".repeat(32);
    const args = [
      "--runtime-dir",
      runtimeDir,
      "--host-name",
      hostName,
      "--extension-id",
      extensionId,
    ];
    const layout = layoutFor(sandbox, { hostName, runtimeDir });

    const result = installOk(sandbox, args);
    assert.equal(modeOf(runtimeDir), 0o700);
    assert.ok(fs.existsSync(layout.tokenPath));

    const manifest = readJson(layout.manifestPath);
    assert.equal(manifest.name, hostName);
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extensionId}/`]);
    assert.ok(result.stdout.includes(extensionId));
    assert.ok(result.stdout.includes(runtimeDir));
    doctorOk(sandbox, args);
  });

  it("refuses a non-empty runtime directory with the wrong mode", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    const foreign = path.join(layout.runtimeDir, "foreign.txt");
    fs.mkdirSync(layout.runtimeDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(layout.runtimeDir, 0o755);
    fs.writeFileSync(foreign, "keep me\n");

    const result = runCli(sandbox, ["install"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /has mode 0755, expected 0700/);
    assert.equal(modeOf(layout.runtimeDir), 0o755);
    assert.equal(fs.readFileSync(foreign, "utf8"), "keep me\n");

    // An empty directory is tightened instead of rejected.
    fs.rmSync(foreign);
    installOk(sandbox);
    assert.equal(modeOf(layout.runtimeDir), 0o700);
    doctorOk(sandbox);
  });
});

// --- idempotency -----------------------------------------------------------

describe("installer: idempotency", () => {
  it("reinstall leaves the token, launcher and manifest untouched", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    const targets = {
      token: layout.tokenPath,
      launcher: layout.launcherPath,
      manifest: layout.manifestPath,
    };
    const before = Object.fromEntries(
      Object.entries(targets).map(([name, file]) => [name, snapshotFile(file)]),
    );

    const second = installOk(sandbox);

    for (const [name, file] of Object.entries(targets)) {
      const after = snapshotFile(file);
      assert.equal(after.ino, before[name].ino, `${name} was replaced`);
      assert.equal(after.mtimeNs, before[name].mtimeNs, `${name} mtime changed`);
      assert.deepEqual(after.content, before[name].content, `${name} content changed`);
    }

    assert.ok(second.stdout.includes(`${layout.manifestPath} (unchanged)`));
    assert.ok(second.stdout.includes(`${layout.launcherPath} (unchanged, mode 0755)`));
    assert.ok(second.stdout.includes(`${layout.tokenPath} (mode 0600, preserved)`));
  });
});

// --- doctor ----------------------------------------------------------------

describe("installer: doctor", () => {
  it("reports missing files before install and passes afterwards", (t) => {
    const sandbox = makeSandbox(t);

    const before = doctorFails(sandbox);
    assert.match(before.stdout, /runtime dir is missing/);
    assert.match(before.stdout, /token file is missing/);
    assert.match(before.stdout, /launcher is missing/);
    assert.match(before.stdout, /host manifest is missing/);
    assert.match(before.stdout, /doctor found \d+ issues/);

    installOk(sandbox);
    doctorOk(sandbox);
  });

  it("detects a token with the wrong mode and reinstall repairs it", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);
    const token = fs.readFileSync(layout.tokenPath, "utf8");

    fs.chmodSync(layout.tokenPath, 0o644);
    const broken = doctorFails(sandbox);
    assert.match(broken.stdout, /token file mode is 0644, expected 0600/);

    installOk(sandbox);
    assert.equal(modeOf(layout.tokenPath), 0o600);
    assert.equal(fs.readFileSync(layout.tokenPath, "utf8"), token);
    doctorOk(sandbox);
  });

  it("detects a corrupt token and reinstall regenerates it", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    fs.writeFileSync(layout.tokenPath, "not-a-real-token");
    const broken = doctorFails(sandbox);
    assert.match(broken.stdout, /token file does not hold 32 random bytes as hex/);

    installOk(sandbox);
    const repaired = fs.readFileSync(layout.tokenPath, "utf8");
    assert.match(repaired, /^[0-9a-f]{64}$/);
    assert.notEqual(repaired, "not-a-real-token");
    assert.equal(modeOf(layout.tokenPath), 0o600);
    doctorOk(sandbox);
  });

  it("detects a tampered host manifest and reinstall restores it", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    fs.writeFileSync(layout.manifestPath, "{ this is not json\n");
    let broken = doctorFails(sandbox);
    assert.match(broken.stdout, /host manifest is not valid JSON/);

    installOk(sandbox);
    doctorOk(sandbox);

    // Valid JSON with the wrong origin is still an issue.
    const manifest = readJson(layout.manifestPath);
    manifest.allowed_origins = [`chrome-extension://${"a".repeat(32)}/`];
    fs.writeFileSync(layout.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    broken = doctorFails(sandbox);
    assert.match(broken.stdout, /allowed_origins/);

    installOk(sandbox);
    assert.deepEqual(readJson(layout.manifestPath).allowed_origins, [
      `chrome-extension://${extensionIdFromManifest()}/`,
    ]);
    doctorOk(sandbox);
  });

  it("detects a tampered launcher and reinstall restores it", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    fs.chmodSync(layout.launcherPath, 0o644);
    let broken = doctorFails(sandbox);
    assert.match(broken.stdout, /launcher is not executable \(mode 0644\)/);

    installOk(sandbox);
    assert.equal(modeOf(layout.launcherPath), 0o755);
    doctorOk(sandbox);

    fs.writeFileSync(layout.launcherPath, "#!/bin/sh\nexit 0\n");
    broken = doctorFails(sandbox);
    assert.match(broken.stdout, /launcher is not managed by this installer/);

    installOk(sandbox);
    assert.match(fs.readFileSync(layout.launcherPath, "utf8"), /Managed by gemini-advice/);
    doctorOk(sandbox);
  });

  it("detects a runtime directory with the wrong mode and reinstall repairs it", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    fs.chmodSync(layout.runtimeDir, 0o755);
    const broken = doctorFails(sandbox);
    assert.match(broken.stdout, /runtime dir mode is 0755, expected 0700/);

    installOk(sandbox);
    assert.equal(modeOf(layout.runtimeDir), 0o700);
    doctorOk(sandbox);
  });
});

// --- uninstall -------------------------------------------------------------

describe("installer: uninstall", () => {
  it("is a no-op when nothing is installed", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);

    const result = runCli(sandbox, ["uninstall"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /not installed for Brave Origin; nothing to remove/);
    assert.ok(!fs.existsSync(layout.runtimeDir));
    assert.ok(!fs.existsSync(layout.dataDir));
    assert.ok(!fs.existsSync(layout.manifestDir));
  });

  it("removes only installer-owned files and keeps unrelated ones", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    const runtimeSentinel = path.join(layout.runtimeDir, "keep-me.txt");
    const dataSentinel = path.join(layout.dataDir, "keep-me-too.txt");
    fs.writeFileSync(runtimeSentinel, "sentinel\n");
    fs.writeFileSync(dataSentinel, "sentinel\n");

    const first = runCli(sandbox, ["uninstall"]);
    assert.equal(first.status, 0);
    assert.ok(!fs.existsSync(layout.tokenPath));
    assert.ok(!fs.existsSync(layout.launcherPath));
    assert.ok(!fs.existsSync(layout.manifestPath));
    assert.ok(fs.existsSync(runtimeSentinel));
    assert.ok(fs.existsSync(dataSentinel));
    assert.ok(fs.existsSync(layout.runtimeDir));
    assert.ok(fs.existsSync(layout.dataDir));
    assert.match(first.stdout, /removed: .*token/);
    assert.match(first.stdout, /kept: runtime directory is not empty/);
    assert.match(first.stdout, /kept: data directory is not empty/);

    fs.rmSync(runtimeSentinel);
    fs.rmSync(dataSentinel);

    const second = runCli(sandbox, ["uninstall"]);
    assert.equal(second.status, 0);
    assert.ok(!fs.existsSync(layout.runtimeDir));
    assert.ok(!fs.existsSync(layout.dataDir));
    assert.match(second.stdout, /removed: .*runtime.*\(empty directory\)/);
    assert.match(second.stdout, /removed: .*data.*\(empty directory\)/);
  });

  it("keeps a host manifest and launcher it did not create", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);

    const foreignManifest = { name: HOST_NAME, path: "/not/the/launcher", type: "stdio" };
    const foreignLauncher = "#!/bin/sh\necho foreign\n";
    fs.writeFileSync(layout.manifestPath, `${JSON.stringify(foreignManifest)}\n`);
    fs.writeFileSync(layout.launcherPath, foreignLauncher);

    const result = runCli(sandbox, ["uninstall"]);
    assert.equal(result.status, 0);
    assert.deepEqual(readJson(layout.manifestPath), foreignManifest);
    assert.equal(fs.readFileSync(layout.launcherPath, "utf8"), foreignLauncher);
    assert.ok(!fs.existsSync(layout.tokenPath));
    assert.match(result.stdout, /kept: host manifest was not created by this installer/);
    assert.match(result.stdout, /kept: launcher was not created by this installer/);
  });
});

// --- argument validation ---------------------------------------------------

describe("installer: argument validation", () => {
  it("rejects invalid values before touching the filesystem", (t) => {
    const sandbox = makeSandbox(t);
    const cases = [
      { args: ["install", "--extension-id", "abc"], error: /invalid extension ID/ },
      { args: ["install", "--extension-id", "a".repeat(31)], error: /invalid extension ID/ },
      { args: ["install", "--extension-id", "A".repeat(32)], error: /invalid extension ID/ },
      { args: ["install", "--browser", "netscape"], error: /unknown browser/ },
      { args: ["install", "--host-name", "Bad Host"], error: /invalid host name/ },
      { args: ["install", "--host-name", "../escape"], error: /invalid host name/ },
      { args: ["install", "--host-name", "a..b"], error: /invalid host name/ },
    ];
    for (const { args, error } of cases) {
      const result = runCli(sandbox, args);
      assert.equal(result.status, 1, `expected ${args.join(" ")} to fail`);
      assert.match(result.stderr, error);
    }
    assert.deepEqual(fs.readdirSync(sandbox.config), []);
    assert.deepEqual(fs.readdirSync(sandbox.data), []);
    assert.deepEqual(fs.readdirSync(sandbox.runtime), []);
  });

  it("rejects malformed command lines", (t) => {
    const sandbox = makeSandbox(t);
    const cases = [
      { args: [], error: /missing command/ },
      { args: ["frobnicate"], error: /unknown command/ },
      { args: ["install", "--extension-id"], error: /requires a value/ },
      { args: ["install", "--extension-id", ""], error: /requires a value/ },
      { args: ["install", "--bogus"], error: /unknown option/ },
      { args: ["install", "extra"], error: /unexpected argument/ },
      { args: ["doctor", "--rotate-token"], error: /only valid with install/ },
      {
        args: ["install", "--extension-id", "a".repeat(32), "--extension-id", "b".repeat(32)],
        error: /may only be given once/,
      },
    ];
    for (const { args, error } of cases) {
      const result = runCli(sandbox, args);
      assert.equal(result.status, 1, `expected ${JSON.stringify(args)} to fail`);
      assert.match(result.stderr, error);
    }
    assert.deepEqual(fs.readdirSync(sandbox.config), []);
  });

  it("prints usage for --help", (t) => {
    const sandbox = makeSandbox(t);
    const result = runCli(sandbox, ["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Usage: node bridge\/install\.mjs/);
    assert.match(result.stdout, /print-id/);
    assert.deepEqual(fs.readdirSync(sandbox.config), []);
  });
});

// --- print-id --------------------------------------------------------------

describe("installer: print-id", () => {
  it("prints the ID derived from manifests/chrome.json without touching disk", (t) => {
    const sandbox = makeSandbox(t);
    const expected = extensionIdFromManifest();

    const result = runCli(sandbox, ["print-id"]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `${expected}\n`);
    assert.match(expected, /^[a-p]{32}$/);
    assert.deepEqual(fs.readdirSync(sandbox.config), []);
    assert.deepEqual(fs.readdirSync(sandbox.data), []);
    assert.deepEqual(fs.readdirSync(sandbox.runtime), []);
  });

  it("honors an explicit --extension-id", (t) => {
    const sandbox = makeSandbox(t);
    const extensionId = "p".repeat(32);
    const result = runCli(sandbox, ["print-id", "--extension-id", extensionId]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `${extensionId}\n`);
  });
});

// --- symlink safety --------------------------------------------------------

describe("installer: symlink safety", () => {
  it("refuses a symlinked runtime directory", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    const target = path.join(sandbox.base, "runtime-target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, layout.runtimeDir);

    const result = runCli(sandbox, ["install"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to use a symlink as the runtime directory/);
    assert.deepEqual(fs.readdirSync(target), []);
  });

  it("refuses a symlinked token", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);
    const target = path.join(sandbox.base, "real-token");
    fs.renameSync(layout.tokenPath, target);
    fs.symlinkSync(target, layout.tokenPath);

    const result = runCli(sandbox, ["install"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to use a symlink for the token file/);
  });

  it("refuses a symlinked launcher", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);
    const target = path.join(sandbox.base, "real-launcher");
    fs.renameSync(layout.launcherPath, target);
    fs.symlinkSync(target, layout.launcherPath);

    const result = runCli(sandbox, ["install"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to use a symlink for the launcher/);
  });

  it("refuses a symlinked host manifest", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    installOk(sandbox);
    const target = path.join(sandbox.base, "real-manifest.json");
    fs.renameSync(layout.manifestPath, target);
    fs.symlinkSync(target, layout.manifestPath);

    const result = runCli(sandbox, ["install"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to use a symlink for the host manifest/);
  });

  it("refuses a symlinked managed directory and rolls back", (t) => {
    const sandbox = makeSandbox(t);
    const layout = layoutFor(sandbox);
    const target = path.join(sandbox.base, "data-target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, layout.dataDir);

    const result = runCli(sandbox, ["install"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to use a symlink as a managed directory/);
    assert.deepEqual(fs.readdirSync(target), []);
    assert.ok(!fs.existsSync(layout.runtimeDir), "runtime directory should be rolled back");
  });
});
