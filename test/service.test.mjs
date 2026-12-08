/**
 * macOS autostart: per-instance LaunchAgent generation, validation, install /
 * uninstall bookkeeping and log rotation.
 *
 * **No launchd is touched.** Every `/bin/launchctl` call goes through the
 * injectable runner below, and macOS's read-only `plutil -lint` is used (when
 * present) to prove the generated XML really parses. A real `service install` is
 * an owner action, documented in README §6.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeDir } from "../src/instance.ts";
import {
  DEFAULT_LOG_MAX_BYTES,
  installService,
  launchAgentSpec,
  logMaxBytes,
  renderLaunchAgentPlist,
  resolveNodeBinary,
  rotateLogIfNeeded,
  serviceLabel,
  servicePaths,
  serviceStatus,
  uninstallService,
  validateLaunchAgentPlist,
} from "../src/service.ts";
import { parseServiceArgs, runServiceCommand } from "../src/service-cli.ts";

const UID = 501;

/** A checkout directory plus an isolated LaunchAgents dir, both in the temp dir. */
function sandbox(prefix = "bridge-service-") {
  const root = normalizeDir(mkdtempSync(join(tmpdir(), prefix)));
  const instanceDir = join(root, "checkout");
  const launchAgentsDir = join(root, "LaunchAgents");
  mkdirSync(instanceDir, { recursive: true });
  mkdirSync(launchAgentsDir, { recursive: true });
  return { root, instanceDir, launchAgentsDir };
}

/** Fake launchctl: records every call and answers from `replies`. */
function fakeLaunchctl(replies = {}) {
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    const key = args.join(" ");
    const reply = replies[key] ?? replies[args[0]];
    if (reply) return typeof reply === "string" ? { ok: false, output: reply } : reply;
    return { ok: true, output: "" };
  };
  return { calls, runner };
}

function optionsFor(box, extra = {}) {
  return {
    instanceDir: box.instanceDir,
    launchAgentsDir: box.launchAgentsDir,
    uid: UID,
    env: {},
    ...extra,
  };
}

test("label is derived from the instance path hash and is symlink-stable", () => {
  const box = sandbox();
  const label = serviceLabel(box.instanceDir);
  assert.match(label, /^com\.suveng\.orca-feishu-bridge\.[0-9a-f]{8}$/);
  assert.equal(label, serviceLabel(box.instanceDir), "deterministic");

  const link = join(box.root, "checkout-link");
  symlinkSync(box.instanceDir, link);
  assert.equal(serviceLabel(link), label, "same checkout through a symlink is the same agent");

  const other = sandbox("bridge-service-other-");
  assert.notEqual(serviceLabel(other.instanceDir), label, "two checkouts never share a label");
});

test("paths put the plist in LaunchAgents, the log in <instance>/logs and load <instance>/.env", () => {
  const box = sandbox();
  const paths = servicePaths(optionsFor(box));
  const label = serviceLabel(box.instanceDir);

  assert.equal(paths.label, label);
  assert.equal(paths.plistPath, join(box.launchAgentsDir, `${label}.plist`));
  assert.equal(paths.logPath, join(box.instanceDir, "logs", "bridge.log"));
  assert.equal(paths.envFile, join(box.instanceDir, ".env"));
  assert.equal(paths.envFileOverride, undefined);

  // BRIDGE_ENV_FILE moves the config file (and the env var that keeps the
  // bridge writing the captured chat id back into the same file).
  const elsewhere = join(box.root, "config", ".env");
  const moved = servicePaths(optionsFor(box, { env: { BRIDGE_ENV_FILE: elsewhere } }));
  assert.equal(moved.envFile, elsewhere);
  assert.equal(moved.envFileOverride, elsewhere);
  const spec = launchAgentSpec(moved, { BRIDGE_ENV_FILE: elsewhere });
  assert.equal(spec.envFile, elsewhere);
  assert.deepEqual(spec.env, { BRIDGE_ENV_FILE: elsewhere });
});

