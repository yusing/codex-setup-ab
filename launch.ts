import { parseArmSettings, validateArmSettings } from "./arm-settings";
import { parseArmImports } from "./control";
import { evaluationPlan } from "./evaluation";
import { readState, writeState } from "./state";
import { compositionKeys, parseArmConfigurations } from "./arms";
import { CODEX_MODELS, DEFAULT_CODEX_MODEL, REASONING_EFFORTS } from "./types";
import { isValidProfileName } from "./profiles";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { exec, checked } from "./process";
import { parseImageCodex, prepare, probeImageCodex, type PrepareOptions } from "./prepare";
import { runBenchmark } from "./workflow";
import { prepareTrials, runTrials } from "./trials";
import { validateMekugiFlags } from "./mekugi";
import { parseEgressAllowlist, parseNetworkPolicyMode } from "./egress-proxy";
import type { CliOptions } from "./cli-options";

const FULL_IMAGE = "codex-ab:0.1.0";
const LEAN_IMAGE = "codex-ab:lean";
const RUST_IMAGE = "codex-ab:rust";
const MEKUGI_SOURCE_TASK = "mekugi-source-tools";
const LEAN_TASKS = new Set([
  "nvm-download-no-eval", "flask-ipv6-server-name", "sqlite-utils-history",
  "express-transfer-encoding",
]);

export const COMPARISONS = [
  { id: "custom", title: "Custom composition", a: "First setup", b: "Additional setups", description: "Compare two or more Codex or Mekugi setups with Stock guidance or a committed revision." },
  { id: "setup-commits", title: "Setup commit versus setup commit", a: "Setup commit A", b: "Setup commit B", description: "Compare two configuration revisions with the same launcher and pinned runtime binaries." },
  { id: "stock-current", title: "Minimal versus current setup", a: "Codex · minimal setup", b: "Codex · current setup", description: "Measure the complete instruction and tool setup." },
  { id: "same-setup", title: "Current Codex versus Mekugi", a: "Codex · current setup", b: "Mekugi · current setup", description: "Keep guidance fixed; change the launcher." },
  { id: "stock-mekugi", title: "Minimal Codex versus minimal Mekugi", a: "Codex · minimal setup", b: "Mekugi · minimal setup", description: "Isolate the launcher with minimal guidance." },
  { id: "duplicate-output", title: "Duplicate output off versus on", a: "Mekugi · projection off", b: "Mekugi · projection on", description: "Keep the current setup and compare output projection." },
  { id: "codex-mekugi-grok", title: "Mekugi versus Grok CLI", a: "Mekugi · Grok", b: "Grok CLI", description: "Compare launchers on the fixed Grok model." },
];

function mekugiSource(): string {
  return process.env.CODEX_AB_MEKUGI_SOURCE ?? join(homedir(), "projects/mekugi");
}

