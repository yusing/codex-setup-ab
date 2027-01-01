import { CODEX_MODELS, MIN_PIDS_LIMIT, REASONING_EFFORTS, type ArmSettings, type RunState } from "./types";
import { validateMekugiFlags, usesMekugi } from "./mekugi";
import { isValidProfileName } from "./profiles";

const fields = new Set(["provider", "profile", "model", "reasoning_effort", "cpus", "memory", "pids_limit", "timeout_seconds", "auto_compact_limit", "parallel_work", "mekugi_flags", "skills"]);

export function parseArmSettings(
  value: unknown, keys: string[], origin?: "retained",
): Record<string, ArmSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Arm settings must be an object keyed by arm");
  return Object.fromEntries(Object.entries(value).map(([arm, settings]) => {
    if (!keys.includes(arm) || !settings || typeof settings !== "object" || Array.isArray(settings)
      || Object.keys(settings).some(key => !fields.has(key))) throw new Error(`Invalid settings for arm ${arm}`);
    const s = settings as Record<string, unknown>;
    if (s.provider !== undefined && s.provider !== "agy" && s.provider !== "gemini-web") throw new Error(`Unsupported provider for ${arm}`);
    if (s.profile !== undefined && !isValidProfileName(s.profile)) throw new Error(`Invalid profile for ${arm}`);
    if (s.model !== undefined && (typeof s.model !== "string" || !s.model.trim() || /[\0\r\n]/.test(s.model))) throw new Error(`Unsupported model for ${arm}`);
    if (s.reasoning_effort !== undefined && !REASONING_EFFORTS.some(value => value === s.reasoning_effort)) throw new Error(`Invalid reasoning effort for ${arm}`);
    if (s.cpus !== undefined && (typeof s.cpus !== "string" || !Number.isFinite(Number(s.cpus)) || Number(s.cpus) <= 0)) throw new Error(`Invalid CPU limit for ${arm}`);
    if (s.memory !== undefined && (typeof s.memory !== "string" || !/^[1-9]\d*(?:[bkmg])?$/i.test(s.memory))) throw new Error(`Invalid memory limit for ${arm}`);
    if (s.pids_limit !== undefined && (typeof s.pids_limit !== "number" || !Number.isSafeInteger(s.pids_limit) || s.pids_limit < MIN_PIDS_LIMIT)) throw new Error(`Invalid PID limit for ${arm}`);
    for (const key of ["timeout_seconds", "auto_compact_limit"]) if (s[key] !== undefined && (typeof s[key] !== "number" || !Number.isSafeInteger(s[key]) || Number(s[key]) < 1)) throw new Error(`Invalid ${key} for ${arm}`);
    if (s.parallel_work !== undefined && typeof s.parallel_work !== "boolean") throw new Error(`Invalid parallel work setting for ${arm}`);
    if (s.mekugi_flags !== undefined) validateMekugiFlags(s.mekugi_flags, origin);
    if (s.skills !== undefined && (!s.skills || typeof s.skills !== "object" || Array.isArray(s.skills)
      || Object.entries(s.skills).some(([name, enabled]) => !name.trim() || typeof enabled !== "boolean"))) throw new Error(`Invalid skills for ${arm}`);
    return [arm, s as ArmSettings];
  }));
}

export function validateArmSettings(
  state: Pick<RunState, "arms" | "comparison" | "execution" | "arm_settings" | "runaway_guard" | "mekugi_flags"> & { protected_runtime?: unknown },
  origin?: "retained",
): void {
  const settings = parseArmSettings(
    state.arm_settings ?? {}, Object.keys(state.arms), origin,
  );
  const knownModels = new Set<string>(CODEX_MODELS.map(item => item.id));
  for (const arm of Object.keys(state.arms)) {
    const value = settings[arm] ?? {};
    const profile = value.profile ?? state.execution.profile;
    if (value.provider) {
      if (!usesMekugi(state, arm)) throw new Error(`${value.provider} requires the Mekugi launcher in ${arm}`);
      if (profile) throw new Error(`${value.provider} cannot use a Codex profile in ${arm}`);
      if (!value.model || value.provider === "gemini-web" && !/^(0|[1-9]\d*)$/.test(value.model)) {
        throw new Error(`Specify a ${value.provider === "gemini-web" ? "numeric Gemini Web mode" : "model ID"} for ${arm}`);
      }
      if (state.protected_runtime || state.runaway_guard?.max_total_tokens) {
        throw new Error(`${value.provider} cannot enforce --protect-mekugi or --max-total-tokens in ${arm}`);
      }
      if (value.provider === "agy" && state.runaway_guard?.repeated_error_limit) {
        throw new Error(`AGY can't enforce --stuck-loop-limit in ${arm}: ACP does not report command error signatures`);
      }
      if (value.reasoning_effort || value.mekugi_flags?.length || state.mekugi_flags?.length || state.comparison === "duplicate-output") {
        throw new Error(`${value.provider} does not use Codex reasoning effort or headless Mekugi flags in ${arm}`);
      }
    } else if (value.model && !profile && !knownModels.has(value.model)) {
      throw new Error(`Unsupported model for ${arm}`);
    }
    const model = value.model ?? state.execution.model;
    const effort = value.reasoning_effort ?? state.execution.reasoning_effort;
    if (!value.provider && model === "gpt-6.3-astra" && (effort === "none" || effort === "minimal")) {
      throw new Error(model + " does not support " + effort + " reasoning in " + arm);
    }
    if (value.mekugi_flags?.length && !usesMekugi(state, arm)) throw new Error(`Mekugi flags require the Mekugi launcher in ${arm}`);
    if (state.comparison === "duplicate-output" && value.mekugi_flags?.some(flag => /^--deduplicate-output(?:=|$)/.test(flag))) throw new Error("The duplicate-output comparison owns its treatment flag");
  }
}

/** Legacy controls are defaults; explicit arm settings belong only to that candidate. */
export function armRuntime(state: RunState, arm: string): RunState {
  const s = state.arm_settings?.[arm];
  if (!s) return state;
  return { ...state,
    execution: {
      ...state.execution,
      ...(s.provider ? { provider: s.provider } : {}),
      model: s.model ?? state.execution.model,
      reasoning_effort: s.reasoning_effort ?? state.execution.reasoning_effort,
      ...(s.profile !== undefined ? { profile: s.profile } : {}),
    },
    resource_limits: {
      cpus: s.cpus ?? state.resource_limits.cpus,
      memory: s.memory ?? state.resource_limits.memory,
      ...(s.pids_limit !== undefined || state.resource_limits.pids_limit !== undefined
        ? { pids_limit: s.pids_limit ?? state.resource_limits.pids_limit }
        : {}),
    },
    timeout_seconds: s.timeout_seconds ?? state.timeout_seconds,
    auto_compact_limit: s.auto_compact_limit ?? state.auto_compact_limit,
  };
}

export function parallelWorkTask(task: string): string {
  return task + "\n\n## Parallel work\n\nUse delegates for independent work in parallel. Keep coupled work together and avoid overlapping edits. Give delegates the relevant requirements and context; each owns implementation and focused validation. Coordinate dependencies, integrate results, and validate the complete result.\n";
}