test("the plist runs the same node + entry as npm start, KeepAlive, and logs to bridge.log", () => {
  const box = sandbox();
  const paths = servicePaths(optionsFor(box));
  const spec = launchAgentSpec(paths, {});
  const xml = renderLaunchAgentPlist(spec);

  assert.deepEqual(validateLaunchAgentPlist(xml, spec.label), []);

  const node = resolveNodeBinary({});
  assert.ok(node.startsWith("/"), "node binary is absolute");
  assert.match(xml, new RegExp(`<string>${node.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</string>`));
  assert.match(xml, /<string>--env-file-if-exists=[^<]*\.env<\/string>/);
  assert.match(xml, /<string>\/.*src\/index\.ts<\/string>/);
  assert.match(xml, /<key>WorkingDirectory<\/key>\s*<string>[^<]*<\/string>/);
  assert.match(xml, new RegExp(`<key>WorkingDirectory</key>\\s*<string>${escapeRe(box.instanceDir)}</string>`));
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>\d+<\/integer>/);
  assert.match(xml, new RegExp(`<key>StandardOutPath</key>\\s*<string>${escapeRe(paths.logPath)}</string>`));
  assert.match(xml, new RegExp(`<key>StandardErrorPath</key>\\s*<string>${escapeRe(paths.logPath)}</string>`));
  // A GUI-launched agent gets a short PATH; the orca CLI lives in ~/.pi/agent/bin.
  assert.match(xml, new RegExp(escapeRe(join(homedir(), ".pi", "agent", "bin"))));
  assert.match(xml, /<key>PATH<\/key>/);

  // The real parser has to accept it too (read-only: plutil -lint never loads anything).
  const plistPath = join(box.root, "probe.plist");
  writeFileSync(plistPath, xml);
  const lint = spawnSync("plutil", ["-lint", "-s", plistPath], { encoding: "utf8" });
  if (process.platform === "darwin" && !lint.error) {
    assert.equal(lint.status, 0, `plutil rejected the plist: ${lint.stdout}${lint.stderr}`);
  }
});

test("validation rejects a plist that would not autostart", () => {
  const box = sandbox();
  const spec = launchAgentSpec(servicePaths(optionsFor(box)), {});
  const xml = renderLaunchAgentPlist(spec);

  assert.notDeepEqual(validateLaunchAgentPlist(xml, "com.someone.else"), [], "label mismatch");
  assert.notDeepEqual(validateLaunchAgentPlist(xml.replace("<key>RunAtLoad</key>\n  <true/>", "<key>RunAtLoad</key>\n  <false/>")), []);
  assert.notDeepEqual(validateLaunchAgentPlist(xml.replace("<key>KeepAlive</key>\n  <true/>", "<key>KeepAlive</key>\n  <false/>")), []);
  assert.notDeepEqual(validateLaunchAgentPlist(xml.replace("--env-file-if-exists=", "--no-such-flag=")), []);
  assert.notDeepEqual(validateLaunchAgentPlist(xml.replace("</array>", "")), [], "unbalanced array");
  assert.notDeepEqual(validateLaunchAgentPlist("<plist version=\"1.0\"></plist>"), [], "empty plist");
});

test("install writes the plist, creates logs/, bootstraps once and only kickstarts after that", () => {
  const box = sandbox();
  const launchctl = fakeLaunchctl({ print: "Could not find service" });

  const first = installService(optionsFor(box, { launchctl: launchctl.runner }));
  assert.equal(first.ok, true, first.error);
  assert.equal(first.reloaded, false);
  assert.equal(existsSync(first.plistPath), true);
  assert.equal(existsSync(join(box.instanceDir, "logs")), true);
  assert.equal(readFileSync(first.plistPath, "utf8"), renderLaunchAgentPlist(launchAgentSpec(servicePaths(optionsFor(box)), {})));
  // 0644: launchd reads it, nobody else writes it.
  assert.equal(statSync(first.plistPath).mode & 0o777, 0o644);
  assert.deepEqual(launchctl.calls, [
    ["print", `gui/${UID}/${first.label}`],
    ["bootstrap", `gui/${UID}`, first.plistPath],
  ]);

  // Idempotent: the second install sees it loaded and refreshes instead of failing.
  launchctl.calls.length = 0;
  const second = installService(
    optionsFor(box, { launchctl: fakeLaunchctl({ print: { ok: true, output: "" } }).runner }),
  );
  assert.equal(second.ok, true, second.error);
  assert.equal(second.reloaded, true);
  assert.equal(second.plistPath, first.plistPath);
  assert.doesNotThrow(() => readFileSync(second.plistPath, "utf8"));
});

test("install recovers when launchd says the agent already exists", () => {
  const box = sandbox();
  const launchctl = fakeLaunchctl({
    print: "Could not find service",
    bootstrap: "Bootstrap failed: 5: Input/output error: service already bootstrapped",
  });
  const result = installService(optionsFor(box, { launchctl: launchctl.runner }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.reloaded, true);
  assert.deepEqual(launchctl.calls.map((args) => args[0]), ["print", "bootstrap", "kickstart"]);
});

test("install reports launchctl's own refusal and keeps the plist it wrote", () => {
  const box = sandbox();
  const launchctl = fakeLaunchctl({ print: "not loaded", bootstrap: "Bootstrap failed: 5: Permission denied" });
  const result = installService(optionsFor(box, { launchctl: launchctl.runner }));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Permission denied/);
  assert.equal(existsSync(result.plistPath), true);
});