export function taskCatalog() {
  const userRoot = homedir();
  return [
    { id: "nvm-download-no-eval", title: "NVM download arguments", source: process.env.CODEX_AB_SOURCE_DIR ?? join("/var/tmp", "codex-ab-nvm-source"), timeout: 1800, effort: "medium", pack: "tasks/nvm-download-no-eval/manifest.json", repository: "https://github.com/nvm-sh/nvm.git" },
    { id: "skills-mgr-agent-cli", title: "Skills manager repository-to-agent workflow", source: process.env.CODEX_AB_SKILLS_MGR_SOURCE ?? join(userRoot, "projects/skills-mgr"), timeout: 7200, effort: "xhigh", pack: "tasks/skills-mgr-agent-cli/manifest.json" },
    { id: "skills-mgr-remote-uninstall", title: "Skills manager remote uninstall", source: process.env.CODEX_AB_SKILLS_MGR_SOURCE ?? join(userRoot, "projects/skills-mgr"), timeout: 7200, effort: "xhigh", pack: "tasks/skills-mgr-remote-uninstall/manifest.json" },
    { id: "skills-mgr-get-short-circuit", title: "Skills manager fast conditional acquisition", source: process.env.CODEX_AB_SKILLS_MGR_SOURCE ?? join(userRoot, "projects/skills-mgr"), timeout: 7200, effort: "xhigh", pack: "tasks/skills-mgr-get-short-circuit/manifest.json" },
    { id: MEKUGI_SOURCE_TASK, title: "Mekugi native source tools", source: mekugiSource(), timeout: 3600, effort: "xhigh", pack: "tasks/mekugi-source-tools/manifest.json" },
    { id: "sqlite-utils-history", title: "sqlite-utils multi-commit upgrade", source: process.env.CODEX_AB_SQLITE_UTILS_SOURCE ?? join("/var/tmp", "codex-ab-sqlite-utils-source"), timeout: 3300, effort: "xhigh", pack: "tasks/sqlite-utils-history/manifest.json",
      repository: "https://github.com/simonw/sqlite-utils.git", compactLimit: 200000, preset: "stock-mekugi" },
    ...["gin-context-copy", "flask-ipv6-server-name", "express-transfer-encoding"].map(id => ({ id, title: id === "gin-context-copy" ? "Gin context copy" : id === "flask-ipv6-server-name" ? "Flask IPv6 server name" : "Express transfer encoding", source: join(userRoot, "projects", id.split("-")[0]!), timeout: 1800, effort: "medium", pack: `tasks/${id}/manifest.json` })),
    { id: "custom", title: "Custom task or portable pack", source: "", timeout: 1800, effort: "medium", pack: "" },
  ];
}
export function launchDefaults(): CliOptions {
  return {
    preset: "stock-current", task: "nvm-download-no-eval", model: DEFAULT_CODEX_MODEL, count: "1", order: "concurrent",
    "current-home": homedir(), image: process.env.CODEX_AB_IMAGE ?? "",
    "docker-bin": process.env.CODEX_AB_DOCKER_BIN ?? "docker",
    "mekugi-source": mekugiSource(),
    "mekugi-bin": process.env.CODEX_AB_MEKUGI_BIN ?? join(homedir(), "go/bin/mekugi"),
    "grok-bin": process.env.CODEX_AB_GROK_BIN ?? join(homedir(), ".grok/bin/grok"),
    "auth-file": process.env.CODEX_AB_AUTH_FILE ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
    "grok-auth-file": process.env.CODEX_AB_GROK_AUTH_FILE ?? join(homedir(), ".grok/auth.json"),
  };
}
const stringOption = (o: CliOptions, key: string, fallback = ""): string => typeof o[key] === "string" ? o[key] as string : fallback;
function positive(value: string, label: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`${label} must be a positive integer`);
  return Number(value);
}
export function launchConfiguration(input: CliOptions): { prepare: PrepareOptions; count: number; order: "concurrent" | "alternating"; docker: string; auth: string; grokAuth: string; prepareOnly: boolean; importArms?: import("./types").ArmImport[]; evaluation: import("./types").EvaluationPlan } {
  const defaults = taskCatalog().find(task => task.id === input.task);
  const taskDefaults: CliOptions = defaults?.preset && !input.preset && !input.comparison
    ? { preset: defaults.preset } : {};
  const o: CliOptions = { ...launchDefaults(), ...taskDefaults, ...input };
  const task = taskCatalog().find(task => task.id === o.task);
  if (!task) throw new Error("Choose a supported task");
  const preset = stringOption(o, "comparison", stringOption(o, "preset"));
  const comparison = preset === "current-vs-current-mekugi" ? "same-setup" : preset;
  if (!COMPARISONS.some(item => item.id === comparison)) throw new Error("Choose a supported comparison");
  if (o["current-launcher"] && !["codex", "mekugi"].includes(String(o["current-launcher"]))) throw new Error("Current launcher must be codex or mekugi");
  if (o["journal-compaction"] !== undefined) throw new Error("Journal compaction is no longer supported");
  const flags = validateMekugiFlags(o["mekugi-flags"] ? JSON.parse(stringOption(o, "mekugi-flags")) : []);
  const count = positive(stringOption(o, "count", "1"), "Repeat count");
  const order = stringOption(o, "order", "concurrent");
  if (order !== "concurrent" && order !== "alternating") throw new Error("Order must be concurrent or alternating");
  const codexProfile = o["codex-profile"] !== undefined ? stringOption(o, "codex-profile").trim() : undefined;
  if (codexProfile !== undefined) {
    if (!isValidProfileName(codexProfile)) throw new Error("Codex profile name must contain only letters, digits, underscores, or hyphens");
    if (comparison === "codex-mekugi-grok") throw new Error("codex-mekugi-grok does not accept a Codex profile");
  }
  const model = comparison === "codex-mekugi-grok" ? "grok:grok-4.7" : stringOption(o, "model", DEFAULT_CODEX_MODEL);
  if (comparison !== "codex-mekugi-grok" && !codexProfile && !CODEX_MODELS.some(item => item.id === model)) throw new Error(`Model must be ${CODEX_MODELS.map(item => item.id).join(", ")}`);
  if (codexProfile && (!model.trim() || /[\0\r\n]/.test(model))) throw new Error("Invalid model name");
  const effort = stringOption(o, "reasoning-effort", comparison === "codex-mekugi-grok" ? "high" : task.effort);
  if (!REASONING_EFFORTS.some(value => value === effort)) throw new Error(`Choose reasoning effort: ${REASONING_EFFORTS.join(", ")}`);
  // Apply the same Codex context limit to both minimal launcher arms.
  const limitText = o["auto-compact-limit"] ?? (comparison === "stock-mekugi" && task.compactLimit ? String(task.compactLimit) : undefined);
  const limit = limitText === undefined ? undefined : positive(String(limitText), "Compaction token limit");
  if (limit !== undefined && comparison !== "stock-mekugi") throw new Error("A compaction token limit applies only to stock-mekugi");
  const customArms = comparison === "custom" ? parseArmConfigurations(JSON.parse(stringOption(o, "arms", "[]"))) : undefined;
  if (comparison !== "custom" && o.arms !== undefined) throw new Error("--arms requires the custom comparison");
  const importArms = o["import-arms"] ? parseArmImports(JSON.parse(stringOption(o, "import-arms"))) : undefined;
  const evaluation = evaluationPlan(o["evaluation-mode"], o["evaluation-baselines"] ? JSON.parse(stringOption(o, "evaluation-baselines")) : undefined, importArms, compositionKeys(customArms?.length ?? 2));
  if (importArms) {
    const keys = compositionKeys(customArms?.length ?? 2);
    if (count !== 1) throw new Error("Historical arm imports require count 1");
    if (importArms.some(item => !keys.includes(item.target_arm)) || importArms.length >= keys.length) throw new Error("Imports must select existing slots and leave at least one fresh arm");
  }
  const mekugi = customArms ? customArms.some(arm => arm.launcher === "mekugi") : !["stock-current", "setup-commits"].includes(comparison) || o["current-launcher"] === "mekugi" || Boolean(o["mekugi-build"]);
  if (task.id === MEKUGI_SOURCE_TASK && mekugi) throw new Error("Mekugi comparisons require a task outside Mekugi; choose another task");
  if (["stock-mekugi", "codex-mekugi-grok"].includes(comparison) && o["review-treatment"]) throw new Error("This comparison does not accept a reviewer overlay");
  if (o["protect-mekugi"] && (!mekugi || ["stock-mekugi", "codex-mekugi-grok", "duplicate-output"].includes(comparison))) throw new Error("Protected runtime requires current-setup Mekugi or same-setup");
  if (comparison === "duplicate-output" && flags.some(flag => flag === "--deduplicate-output" || flag.startsWith("--deduplicate-output="))) throw new Error("The paired feature comparison owns its treatment flag and requires Mekugi Codex routing");
  if (o["mekugi-build"] && (input["mekugi-bin"] || input["mekugi-source"])) throw new Error("A captured Mekugi build owns its source and executable");
  const setupACommit = stringOption(o, "setup-a-commit").trim();
  const setupBCommit = stringOption(o, "setup-b-commit").trim();
  if (comparison === "setup-commits" ? !setupACommit || !setupBCommit : Boolean(setupACommit || setupBCommit)) throw new Error("Choose both setup commits only for setup-commits");
  if (["setup-commits", "custom"].includes(comparison) && (o["review-treatment"] || o["protect-mekugi"])) throw new Error("Setup commits cannot use reviewer overlays or asymmetric protected runtime");
  const source = stringOption(o, "source", task.source);
  if (!source.trim()) throw new Error("Source checkout is required");
  const custom = task.id === "custom";
  const pack = stringOption(o, "task-pack", task.pack);
  let defaultImage = FULL_IMAGE;
  if (pack === task.pack && !o["protect-mekugi"]) {
    if (task.id === MEKUGI_SOURCE_TASK) defaultImage = RUST_IMAGE;
    else if (LEAN_TASKS.has(task.id)) defaultImage = LEAN_IMAGE;
  }
  const image = stringOption(o, "image").trim() || defaultImage;
  if (custom && !pack && ["base", "forbidden", "task-file", "criteria"].some(key => !stringOption(o, key))) throw new Error("A custom task needs a pack, or base, forbidden commit, task file, and criteria file");
  if (pack && ["base", "forbidden", "task-file", "criteria", "profile"].some(key => o[key] !== undefined)) throw new Error("A task pack owns its profile, commits, prompt, and criteria");
  const cpus = stringOption(o, "cpus", "2");
  if (!Number.isFinite(Number(cpus)) || Number(cpus) <= 0) throw new Error("CPU limit must be positive");
  const memory = stringOption(o, "memory", "4g");
  if (!/^[1-9]\d*(?:[bkmg])?$/i.test(memory)) throw new Error("Memory limit must be positive, for example 4g");
  const pidsLimit = o["pids-limit"] === undefined ? undefined : Number(stringOption(o, "pids-limit"));
  if (pidsLimit !== undefined && (!Number.isSafeInteger(pidsLimit) || pidsLimit < 16)) throw new Error("--pids-limit must be an integer >= 16");
  const maxTurns = o["max-turns"] === undefined ? undefined : positive(stringOption(o, "max-turns"), "--max-turns");
  const maxTotalTokens = o["max-total-tokens"] === undefined ? undefined : positive(stringOption(o, "max-total-tokens"), "--max-total-tokens");
  const stuckLoopLimit = o["stuck-loop-limit"] === undefined ? undefined : Number(stringOption(o, "stuck-loop-limit"));
  if (stuckLoopLimit !== undefined && (!Number.isSafeInteger(stuckLoopLimit) || stuckLoopLimit < 0)) throw new Error("--stuck-loop-limit must be a non-negative integer");
  const runawayGuard: import("./types").RunawayGuardConfig | undefined = (maxTurns !== undefined || maxTotalTokens !== undefined || (stuckLoopLimit !== undefined && stuckLoopLimit > 0))
    ? { ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}), ...(maxTotalTokens !== undefined ? { max_total_tokens: maxTotalTokens } : {}), ...(stuckLoopLimit !== undefined && stuckLoopLimit > 0 ? { repeated_error_limit: stuckLoopLimit } : {}) }
    : undefined;
  const profile = stringOption(o, "profile", "task");
  if (!["mekugi", "task", "skills-mgr-bundle", "godoxy-icons"].includes(profile)) throw new Error("Unknown task profile");
  const armSettings = o["arm-settings"] ? parseArmSettings(JSON.parse(stringOption(o, "arm-settings")), compositionKeys(customArms?.length ?? 2)) : undefined;
  validateArmSettings({ comparison: comparison as PrepareOptions["comparison"], execution: { model, reasoning_effort: effort, service_tier: "default", current_launcher: mekugi ? "mekugi" : "codex", ...(codexProfile ? { profile: codexProfile } : {}) } as import("./types").RunState["execution"],
    arms: Object.fromEntries(compositionKeys(customArms?.length ?? 2).map((key, index) => [key, { repository: "", home_template: "", launcher: customArms?.[index]?.launcher }])), arm_settings: armSettings });
  return {
    prepare: {
      armSettings,
      arms: customArms,
      setupACommit: setupACommit || undefined, setupBCommit: setupBCommit || undefined,
      comparison: comparison as PrepareOptions["comparison"], codexProfile, model: model as PrepareOptions["model"], reasoningEffort: effort as PrepareOptions["reasoningEffort"],
      parallelWork: o["parallel-work"] === true,
      source: source.trim() ? resolve(source) : "", profile: profile as PrepareOptions["profile"],
      baseCommit: stringOption(o, "base"),
      forbiddenCommit: stringOption(o, "forbidden"),
      taskPath: pack ? "" : resolve(stringOption(o, "task-file")),
      criteriaPath: pack ? undefined : resolve(stringOption(o, "criteria")),
      taskPackPath: pack ? resolve(pack) : undefined,
      currentHome: resolve(stringOption(o, "current-home")), runtimeHome: o["runtime-home"] ? resolve(stringOption(o, "runtime-home")) : undefined, image, cpus, memory,
      pidsLimit, timeoutSeconds: positive(stringOption(o, "timeout", String(task.timeout)), "Timeout"), runawayGuard, autoCompactLimit: limit,
      dockerBin: stringOption(o, "docker-bin"), bunBinary: stringOption(o, "bun-bin") || undefined,
      currentLauncher: mekugi ? comparison === "codex-mekugi-grok" ? "grok" : "mekugi" : "codex",
      mekugiSource: mekugi && !o["mekugi-build"] ? stringOption(o, "mekugi-source") : undefined,
      mekugiBinary: mekugi && !o["mekugi-build"] ? stringOption(o, "mekugi-bin") : undefined,
      mekugiBuild: stringOption(o, "mekugi-build") || undefined, mekugiFlags: mekugi ? flags : [],
      grokBinary: comparison === "codex-mekugi-grok" ? stringOption(o, "grok-bin") : undefined,
      protectMekugi: o["protect-mekugi"] === true, reviewTreatment: stringOption(o, "review-treatment") || undefined,
      networkPolicy: o["network-policy"] ? parseNetworkPolicyMode(stringOption(o, "network-policy")) : undefined,
      egressAllowlist: o["egress-allowlist"] ? parseEgressAllowlist(stringOption(o, "egress-allowlist")) : undefined,
      outputParent: stringOption(o, "output-parent") || undefined,
    },
    count, order, importArms, evaluation, docker: stringOption(o, "docker-bin"), auth: stringOption(o, "auth-file"), grokAuth: stringOption(o, "grok-auth-file"), prepareOnly: o["prepare-only"] === true,
  };
}

