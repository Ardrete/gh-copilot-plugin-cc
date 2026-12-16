import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCopilot } from "./fake-copilot-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { resolveStateDir } from "../plugins/copilot/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "copilot");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "copilot-companion.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");

test("setup reports ready when fake copilot is installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCopilot(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.copilot.available, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.match(payload.auth.detail, /test-user/);
  assert.equal(payload.sessionRuntime.mode, "direct");
});

test("review renders output from the fake copilot CLI", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reviewed uncommitted changes/);
  assert.match(result.stdout, /No material issues found/);
});

test("review accepts the quoted raw argument style for built-in base-branch review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir, "base-branch-review");
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--base main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reviewed changes against main/);
  assert.match(result.stdout, /No material issues found/);
});

test("adversarial review renders structured findings", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("task returns the task_complete summary when autopilot leaves the message text empty", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir, "autopilot-task");
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "task", "--json", "stop gate prompt"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).rawOutput, /^ALLOW: no repository changes\.$/);
});

test("task prefers the message text over a generic task_complete summary", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir, "autopilot-task-text");
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "task", "--json", "stop gate prompt"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).rawOutput, /^ALLOW: no repository changes\.$/);
});

test("the stop gate finds the ALLOW verdict even after a narration message", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir, "autopilot-narration");
  initGitRepo(repo);
  const env = buildEnv(binDir);

  const task = run("node", [SCRIPT, "task", "--json", "stop gate prompt"], { cwd: repo, env });
  assert.match(JSON.parse(task.stdout).rawOutput, /I will look at the diff first\.\n\nALLOW: no repository changes\./);

  assert.equal(run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const stop = run("node", [STOP_HOOK], { cwd: repo, env, input: JSON.stringify({ cwd: repo }) });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout, "", "narration before ALLOW must not block the stop");
});

// Runs a Copilot command and returns the --model / --effort the fake CLI received.
function settingsHarness() {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const { statePath } = installFakeCopilot(binDir, "review-ok");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
  const base = buildEnv(binDir);
  const argValue = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  return {
    repo,
    setup: (args, env = {}) => run("node", [SCRIPT, "setup", "--json", ...args], { cwd: repo, env: { ...base, ...env } }),
    call: (command, args = [], env = {}) => {
      const result = run("node", [SCRIPT, command, ...args], { cwd: repo, env: { ...base, ...env } });
      const { args: seen } = JSON.parse(fs.readFileSync(statePath, "utf8"));
      return { result, model: argValue(seen, "--model"), effort: argValue(seen, "--effort") };
    }
  };
}

test("model and effort resolve flag > env > stored default > built-in", () => {
  const h = settingsHarness();

  assert.deepEqual(
    (({ model, effort }) => ({ model, effort }))(h.call("ask", ["q"])),
    { model: "auto", effort: null }
  );

  const setup = h.setup(["--model", "stored-m", "--effort", "low"]);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).settings.model.source, "stored default");
  assert.deepEqual(
    (({ model, effort }) => ({ model, effort }))(h.call("ask", ["q"])),
    { model: "stored-m", effort: "low" }
  );

  const env = { COPILOT_MODEL: "env-m", COPILOT_EFFORT: "medium" };
  assert.deepEqual(
    (({ model, effort }) => ({ model, effort }))(h.call("ask", ["q"], env)),
    { model: "env-m", effort: "medium" }
  );
  assert.deepEqual(
    (({ model, effort }) => ({ model, effort }))(h.call("ask", ["--model", "flag-m", "--effort", "high", "q"], env)),
    { model: "flag-m", effort: "high" }
  );
});

test("a stored default overrides a command's built-in effort, and clearing restores it", () => {
  const h = settingsHarness();

  h.setup(["--model", "stored-m"]);
  assert.equal(h.call("review").effort, "medium");
  h.setup(["--effort", "xhigh"]);
  assert.equal(h.call("review").effort, "xhigh");
  h.setup(["--clear-effort"]);
  assert.equal(h.call("review").effort, "medium");
});

test("the auto model gets no built-in default effort, since Copilot rejects it, but an explicit one is kept", () => {
  const h = settingsHarness();

  assert.equal(h.call("review").effort, null);
  assert.equal(h.call("review", ["--effort", "high"]).effort, "high");
  assert.equal(JSON.parse(h.setup([]).stdout).gateSettings.effort.value, null);
});

test("an invalid effort from env is ignored with a warning, and from setup or a flag is rejected", () => {
  const h = settingsHarness();

  const ignored = h.call("ask", ["q"], { COPILOT_EFFORT: "bogus" });
  assert.equal(ignored.effort, null);
  assert.match(ignored.result.stderr, /Ignoring invalid effort "bogus" from env COPILOT_EFFORT/);

  assert.notEqual(h.setup(["--effort", "bogus"]).status, 0);
  assert.notEqual(h.setup(["--model", "m", "--clear-model"]).status, 0);
  assert.notEqual(h.call("ask", ["--effort", "bogus", "q"]).result.status, 0);
});

test("the stop gate uses its own model and effort, defaulting to the general model and low effort", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const { statePath } = installFakeCopilot(binDir, "autopilot-task");
  initGitRepo(repo);
  const env = buildEnv(binDir);
  delete env.COPILOT_GATE_MODEL;
  delete env.COPILOT_GATE_EFFORT;
  const setup = (args) => run("node", [SCRIPT, "setup", "--json", ...args], { cwd: repo, env });
  const stop = (extraEnv = {}) => {
    const result = run("node", [STOP_HOOK], { cwd: repo, env: { ...env, ...extraEnv }, input: JSON.stringify({ cwd: repo }) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "", "an ALLOW answer must not block the stop");
    const { args } = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { model: args[args.indexOf("--model") + 1], effort: args[args.indexOf("--effort") + 1] };
  };

  assert.equal(setup(["--enable-review-gate", "--model", "general-m", "--effort", "xhigh"]).status, 0);
  assert.deepEqual(stop(), { model: "general-m", effort: "low" });

  const stored = setup(["--gate-model", "gate-m", "--gate-effort", "medium"]);
  assert.equal(stored.status, 0, stored.stderr);
  assert.equal(JSON.parse(stored.stdout).gateSettings.model.source, "stored gate default");
  assert.deepEqual(stop(), { model: "gate-m", effort: "medium" });
  assert.deepEqual(stop({ COPILOT_GATE_MODEL: "env-gate-m", COPILOT_GATE_EFFORT: "high" }), {
    model: "env-gate-m",
    effort: "high"
  });

  assert.notEqual(setup(["--gate-effort", "bogus"]).status, 0);
  assert.notEqual(setup(["--gate-model", "m", "--clear-gate-model"]).status, 0);
  assert.equal(setup(["--clear-gate-model", "--clear-gate-effort"]).status, 0);
  assert.deepEqual(stop(), { model: "general-m", effort: "low" });
});

test("task runs and returns output from the fake copilot CLI", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir, "task-ok");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--write", "fix the bug"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Task completed successfully/);
});

test("status shows no jobs when none have been recorded", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No jobs recorded yet/);
});

test("status shows a completed job after a review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  // Run a review first
  run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  const result = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Latest finished/);
  assert.match(result.stdout, /review/i);
});

test("cancel errors when no active jobs exist", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCopilot(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "cancel"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No active Copilot jobs to cancel/);
});