test("uninstall removes only its own label and leaves another instance alone", () => {
  const mine = sandbox("bridge-mine-");
  const theirs = sandbox("bridge-theirs-");
  const launchctl = fakeLaunchctl({ print: "not loaded" });

  const myAgent = installService(optionsFor(mine, { launchctl: launchctl.runner }));
  // The other instance lives in the same LaunchAgents dir (one machine, one dir).
  const theirAgent = installService(
    optionsFor(theirs, { launchctl: launchctl.runner, launchAgentsDir: mine.launchAgentsDir }),
  );
  assert.equal(myAgent.ok, true);
  assert.equal(theirAgent.ok, true);
  assert.notEqual(myAgent.label, theirAgent.label);

  launchctl.calls.length = 0;
  const removed = uninstallService(
    optionsFor(mine, { launchctl: fakeLaunchctl({ print: "not loaded" }).runner, launchAgentsDir: mine.launchAgentsDir }),
  );
  assert.equal(removed.ok, true, removed.error);
  assert.equal(removed.removed, true);
  assert.equal(removed.label, myAgent.label);
  assert.equal(existsSync(myAgent.plistPath), false);
  assert.equal(existsSync(theirAgent.plistPath), true, "the other checkout's agent must survive");

  // Removing it again is a no-op, not an error.
  const again = uninstallService(
    optionsFor(mine, { launchctl: fakeLaunchctl({ print: "not loaded" }).runner, launchAgentsDir: mine.launchAgentsDir }),
  );
  assert.equal(again.ok, true);
  assert.equal(again.removed, false);
});

test("uninstall calls bootout for its own label only", () => {
  const box = sandbox();
  const label = serviceLabel(box.instanceDir);
  const launchctl = fakeLaunchctl({ print: "not loaded" });
  installService(optionsFor(box, { launchctl: launchctl.runner }));

  launchctl.calls.length = 0;
  uninstallService(optionsFor(box, { launchctl: launchctl.runner }));
  assert.deepEqual(launchctl.calls[0], ["bootout", `gui/${UID}/${label}`]);
  for (const args of launchctl.calls) {
    for (const arg of args) {
      assert.ok(!/someone-else/.test(arg));
    }
  }
});

test("status reports install/loaded state, log size and the exact command line", () => {
  const box = sandbox();
  const notInstalled = fakeLaunchctl({ print: "not loaded" });
  const before = serviceStatus(optionsFor(box, { launchctl: notInstalled.runner }));
  assert.equal(before.installed, false);
  assert.equal(before.loaded, false);
  assert.equal(before.logBytes, 0);
  assert.equal(before.programArguments.length, 3);
  assert.match(before.programArguments[1], /^--env-file-if-exists=.*\.env$/);
  assert.equal(before.workingDirectory, box.instanceDir);

  installService(optionsFor(box, { launchctl: fakeLaunchctl({ print: "not loaded" }).runner }));
  mkdirSync(join(box.instanceDir, "logs"), { recursive: true });
  writeFileSync(join(box.instanceDir, "logs", "bridge.log"), "x".repeat(1234));

  const after = serviceStatus(optionsFor(box, { launchctl: fakeLaunchctl({ print: { ok: true, output: "" } }).runner }));
  assert.equal(after.installed, true);
  assert.equal(after.loaded, true);
  assert.equal(after.logBytes, 1234);
});

