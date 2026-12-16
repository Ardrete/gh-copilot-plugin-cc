/**
 * Model and reasoning-effort settings.
 *
 * Precedence for each call, highest first:
 *   1. --model / --effort flag
 *   2. COPILOT_MODEL / COPILOT_EFFORT environment variables
 *   3. stored default, set with `/copilot:setup --model <m> --effort <e>`
 *   4. built-in: model "auto"; effort is the command's own default (or Copilot's)
 *
 * The stop-time review gate has its own pair (COPILOT_GATE_MODEL / COPILOT_GATE_EFFORT,
 * stored gateModel / gateEffort). Its model falls back to the general model; its effort
 * defaults to "low" so a long-reasoning default does not slow down every stop.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BUILTIN_MODEL = "auto";
export const GATE_DEFAULT_EFFORT = "low";
export const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);

// Global, not per workspace: worktrees would otherwise each need their own default.
export function resolveSettingsFile() {
  const dir = process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), "copilot-companion");
  return path.join(dir, "settings.json");
}

export function readStoredSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveSettingsFile(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Merge `patch` into the stored settings; a null value removes that key. */
export function writeStoredSettings(patch) {
  const next = { ...readStoredSettings(), ...patch };
  for (const key of Object.keys(next)) {
    if (next[key] == null) {
      delete next[key];
    }
  }
  const file = resolveSettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function clean(value) {
  return String(value ?? "").trim() || null;
}

// An invalid value from env or the stored file is ignored with a warning, so one typo cannot break every command.
function validEffort(value, origin) {
  const effort = clean(value)?.toLowerCase() ?? null;
  if (effort && !VALID_REASONING_EFFORTS.has(effort)) {
    process.stderr.write(`[copilot] Ignoring invalid effort "${value}" from ${origin}.\n`);
    return null;
  }
  return effort;
}

// Copilot rejects any --effort for the "auto" model ("does not support reasoning effort
// configuration"), so a built-in default must not be sent with it. An effort the user chose
// explicitly (flag, env, stored) is still sent and fails loudly.
function dropDefaultEffortForAuto(model, effort) {
  const isDefault = effort.source === "command default" || effort.source === "gate default";
  return model.value === "auto" && isDefault ? { value: null, source: "Copilot default (auto ignores effort)" } : effort;
}

const first = (candidates, fallback) => candidates.find(([value]) => value) ?? fallback;

/**
 * @returns {{ model: { value: string, source: string }, effort: { value: string|null, source: string } }}
 */
export function resolveSettings({ flagModel, flagEffort, defaultEffort = null } = {}) {
  const stored = readStoredSettings();

  const [modelValue, modelSource] = first(
    [
      [clean(flagModel), "flag"],
      [clean(process.env.COPILOT_MODEL), "env COPILOT_MODEL"],
      [clean(stored.model), "stored default"]
    ],
    [BUILTIN_MODEL, "built-in"]
  );
  const [effortValue, effortSource] = first(
    [
      [validEffort(flagEffort, "flag"), "flag"],
      [validEffort(process.env.COPILOT_EFFORT, "env COPILOT_EFFORT"), "env COPILOT_EFFORT"],
      [validEffort(stored.effort, "stored default"), "stored default"],
      [validEffort(defaultEffort, "command default"), "command default"]
    ],
    [null, "Copilot default"]
  );

  const model = { value: modelValue, source: modelSource };
  return { model, effort: dropDefaultEffortForAuto(model, { value: effortValue, source: effortSource }) };
}

/** Model and effort for the stop-time review gate; same shape as resolveSettings. */
export function resolveGateSettings() {
  const stored = readStoredSettings();
  const general = resolveSettings();

  const [modelValue, modelSource] = first(
    [
      [clean(process.env.COPILOT_GATE_MODEL), "env COPILOT_GATE_MODEL"],
      [clean(stored.gateModel), "stored gate default"]
    ],
    [general.model.value, general.model.source]
  );
  const [effortValue, effortSource] = first(
    [
      [validEffort(process.env.COPILOT_GATE_EFFORT, "env COPILOT_GATE_EFFORT"), "env COPILOT_GATE_EFFORT"],
      [validEffort(stored.gateEffort, "stored gate default"), "stored gate default"]
    ],
    [GATE_DEFAULT_EFFORT, "gate default"]
  );

  const model = { value: modelValue, source: modelSource };
  return { model, effort: dropDefaultEffortForAuto(model, { value: effortValue, source: effortSource }) };
}
