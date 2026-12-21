/**
 * Unit tests for scripts/setup.mjs, the one-command installer orchestrator.
 *
 * Each case runs the real CLI inside a throwaway sandbox under /tmp/opencode
 * with HOME and the XDG base directories redirected, and stages into a scratch
 * directory outside the repository. The working repository, its dist/, the
 * developer's home and OpenCode config are never read or written.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SETUP_SCRIPT = path.join(ROOT, "scripts", "setup.mjs");
const MCP_SERVER = path.join(ROOT, "bridge", "mcp-server.mjs");
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const TMP_ROOT = "/tmp/opencode";

function makeSandbox(t) {
  fs.mkdirSync(TMP_ROOT, { recursive: true, mode: 0o755 });
  const base = fs.mkdtempSync(path.join(TMP_ROOT, "setup-test-"));
  const sandbox = {
    base,
    home: path.join(base, "home"),
    config: path.join(base, "config"),
    data: path.join(base, "data"),
    runtime: path.join(base, "runtime"),
    stage: path.join(base, "stage"),
    opencode: path.join(base, "opencode", "opencode.json"),
  };
  for (const directory of [sandbox.home, sandbox.config, sandbox.data, sandbox.runtime, sandbox.stage]) {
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
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runSetup(sandbox, args = [], { env = {} } = {}) {
  return spawnSync(
    process.execPath,
    [SETUP_SCRIPT, "--stage-out", sandbox.stage, ...args],
    {
      cwd: sandbox.base,
      env: envFor(sandbox, env),
      encoding: "utf8",
      timeout: 60_000,
    },
  );
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function modeOf(file) {
  return fs.lstatSync(file).mode & 0o777;
}

function backupFiles(directory, baseName = "opencode.json") {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((entry) => entry.startsWith(`${baseName}.backup-gemini-advice-`))
    .sort();
}

describe("setup", () => {
  it("stages, installs the host, creates OpenCode config and passes doctor", (t) => {
    const sandbox = makeSandbox(t);
    const result = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);

    const stagedManifest = readJson(path.join(sandbox.stage, "chrome", "manifest.json"));
    assert.equal(stagedManifest.manifest_version, 3);
    assert.equal(stagedManifest.version, PACKAGE.version);
    assert.equal(typeof stagedManifest.key, "string");

    const hostManifest = path.join(
      sandbox.config,
      "BraveSoftware",
      "Brave-Origin",
      "NativeMessagingHosts",
      "com.gemini.advice.json",
    );
    assert.ok(fs.existsSync(hostManifest));
    assert.equal(modeOf(path.join(sandbox.runtime, "gemini-advice", "token")), 0o600);

    assert.equal(modeOf(sandbox.opencode), 0o600);
    const config = readJson(sandbox.opencode);
    assert.deepEqual(config.mcp.servers.gemini, {
      type: "local",
      command: [process.execPath, MCP_SERVER],
      cwd: ROOT,
      environment: {
        GEMINI_ADVICE_RUNTIME_DIR: path.join(sandbox.runtime, "gemini-advice"),
      },
      timeout: { execution: 900000 },
      pool: true,
      codemode: true,
    });

    assert.match(result.stdout, /doctor: all checks passed/);
    assert.match(result.stdout, /OpenCode config created:/);
    assert.match(result.stdout, /Setup complete/);
    assert.match(result.stdout, /Bridge socket: not running yet/);
    assert.match(result.stdout, /"servers"\s*:/);
    assert.match(result.stdout, /"cwd"\s*:/);
    assert.ok(!result.stdout.includes("extension connected"));
    assert.ok(result.stdout.includes(path.join(sandbox.stage, "chrome")));
    assert.ok(result.stdout.includes(`--runtime-dir '${path.join(sandbox.runtime, "gemini-advice")}'`));
    assert.equal(backupFiles(path.dirname(sandbox.opencode)).length, 0);

    const token = fs.readFileSync(path.join(sandbox.runtime, "gemini-advice", "token"), "utf8");
    assert.ok(!result.stdout.includes(token));
    assert.ok(!result.stderr.includes(token));
  });

  it("preserves unrelated config entries and is idempotent on a second run", (t) => {
    const sandbox = makeSandbox(t);
    fs.mkdirSync(path.dirname(sandbox.opencode), { recursive: true });
    const original = {
      $schema: "https://opencode.ai/config.json",
      plugins: ["example-plugin"],
      provider: { demo: { apiKey: "not-a-real-secret" } },
      mcp: {
        servers: {
          other: { type: "local", command: ["other-mcp"] },
          gemini: {
            type: "local",
            command: ["old-node", "/tmp/old/bridge/mcp-server.mjs"],
            environment: { EXTRA_FLAG: "keep-me", GEMINI_ADVICE_RUNTIME_DIR: "/old" },
            timeout: { execution: 1800000, extra: true },
            customField: "kept",
          },
        },
      },
    };
    fs.writeFileSync(sandbox.opencode, `${JSON.stringify(original, null, 2)}\n`, { mode: 0o600 });

    const first = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(first.status, 0, `setup failed:\n${first.stdout}\n${first.stderr}`);
    const updated = readJson(sandbox.opencode);
    assert.deepEqual(updated.plugins, original.plugins);
    assert.deepEqual(updated.provider, original.provider);
    assert.deepEqual(updated.mcp.servers.other, original.mcp.servers.other);
    assert.deepEqual(updated.mcp.servers.gemini, {
      type: "local",
      command: [process.execPath, MCP_SERVER],
      cwd: ROOT,
      environment: {
        EXTRA_FLAG: "keep-me",
        GEMINI_ADVICE_RUNTIME_DIR: path.join(sandbox.runtime, "gemini-advice"),
      },
      timeout: { execution: 1800000, extra: true },
      pool: true,
      codemode: true,
      customField: "kept",
    });

    const configDir = path.dirname(sandbox.opencode);
    const backups = backupFiles(configDir);
    assert.equal(backups.length, 1);
    const backupPath = path.join(configDir, backups[0]);
    assert.equal(modeOf(backupPath), 0o600);
    assert.equal(fs.readFileSync(backupPath, "utf8"), `${JSON.stringify(original, null, 2)}\n`);
    assert.match(first.stdout, /OpenCode config updated:/);
    assert.ok(first.stdout.includes(backupPath));

    const afterFirst = fs.readFileSync(sandbox.opencode, "utf8");
    const second = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(second.status, 0, `second setup failed:\n${second.stdout}\n${second.stderr}`);
    assert.equal(fs.readFileSync(sandbox.opencode, "utf8"), afterFirst);
    assert.equal(backupFiles(configDir).length, 1);
    assert.match(second.stdout, /OpenCode config already up to date:/);
    assert.match(second.stdout, /Staged chrome extension:/);
  });

  it("resolves a relative GEMINI_ADVICE_RUNTIME_DIR consistently from a non-repo cwd", (t) => {
    const sandbox = makeSandbox(t);
    const relativeRuntime = path.join("relative-runtime", path.basename(sandbox.base));
    const expectedRuntime = path.join(sandbox.base, relativeRuntime);
    const result = runSetup(sandbox, ["--opencode-config", sandbox.opencode], {
      env: { GEMINI_ADVICE_RUNTIME_DIR: relativeRuntime },
    });
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);
    assert.equal(modeOf(path.join(expectedRuntime, "token")), 0o600);
    assert.ok(!fs.existsSync(path.join(ROOT, relativeRuntime)));
    const config = readJson(sandbox.opencode);
    assert.equal(config.mcp.servers.gemini.environment.GEMINI_ADVICE_RUNTIME_DIR, expectedRuntime);
    assert.ok(result.stdout.includes(`runtime dir: ${expectedRuntime} (0700)`));
  });

  it("supports the experimental Firefox target", (t) => {
    const sandbox = makeSandbox(t);
    const result = runSetup(sandbox, ["--browser", "firefox", "--opencode-config", sandbox.opencode]);
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);
    const staged = readJson(path.join(sandbox.stage, "firefox", "manifest.json"));
    assert.equal(staged.manifest_version, 3);
    assert.equal(staged.version, PACKAGE.version);
    const geckoId = readJson(path.join(ROOT, "manifests", "firefox.json")).browser_specific_settings.gecko.id;
    const hostManifest = readJson(
      path.join(sandbox.home, ".mozilla", "native-messaging-hosts", "com.gemini.advice.json"),
    );
    assert.deepEqual(hostManifest.allowed_extensions, [geckoId]);
    assert.equal(hostManifest.allowed_origins, undefined);
    assert.match(result.stdout, /Firefox \(experimental\)/);
    assert.ok(result.stdout.includes("about:debugging#/runtime/this-firefox"));
    assert.match(result.stdout, /doctor: all checks passed/);
  });

  it("does not report an unprobed stale socket file as connected", (t) => {
    const sandbox = makeSandbox(t);
    const runtimeDir = path.join(sandbox.runtime, "gemini-advice");
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(runtimeDir, 0o700);
    fs.writeFileSync(path.join(runtimeDir, "bridge.sock"), "");
    const result = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Bridge socket path exists but is not a socket/);
    assert.ok(!result.stdout.includes("extension connected"));
  });

  it("uses the XDG default OpenCode path when none is passed", (t) => {
    const sandbox = makeSandbox(t);
    const result = runSetup(sandbox, []);
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);
    const defaultConfig = path.join(sandbox.config, "opencode", "opencode.json");
    const config = readJson(defaultConfig);
    assert.deepEqual(config.mcp.servers.gemini.command, [process.execPath, MCP_SERVER]);
    assert.match(result.stdout, /OpenCode config created:/);
    assert.ok(result.stdout.includes(defaultConfig));
  });

  it("honors OPENCODE_CONFIG when --opencode-config is not passed", (t) => {
    const sandbox = makeSandbox(t);
    const customConfig = path.join(sandbox.base, "custom-opencode.json");
    const result = runSetup(sandbox, [], { env: { OPENCODE_CONFIG: customConfig } });
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);
    assert.ok(fs.existsSync(customConfig));
    assert.ok(!fs.existsSync(path.join(sandbox.config, "opencode", "opencode.json")));
    assert.equal(readJson(customConfig).mcp.servers.gemini.cwd, ROOT);
  });

  it("merges into the legacy top-level mcp shape without losing other servers", (t) => {
    const sandbox = makeSandbox(t);
    fs.mkdirSync(path.dirname(sandbox.opencode), { recursive: true });
    const original = {
      mcp: {
        legacy: { type: "local", command: ["legacy-mcp"] },
      },
    };
    fs.writeFileSync(sandbox.opencode, `${JSON.stringify(original, null, 2)}\n`, { mode: 0o600 });

    const result = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(result.status, 0, `setup failed:\n${result.stdout}\n${result.stderr}`);
    const config = readJson(sandbox.opencode);
    assert.deepEqual(config.mcp.legacy, original.mcp.legacy);
    assert.equal(config.mcp.gemini.type, "local");
    assert.deepEqual(config.mcp.gemini.command, [process.execPath, MCP_SERVER]);
    assert.equal(config.mcp.servers, undefined);
  });

  it("supports --no-opencode, --browser chrome and a custom runtime directory", (t) => {
    const sandbox = makeSandbox(t);
    const customRuntime = path.join(sandbox.base, "custom runtime dir");
    fs.mkdirSync(path.dirname(sandbox.opencode), { recursive: true });
    const untouched = '{\n  "untouched": true\n}\n';
    fs.writeFileSync(sandbox.opencode, untouched, { mode: 0o600 });

    const skipped = runSetup(sandbox, ["--no-opencode", "--browser", "chrome"]);
    assert.equal(skipped.status, 0, `setup failed:\n${skipped.stdout}\n${skipped.stderr}`);
    assert.match(skipped.stdout, /Skipped \(--no-opencode\)/);
    assert.match(skipped.stdout, /"servers"/);
    assert.equal(fs.readFileSync(sandbox.opencode, "utf8"), untouched);
    assert.equal(backupFiles(path.dirname(sandbox.opencode)).length, 0);
    assert.ok(
      fs.existsSync(
        path.join(sandbox.config, "google-chrome", "NativeMessagingHosts", "com.gemini.advice.json"),
      ),
    );
    assert.ok(!fs.existsSync(path.join(sandbox.config, "BraveSoftware")));

    const configured = runSetup(sandbox, [
      "--browser",
      "chrome",
      "--runtime-dir",
      customRuntime,
      "--opencode-config",
      sandbox.opencode,
    ]);
    assert.equal(configured.status, 0, `setup failed:\n${configured.stdout}\n${configured.stderr}`);
    assert.equal(modeOf(path.join(customRuntime, "token")), 0o600);
    assert.equal(modeOf(path.join(sandbox.runtime, "gemini-advice", "token")), 0o600);
    const config = readJson(sandbox.opencode);
    assert.equal(config.untouched, true);
    assert.equal(config.mcp.servers.gemini.environment.GEMINI_ADVICE_RUNTIME_DIR, customRuntime);
    assert.match(configured.stdout, new RegExp(`runtime dir: ${customRuntime.replaceAll("/", "\\/")} \\(0700\\)`));
    assert.ok(configured.stdout.includes(`--runtime-dir '${customRuntime}'`));
    assert.equal(backupFiles(path.dirname(sandbox.opencode)).length, 1);
  });

  it("fails closed on invalid JSON or a symlinked config without modifying it", (t) => {
    const sandbox = makeSandbox(t);
    fs.mkdirSync(path.dirname(sandbox.opencode), { recursive: true });
    const invalid = '{ "mcp": { "servers": ';
    fs.writeFileSync(sandbox.opencode, invalid, { mode: 0o600 });

    const badJson = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(badJson.status, 1);
    assert.match(badJson.stderr, /not valid JSON/);
    assert.equal(fs.readFileSync(sandbox.opencode, "utf8"), invalid);
    assert.equal(backupFiles(path.dirname(sandbox.opencode)).length, 0);
    assert.ok(!fs.existsSync(path.join(sandbox.stage, "chrome")));
    assert.ok(!fs.existsSync(path.join(sandbox.runtime, "gemini-advice", "token")));
    assert.ok(!fs.existsSync(path.join(sandbox.config, "BraveSoftware")));

    fs.rmSync(sandbox.opencode);
    const target = path.join(sandbox.base, "real-opencode.json");
    fs.writeFileSync(target, "{}\n", { mode: 0o600 });
    fs.symlinkSync(target, sandbox.opencode);
    const link = runSetup(sandbox, ["--opencode-config", sandbox.opencode]);
    assert.equal(link.status, 1);
    assert.match(link.stderr, /symlink/i);
    assert.equal(fs.readFileSync(target, "utf8"), "{}\n");
    assert.ok(fs.lstatSync(sandbox.opencode).isSymbolicLink());
    assert.ok(!fs.existsSync(path.join(sandbox.stage, "chrome")));
  });

  it("refuses a symlinked OpenCode config directory before staging", (t) => {
    const sandbox = makeSandbox(t);
    const realDirectory = path.join(sandbox.base, "dotfiles-opencode");
    fs.mkdirSync(realDirectory, { recursive: true, mode: 0o700 });
    fs.symlinkSync(realDirectory, path.join(sandbox.config, "opencode"));
    const configPath = path.join(sandbox.config, "opencode", "opencode.json");
    const result = runSetup(sandbox, ["--opencode-config", configPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /symlink/i);
    assert.ok(!fs.existsSync(path.join(sandbox.stage, "chrome")));
    assert.ok(!fs.existsSync(path.join(sandbox.runtime, "gemini-advice", "token")));
    assert.ok(!fs.existsSync(path.join(sandbox.config, "BraveSoftware")));
  });

  it("validates arguments and prints help without touching the filesystem", (t) => {
    const sandbox = makeSandbox(t);
    const help = spawnSync(process.execPath, [SETUP_SCRIPT, "--help"], {
      cwd: sandbox.base,
      env: envFor(sandbox),
      encoding: "utf8",
    });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: npm run setup/);

    const conflict = runSetup(sandbox, ["--no-opencode", "--opencode-config", sandbox.opencode]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /cannot be combined/);

    const badBrowser = runSetup(sandbox, ["--browser", "netscape"]);
    assert.equal(badBrowser.status, 1);
    assert.match(badBrowser.stderr, /unknown browser/);

    const unknown = runSetup(sandbox, ["--bogus"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown argument/);
    assert.ok(!fs.existsSync(path.join(sandbox.stage, "chrome")));
    assert.ok(!fs.existsSync(sandbox.opencode));
  });
});