export async function ensureLaunchImage(options: {
  image: string; docker: string; signal?: AbortSignal;
}, progress: (message: string) => void) {
  const inspectImage = () => exec([options.docker, "image", "inspect", "--format", "{{.Id}}",
    options.image], { signal: options.signal });
  async function checkImage(imageId: string) {
    const probe = await probeImageCodex(options.docker, imageId,
      { forLaunch: true, signal: options.signal });
    options.signal?.throwIfAborted();
    if (!probe.timedOut) {
      switch (probe.exitCode) {
        case 0: return parseImageCodex(imageId, probe.stdout);
        case 9: return `operator identity is ${probe.stdout.trim()}`;
        case 10: return "container Bun is missing or cannot run through PATH";
        case 11: return "container Git lacks --no-lazy-fetch support";
        case 12: return "container Git HTTPS transport is missing";
        case 13: return "container Codex or its Code Mode companion is missing or cannot run";
      }
    }
    const detail = probe.timedOut ? "probe timed out" : probe.stderr.trim() || `probe exited ${probe.exitCode}`;
    throw new Error(`Cannot verify container runtime tools: ${detail}`);
  }
  const inspect = await inspectImage();
  options.signal?.throwIfAborted();
  if (inspect.exitCode !== 0 && !/No such image|not found/i.test(inspect.stderr)) {
    throw new Error(`Cannot inspect Docker image: ${inspect.stderr.trim()}`);
  }
  const image = inspect.exitCode === 0 ? await checkImage(inspect.stdout.trim()) : "missing image";
  if (typeof image !== "string") {
    progress("Image operator, Codex, Bun, and Git are available");
    return image;
  }
  progress(`Building image ${options.image} (${image})`);
  // Inherit streams so the workbench receives build progress, not a silent buffered build.
  const target = options.image === LEAN_IMAGE ? ["--target", "lean"]
    : options.image === RUST_IMAGE ? ["--target", "rust"] : [];
  const child = Bun.spawn([options.docker, "build", ...target, "-t", options.image, "."],
    { stdout: "inherit", stderr: "inherit" });
  const cancel = () => child.kill("SIGTERM");
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try { if (await child.exited !== 0) throw new Error("Image build failed; see build output"); }
  finally { options.signal?.removeEventListener("abort", cancel); }
  const built = await inspectImage();
  if (built.exitCode !== 0) {
    throw new Error(`Cannot verify built Docker image: ${built.stderr.trim()}`);
  }
  const qualified = await checkImage(built.stdout.trim());
  if (typeof qualified === "string") throw new Error(`Built image is not usable: ${qualified}`);
  return qualified;
}
export async function runLaunch(o: CliOptions): Promise<string> {
  const config = launchConfiguration(o);
  if (!config.prepareOnly && o["confirm-paid-inference"] !== true) throw new Error("launch starts paid inference; pass --confirm-paid-inference or --prepare-only");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel); process.on("SIGTERM", cancel);
  const progress = (message: string) => process.stderr.write(`[launch] ${message}\n`);
  try {
    const task = taskCatalog().find(item => item.id === (o.task ?? launchDefaults().task));
    if (task?.repository && !await Bun.file(join(config.prepare.source, ".git/HEAD")).exists()) {
      let exists = true;
      try { await stat(config.prepare.source); } catch { exists = false; }
      if (exists) await checked(["git", "-C", config.prepare.source, "rev-parse", "--git-dir"], { signal: controller.signal });
      else { progress(`Cloning ${task.title} source to ${config.prepare.source}`); await checked(["git", "clone", task.repository, config.prepare.source], { signal: controller.signal }); }
    }
    progress("Checking container image");
    const imageCodex = await ensureLaunchImage({ image: config.prepare.image, docker: config.docker,
      signal: controller.signal }, progress);
    controller.signal.throwIfAborted();
    progress("Preparing isolated workspaces");
    let directory = await prepare({ ...config.prepare, imageCodex });
    if (config.importArms) {
      const state = await readState(directory);
      state.planned_imports = config.importArms;
      state.evaluation = config.evaluation;
      await writeState(directory, state);
    }
    process.stdout.write(`${directory}\n`);
    controller.signal.throwIfAborted();
    if (config.count > 1) {
      progress(`Preparing ${config.count} fresh trial pairs`);
      directory = await prepareTrials({ runDir: directory, count: config.count, schedule: config.order, dockerBin: config.docker, outputParent: config.prepare.outputParent });
      process.stdout.write(`${directory}\n`);
    }
    controller.signal.throwIfAborted();
    if (!config.prepareOnly) {
      progress("Starting preflight, agents, grading, and reporting");
      if (config.count > 1) await runTrials({ directory, authFile: config.auth, grokAuthFile: config.grokAuth, dockerBin: config.docker, signal: controller.signal });
      else await runBenchmark({ runDir: directory, importArms: config.importArms, authFile: config.auth, grokAuthFile: config.grokAuth, dockerBin: config.docker, signal: controller.signal });
    }
    controller.signal.throwIfAborted();
    return directory;
  } finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