test("log rotation is size-based, keeps one generation and truncates in place", () => {
  const box = sandbox();
  const logPath = join(box.instanceDir, "logs", "bridge.log");
  mkdirSync(join(box.instanceDir, "logs"), { recursive: true });

  writeFileSync(logPath, "small\n");
  assert.deepEqual(rotateLogIfNeeded({ logPath, maxBytes: 1024 }), { rotated: false, size: 6 });
  assert.equal(existsSync(`${logPath}.1`), false);

  writeFileSync(logPath, "y".repeat(2048));
  const rotated = rotateLogIfNeeded({ logPath, maxBytes: 1024 });
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.size, 2048);
  assert.equal(rotated.rotatedTo, `${logPath}.1`);
  // Copy-truncate: the previous content is kept whole, the live file is empty on
  // the same inode (launchd's file descriptor stays valid).
  assert.equal(readFileSync(`${logPath}.1`, "utf8").length, 2048);
  assert.equal(statSync(logPath).size, 0);

  // A missing log is not an error and does not create one.
  const missing = join(box.instanceDir, "logs", "nope.log");
  assert.deepEqual(rotateLogIfNeeded({ logPath: missing, maxBytes: 1024 }), { rotated: false, size: 0 });
  assert.equal(existsSync(missing), false);

  // BRIDGE_LOG_MAX_BYTES drives the threshold, with a sane fallback.
  assert.equal(logMaxBytes({}), DEFAULT_LOG_MAX_BYTES);
  assert.equal(logMaxBytes({ BRIDGE_LOG_MAX_BYTES: "2048" }), 2048);
  assert.equal(logMaxBytes({ BRIDGE_LOG_MAX_BYTES: "0" }), DEFAULT_LOG_MAX_BYTES);
  assert.equal(logMaxBytes({ BRIDGE_LOG_MAX_BYTES: "abc" }), DEFAULT_LOG_MAX_BYTES);
});

test("parseServiceArgs: command, --instance and BRIDGE_ENV_FILE resolution", () => {
  const box = sandbox();
  assert.equal(parseServiceArgs([], {}, box.instanceDir).command, "status");
  assert.equal(parseServiceArgs(["install"], {}, box.instanceDir).command, "install");
  assert.equal(parseServiceArgs(["uninstall", "--json"], {}, box.instanceDir).json, true);
  assert.equal(parseServiceArgs(["--instance", box.root], {}, "/tmp").instanceDir, box.root);
  assert.equal(parseServiceArgs([`--instance=${box.root}`], {}, "/tmp").instanceDir, box.root);

  const envDir = join(box.root, "config");
  mkdirSync(envDir, { recursive: true });
  assert.equal(parseServiceArgs([], { BRIDGE_ENV_FILE: join(envDir, ".env") }, "/tmp").instanceDir, normalizeDir(envDir));

  assert.throws(() => parseServiceArgs(["frobnicate"], {}, box.instanceDir), /unknown service command/);
  assert.throws(() => parseServiceArgs(["--nope"], {}, box.instanceDir), /unknown option/);
  assert.throws(() => parseServiceArgs(["install", "--instance"], {}, box.instanceDir), /needs a value/);
  assert.throws(() => parseServiceArgs(["install", "extra"], {}, box.instanceDir), /unexpected argument/);
  assert.equal(parseServiceArgs(["--help"], {}, box.instanceDir).command, "help");
});

test("runServiceCommand prints a usable status/install/uninstall and exits non-zero on refusal", () => {
  const box = sandbox();
  const lines = [];
  const errors = [];
  const io = {
    ...optionsFor(box, { env: {} }),
    stdout: (line) => lines.push(line),
    stderr: (line) => errors.push(line),
  };

  assert.equal(
    runServiceCommand(["status"], { ...io, launchctl: fakeLaunchctl({ print: "not loaded" }).runner }),
    0,
  );
  assert.ok(lines.some((line) => /not installed/.test(line)));
  assert.ok(lines.some((line) => /npm run service -- install/.test(line)));

  lines.length = 0;
  assert.equal(
    runServiceCommand(["install"], { ...io, launchctl: fakeLaunchctl({ print: "not loaded" }).runner }),
    0,
  );
  assert.ok(lines.some((line) => /LaunchAgent installed/.test(line)));

  lines.length = 0;
  const status = runServiceCommand(["status", "--json"], {
    ...io,
    launchctl: fakeLaunchctl({ print: { ok: true, output: "" } }).runner,
  });
  assert.equal(status, 0);
  const parsed = JSON.parse(lines.join("\n"));
  assert.equal(parsed.installed, true);
  assert.equal(parsed.loaded, true);

  assert.equal(
    runServiceCommand(["uninstall"], { ...io, launchctl: fakeLaunchctl({ print: "not loaded" }).runner }),
    0,
  );

  // launchctl refusing is an error the operator has to see.
  const refused = runServiceCommand(["install"], {
    ...io,
    launchctl: fakeLaunchctl({ print: "not loaded", bootstrap: "Bootstrap failed: 5: Permission denied" }).runner,
  });
  assert.equal(refused, 1);
  assert.ok(errors.some((line) => /Permission denied/.test(line)));

  // Bad usage: exit 2 with the usage text, never a stack trace.
  const usage = runServiceCommand(["bogus"], io);
  assert.equal(usage, 2);
  assert.ok(errors.some((line) => /install \| uninstall \| status/.test(line)));
});

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
