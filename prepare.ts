import { parallelWorkTask, parseArmSettings, validateArmSettings } from "./arm-settings";
import { validateSkillSelection } from "./setup-skills";
import { compositionKeys, parseArmConfigurations } from "./arms";
import { CODEX_MODELS, DEFAULT_CODEX_MODEL, REASONING_EFFORTS, armNames } from "./types";
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checked, exec } from "./process";
import { readToolStoreManifest, recordToolStore, verifySnapshotIdentities, type SnapshotFile, type ToolStoreManifest } from "./snapshot";
import { ISOLATION_SCRIPTS } from "./isolation";
import { readMekugiBuild } from "./provenance";
import { loadTaskPack, snapshotUpstreamReference } from "./task-pack";
import { validateCriteria } from "./semantic";
import type { BenchmarkModel } from "./types";
import { isPairedMekugiComparison, validateMekugiFlags } from "./mekugi";
import { snapshotMekugiRuntime, verifyMekugiRuntime } from "./mekugi-runtime";
import { MEKUGI_EXPORT_SCRIPTS, MEKUGI_ISOLATION_SCRIPTS } from "./support/mekugi";
import { sha256, writeState } from "./state";
import { DEFAULT_PIDS_LIMIT, MIN_PIDS_LIMIT, type RunState, type BenchmarkProfile, type CodexLauncher, type ReasoningEffort, type JudgeReport, type RunawayGuardConfig, type NetworkPolicyMode } from "./types";
import { normalizeRunawayGuardConfig } from "./runaway-guard";
import { homedir } from "node:os";
import { buildNetworkPolicy } from "./egress-proxy";
import { isValidProfileName, profileEndpointInfo, resolveCodexProfile } from "./profiles";

export interface PrepareOptions {
  armSettings?: Record<string, import("./types").ArmSettings>;
  arms?: import("./types").ArmConfiguration[];
  comparison?: import("./types").Comparison;
  setupACommit?: string;
  setupBCommit?: string;
  autoCompactLimit?: number;
  model?: BenchmarkModel;
  grokBinary?: string;
  protectMekugi?: boolean;
  mekugiBuild?: string;
  mekugiSource?: string;
  mekugiFlags?: string[];
  profile?: BenchmarkProfile;
  codexProfile?: string;
  codexHome?: string;
  reasoningEffort?: ReasoningEffort;
  parallelWork?: boolean;
  source: string;
  baseCommit: string;
  forbiddenCommit: string;
  taskPath: string;
  taskPackPath?: string;
  criteriaPath?: string;
  outputParent?: string;
  reviewTreatment?: string;
  currentHome: string;
  runtimeHome?: string;
  image: string;
  imageCodex?: ReturnType<typeof parseImageCodex>;
  dockerBin?: string;
  cpus: string;
  memory: string;
  pidsLimit?: number;
  timeoutSeconds: number;
  runawayGuard?: RunawayGuardConfig;
  currentLauncher?: CodexLauncher;
  mekugiBinary?: string;
  bunBinary?: string;
  networkPolicy?: NetworkPolicyMode;
  egressAllowlist?: string[];
}

function progress(message: string): void { process.stderr.write(`[prepare] ${message}\n`); }
const TOOL_SETUP_PATHS = [".local/bin/mise", ".config/mise", ".local/share/mise/migrations"];

const CODEX_PATH = "/usr/local/bin/codex";
const CODE_MODE_HOST_PATH = "/usr/local/bin/codex-code-mode-host";

export function probeImageCodex(docker: string, imageId: string,
  options: { forLaunch?: boolean; signal?: AbortSignal } = {}) {
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error("Invalid Docker image ID");
  return exec([docker, "run", "--rm", "--network", "none", imageId, "sh", "-ec", `
    ${options.forLaunch ? `
    uid=$(id -u)
    gid=$(id -g)
    if [ "$uid:$gid" != 1000:1000 ]; then
      printf '%s:%s\\n' "$uid" "$gid"
      exit 9
    fi
    bun --version >/dev/null || exit 10
    git --no-lazy-fetch version >/dev/null || exit 11
    test -x "$(git --exec-path)/git-remote-https" || exit 12
    ` : ""}
    test -x "$2" || { echo 'Image is missing the executable Code Mode companion' >&2; exit 13; }
    "$1" --version || exit 13
    sha256sum "$1" "$2"
    stat -Lc %s "$2"
  `, "sh", CODEX_PATH, CODE_MODE_HOST_PATH], { timeoutMs: 30_000, signal: options.signal });
}

export function parseImageCodex(imageId: string, stdout: string) {
  const [version, codexHash, hostHash, hostSize, ...extra] = stdout.trim().split("\n");
  const shaLine = /^([0-9a-f]{64})  (.*)$/;
  const cli = codexHash?.match(shaLine);
  const companion = hostHash?.match(shaLine);
  const size = Number(hostSize);
  if (!/^codex-cli \d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version ?? "")
    || cli?.[2] !== CODEX_PATH || companion?.[2] !== CODE_MODE_HOST_PATH
    || !Number.isSafeInteger(size) || size <= 0 || extra.length) {
    throw new Error(`Invalid Codex runtime metadata from image ${imageId}`);
  }
  return { imageId, tools: {
    codex_source: CODEX_PATH, codex_version: version!, codex_sha256: cli[1]!,
    codex_code_mode_host_source: CODE_MODE_HOST_PATH, codex_code_mode_host_sha256: companion[1]!,
    codex_code_mode_host_size: size,
  } };
}

async function readImageCodex(options: PrepareOptions) {
  const docker = options.dockerBin ?? process.env.CODEX_AB_DOCKER_BIN ?? "docker";
  const imageId = (await checked([docker, "image", "inspect", "--format", "{{.Id}}",
    options.image], { timeoutMs: 30_000 })).stdout.trim();
  const probe = await probeImageCodex(docker, imageId);
  if (probe.exitCode !== 0 || probe.timedOut) {
    throw new Error(`Cannot read Codex identity from ${imageId}: ${probe.stderr.trim() || `probe exited ${probe.exitCode}`}`);
  }
  return parseImageCodex(imageId, probe.stdout);
}

async function exists(path: string): Promise<boolean> { try { await lstat(path); return true; } catch { return false; } }

async function copyRequired(source: string, target: string): Promise<void> {
  if (!(await exists(source))) throw new Error(`current setup dependency is missing: ${source}`);
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, dereference: false, preserveTimestamps: true, verbatimSymlinks: true });
}

async function copyRemoteSkillCache(home: string, destination: string): Promise<void> {
  const config = JSON.parse(await readFile(join(destination, ".skills-mgr/.skills-mgr.json"), "utf8")) as {
    skills?: Record<string, { remote?: { name?: string } }>;
  };
  const wanted = new Set(Object.values(config.skills ?? {}).map(skill => skill.remote?.name).filter((name): name is string => Boolean(name)));
  const sourceRoot = join(home, ".cache/skills-mgr/remote-skills");
  const entries = join(sourceRoot, "entries");
  const copied = new Set<string>();
  for (const name of await readdir(entries)) {
    if (!name.endsWith(".json")) continue;
    const sourceEntry = join(entries, name);
    const entry = JSON.parse(await readFile(sourceEntry, "utf8")) as { name?: string; content?: string };
    if (!entry.name || !wanted.has(entry.name) || !entry.content) continue;
    const normalized = entry.content.replaceAll("\\", "/");
    if (!/^content\/[A-Za-z0-9._-]+$/.test(normalized) || normalized.split("/").some(seg => seg === "." || seg === "..")) throw new Error(`unsafe remote skill cache path: ${entry.content}`);
    await copyRequired(sourceEntry, join(destination, ".cache/skills-mgr/remote-skills/entries", name));
    await copyRequired(join(sourceRoot, normalized), join(destination, ".cache/skills-mgr/remote-skills", normalized));
    copied.add(entry.name);
  }
  const missing = [...wanted].filter(name => !copied.has(name));
  if (missing.length) throw new Error(`enabled remote skill cache entries are missing: ${missing.join(", ")}`);
}

async function manifest(root: string): Promise<Array<{ path: string; type: string; sha256?: string; target?: string }>> {
  const result: Array<{ path: string; type: string; sha256?: string; target?: string }> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (dir === root && entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const name = relative(root, full);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isSymbolicLink()) result.push({ path: name, type: "symlink", target: await readlink(full) });
      else if (entry.isFile()) result.push({ path: name, type: "file", sha256: await sha256(full) });
    }
  }
  await walk(root);
  return result;
}

export function baseCodexConfig(model: RunState["execution"]["model"] | JudgeReport["model"], reasoningEffort: ReasoningEffort, serviceTier: JudgeReport["service_tier"] = "default", rootSettings: string[] = []): string {
  return [
    `model = ${JSON.stringify(model)}`, `model_reasoning_effort = "${reasoningEffort}"`, `service_tier = ${JSON.stringify(serviceTier)}`,
    'approval_policy = "never"', 'sandbox_mode = "danger-full-access"',
    ...rootSettings,
    '', '[projects."/workspace"]', 'trust_level = "trusted"', '',
  ].join("\n");
}

function minimalCodexConfig(model: RunState["execution"]["model"], effort: ReasoningEffort): string {
  return baseCodexConfig(model, effort, "default", [
    'skills.bundled.enabled = false', 'skills.include_instructions = false',
    'features.plugins = false',
  ]);
}

function grokStockConfig(reasoningEffort: ReasoningEffort): string {
  return [
    "[models]", 'default = "grok-4.7"', `default_reasoning_effort = "${reasoningEffort}"`,
    "", "[features]", "telemetry = false", "",
    "[ui]", 'permission_mode = "always-approve"', "",
  ].join("\n");
}


function validatePairedMekugiComparison(comparison: RunState["comparison"], limit: number | undefined, flags: string[], protectedRuntime: boolean): void {
  if (comparison === "journal-compaction") throw new Error("journal-compaction is retired; prepare a supported comparison");
  if (limit !== undefined) {
    if (comparison !== "stock-mekugi") throw new Error("--auto-compact-limit requires stock-mekugi");
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("--auto-compact-limit must be a positive integer");
  }
  if (!isPairedMekugiComparison(comparison)) return;
  if (protectedRuntime) throw new Error(`${comparison} requires the same ordinary container boundary in both arms`);
  if (flags.some(flag => flag === "--deduplicate-output" || flag.startsWith("--deduplicate-output="))) {
    throw new Error(`${comparison} owns its treatment flag and requires Codex with Mekugi routing`);
  }
}

export async function verifyPreparedInputs(runDir: string, state: RunState, purpose: "execution" | "judging" = "execution"): Promise<void> {
  validateArmSettings(state, "retained");
  const runtime = state.runtime_tools.mekugi_runtime;
  const execSource = state.runtime_tools.mekugi_exec_source;
  const execHash = state.runtime_tools.mekugi_exec_sha256;
  const companion = runtime?.find(file => file.name === "mekugi-exec");
  if (runtime ? execSource !== companion?.source || execHash !== companion?.sha256
    : state.runtime_tools.mekugi_in_image && (!execSource || !execHash)) {
    throw new Error("snapshotted Mekugi companion identity is missing; prepare a fresh run");
  }
  if (state.runtime_tools.shared_binaries) {
    for (const [source, hash, label] of [
      [state.runtime_tools.current_setup_mise_source, state.runtime_tools.current_setup_mise_sha256, "current setup runtime"],
      [state.runtime_tools.mekugi_source, state.runtime_tools.mekugi_sha256, "Mekugi"],
      [state.runtime_tools.mekugi_exec_source, state.runtime_tools.mekugi_exec_sha256, "Mekugi companion"],
      [state.runtime_tools.grok_source, state.runtime_tools.grok_sha256, "Grok"],
    ]) {
      if (purpose === "judging" && source && isAbsolute(source)) continue;
      if ((source || hash) && (!source || !hash || await sha256(resolve(runDir, source)) !== hash)) throw new Error(`snapshotted ${label} changed`);
    }
  }
  if (state.runtime_tools.mekugi_runtime) await verifyMekugiRuntime(runDir, state.runtime_tools.mekugi_runtime);
  if (state.comparison === "custom") {
    const configurations = parseArmConfigurations(state.arm_configurations);
    const keys = compositionKeys(configurations.length);
    if (JSON.stringify(armNames(state)) !== JSON.stringify(keys) || keys.some((arm, index) =>
      state.arms[arm].launcher !== configurations[index]!.launcher || state.arms[arm].home_template !== `snapshots/${arm}/home/ubuntu`
      || state.setup_revisions?.[arm]?.commit !== configurations[index]!.setup_commit)) throw new Error("custom arm identities changed");
  }
  if (state.task.path !== "control/task.md") throw new Error("copied benchmark control path changed");
  const stock = join(runDir, "snapshots/stock/home/ubuntu");
  const commitComparison = state.comparison === "setup-commits" || state.comparison === "custom";
  if (commitComparison) {
    if (!state.setup_revisions || state.arms.current.home_template !== "snapshots/current/home/ubuntu"
      || !["codex", "mekugi"].includes(state.execution.current_launcher ?? "codex")) throw new Error("setup revision identities missing or changed");
    for (const arm of armNames(state)) {
      const identity = state.setup_revisions[arm];
      const expectedManifest = `snapshots/${arm}/home/snapshot-manifest.json`;
      const stockSetup = state.comparison === "custom" && state.arm_configurations?.[armNames(state).indexOf(arm)]?.setup_commit === "stock";
      if (!identity || identity.manifest !== expectedManifest || !(stockSetup ? identity.commit === "stock" && identity.tree === "stock" : /^[a-f0-9]{40}$/.test(identity.commit) && /^[a-f0-9]{40}$/.test(identity.tree)) || await sha256(join(runDir, identity.manifest)) !== identity.manifest_sha256) throw new Error(`${arm} setup revision manifest changed`);
      const recorded = JSON.parse(await readFile(join(runDir, identity.manifest), "utf8"));
      if (recorded.configuration_repository.commit !== identity.commit || recorded.configuration_repository.tree !== identity.tree
        || !identity.worktree && recorded.configuration_repository.tracked_worktree_changes.length !== 0
        || JSON.stringify(await manifest(join(runDir, state.arms[arm].home_template))) !== JSON.stringify(recorded.files)) throw new Error(`${arm} setup revision snapshot changed`);
    }
  } else if (state.setup_revisions) throw new Error("setup revisions require setup-commits");
  const pairedMekugi = isPairedMekugiComparison(state.comparison);
  const sameSetup = state.comparison === "same-setup" || pairedMekugi;
  validatePairedMekugiComparison(state.comparison, state.auto_compact_limit, state.mekugi_flags ?? [], Boolean(state.protected_runtime));
  if (pairedMekugi || commitComparison && state.execution.current_launcher === "mekugi") {
    if (state.arms.current.home_template !== "snapshots/current/home/ubuntu") throw new Error(`${state.comparison} setup identity changed`);
    for (const arm of armNames(state)) {
      if (state.comparison === "custom" && state.arms[arm].launcher !== "mekugi") continue;
      const item = state.mekugi_exports_by_arm?.[arm];
      const exportRoot = state.arms[arm].repository.startsWith("sessions/") ? join(dirname(state.arms[arm].repository), "exports") : `artifacts/${arm}/mekugi`;
      if (!item || item.capture !== join(exportRoot, "capture.jsonl") || item.metrics !== join(exportRoot, "metrics.json")) throw new Error(`${state.comparison} per-arm exports changed`);
    }
    if (state.comparison !== "custom" && (state.mekugi_exports_by_arm!.stock!.validator.sha256 !== state.mekugi_exports_by_arm!.current!.validator.sha256
      || state.mekugi_exports_by_arm!.stock!.reader.sha256 !== state.mekugi_exports_by_arm!.current!.reader.sha256)) throw new Error(`${state.comparison} export validation identity changed`);
  }
  const stockMekugi = state.comparison === "stock-mekugi";
  const grokComparison = state.comparison === "codex-mekugi-grok";
  const currentTemplate = join(runDir, "snapshots/current/home/ubuntu");
  const currentFiles = stockMekugi && state.runtime_tools.current_setup_mise_sha256 ? await manifest(currentTemplate) : undefined;
  if (sameSetup && (state.arms.stock.home_template !== state.arms.current.home_template || state.execution.current_launcher !== "mekugi")) throw new Error("same-setup treatment identity changed");
  if (!sameSetup && !grokComparison && state.arms.stock.home_template !== "snapshots/stock/home/ubuntu") throw new Error("stock setup identity changed");
  if (stockMekugi && (state.arms.current.home_template !== "snapshots/stock-mekugi/home/ubuntu" || state.execution.current_launcher !== "mekugi")) throw new Error("stock-mekugi treatment identity changed");
  if (grokComparison && (state.arms.stock.home_template !== "snapshots/stock-mekugi/home/ubuntu" || state.arms.current.home_template !== "snapshots/stock-grok/home/ubuntu" || state.execution.current_launcher !== "grok" || state.execution.model !== "grok:grok-4.7")) {
    throw new Error("codex-mekugi-grok treatment identity changed");
  }
  if (grokComparison) {
    const mekugiHome = join(runDir, state.arms.stock.home_template);
    const grokHome = join(runDir, state.arms.current.home_template);
    const mekugiFiles = await manifest(mekugiHome);
    const grokFiles = await manifest(grokHome);
    if (mekugiFiles.length !== (state.runtime_tools.shared_binaries ? 1 : 2)
      || await readFile(join(mekugiHome, ".codex/config.toml"), "utf8") !== minimalCodexConfig(state.execution.model, state.execution.reasoning_effort)
      || !state.runtime_tools.shared_binaries && await sha256(join(mekugiHome, ".local/bin/mekugi")) !== state.runtime_tools.mekugi_sha256) {
      throw new Error("codex-mekugi-grok Codex+Mekugi setup snapshot changed");
    }
    if (grokFiles.length !== (state.runtime_tools.shared_binaries ? 1 : 2)
      || grokFiles.some(file => file.path !== ".grok/config.toml" && file.path !== ".grok/bin/grok")
      || await readFile(join(grokHome, ".grok/config.toml"), "utf8") !== grokStockConfig(state.execution.reasoning_effort)
      || !state.runtime_tools.shared_binaries && await sha256(join(grokHome, ".grok/bin/grok")) !== state.runtime_tools.grok_sha256) {
      throw new Error("codex-mekugi-grok Grok setup snapshot changed");
    }
  } else if (!commitComparison) {
    const stockFiles = await manifest(stock);
    const sharedTools = currentFiles?.filter(file => TOOL_SETUP_PATHS.some(path => file.path === path || file.path.startsWith(`${path}/`))) ?? [];
    const withoutTools = (files: Awaited<ReturnType<typeof manifest>>) => files.filter(file => !sharedTools.some(tool => tool.path === file.path));
    const sameTools = (files: Awaited<ReturnType<typeof manifest>>) => sharedTools.every(tool => files.some(file => JSON.stringify(file) === JSON.stringify(tool)));
    const stockGuidance = withoutTools(stockFiles);
    if (!sameTools(stockFiles) || stockGuidance.length !== 1 || stockGuidance[0].path !== ".codex/config.toml" || stockGuidance[0].type !== "file"
      || await readFile(join(stock, ".codex/config.toml"), "utf8") !== minimalCodexConfig(state.execution.model, state.execution.reasoning_effort)) throw new Error("stock setup snapshot changed");
    if (stockMekugi) {
      const treated = join(runDir, state.arms.current.home_template);
      const treatedFiles = await manifest(treated);
      if (!sameTools(treatedFiles) || withoutTools(treatedFiles).length !== (state.runtime_tools.shared_binaries ? 1 : 2)
        || await readFile(join(treated, ".codex/config.toml"), "utf8") !== minimalCodexConfig(state.execution.model, state.execution.reasoning_effort)
        || !state.runtime_tools.shared_binaries && await sha256(join(treated, ".local/bin/mekugi")) !== state.runtime_tools.mekugi_sha256) {
        throw new Error("stock-mekugi setup snapshot changed");
      }
    }
  }
  validateMekugiFlags(state.mekugi_flags ?? [], "retained");
  if (state.mekugi_exports && (await sha256(join(runDir, state.mekugi_exports.validator.path)) !== state.mekugi_exports.validator.sha256 || await sha256(join(runDir, state.mekugi_exports.reader.path)) !== state.mekugi_exports.reader.sha256)) {
    throw new Error("Mekugi capture validator changed");
  }
  for (const item of Object.values(state.mekugi_exports_by_arm ?? {})) {
    if (item && (await sha256(join(runDir, item.validator.path)) !== item.validator.sha256 || await sha256(join(runDir, item.reader.path)) !== item.reader.sha256)) {
      throw new Error("Mekugi per-arm capture validator changed");
    }
  }
  for (const file of state.protected_runtime?.scripts ?? []) {
    if (await sha256(join(runDir, file.path)) !== file.sha256) throw new Error("runtime isolation script changed");
  }
  for (const file of state.mekugi_build?.files ?? []) {
    if (await sha256(join(runDir, file.path)) !== file.sha256) throw new Error("Mekugi build input changed");
  }
  for (const control of [state.task, state.criteria, state.task_pack]) {
    if (control && await sha256(join(runDir, control.path)) !== control.sha256) throw new Error("copied benchmark control changed");
  }
  if (state.task_pack) {
    const pack = JSON.parse(await readFile(join(runDir, state.task_pack.path), "utf8"));
    if (pack.manifest.source.reference_commit !== state.upstream_reference?.end_commit) throw new Error("upstream reference endpoint changed");
  }
  if (state.upstream_reference) {
    if (state.upstream_reference.base_commit !== state.source.base_commit) throw new Error("upstream reference baseline changed");
    for (const file of state.upstream_reference.files) {
      if (!/^evaluator\/upstream\/(?:[a-f0-9]{40}\.patch|index\.json|changes\.patch)$/.test(file.path) ||
          !(await lstat(join(runDir, file.path))).isFile() || await sha256(join(runDir, file.path)) !== file.sha256) throw new Error("upstream reference changed");
    }
  }
  if (state.criteria) {
    if (state.criteria.path !== "evaluator/criteria.json") throw new Error("criteria control path changed");
    const contract = validateCriteria(JSON.parse(await readFile(join(runDir, state.criteria.path), "utf8")), state.task.sha256);
    if (JSON.stringify(contract) !== JSON.stringify(state.criteria.contract)) throw new Error("predetermined criteria changed");
  }
  if (purpose === "execution" && await sha256(resolve(runDir, state.runtime_tools.bun)) !== state.runtime_tools.bun_sha256) throw new Error("snapshotted Bun changed");
  const manifestPath = join(runDir, state.snapshot_manifest);
  if (await sha256(manifestPath) !== state.current_snapshot.manifest_sha256) throw new Error("snapshot manifest changed");
  const recorded = JSON.parse(await readFile(manifestPath, "utf8")) as { files: unknown };
  if (JSON.stringify(currentFiles ?? await manifest(currentTemplate)) !== JSON.stringify(recorded.files)) throw new Error("current setup snapshot changed");
  if (!state.runtime_tools.shared_binaries && state.runtime_tools.current_setup_mise_sha256 &&
      await sha256(join(currentTemplate, ".local/bin/mise")) !== state.runtime_tools.current_setup_mise_sha256) {
    throw new Error("snapshotted current setup runtime changed");
  }
  const setupFilesPath = join(runDir, state.runtime_tools.current_setup_files);
  if (await sha256(setupFilesPath) !== state.runtime_tools.current_setup_files_sha256) {
    throw new Error("snapshotted current setup file manifest changed");
  }
  if (purpose === "execution") {
    const setupInstalls = resolve(runDir, state.runtime_tools.current_setup_installs);
    const setupFiles = await readToolStoreManifest(setupFilesPath);
    const hasIdentities = Array.isArray(setupFiles.files) && setupFiles.files.every(file => file.identity !== undefined);
    const setupIsUnchanged = hasIdentities
      ? await verifySnapshotIdentities(setupInstalls, setupFiles.files)
      : JSON.stringify(await manifest(setupInstalls)) === JSON.stringify(setupFiles.files);
    if (!setupIsUnchanged) {
      throw new Error("current setup installations changed");
    }
    if (setupFiles.linuxbrew && !await verifySnapshotIdentities(setupFiles.linuxbrew.prefix, setupFiles.linuxbrew.files)) {
      throw new Error("current setup Linuxbrew installation changed");
    }
    if (setupFiles.rust && (!await verifySnapshotIdentities(setupFiles.rust.cargo_bin, setupFiles.rust.cargo_files)
      || !await verifySnapshotIdentities(setupFiles.rust.rustup, setupFiles.rust.rustup_files))) {
      throw new Error("current setup Rust runtime changed");
    }
  }
  const mekugiTemplate = state.comparison === "codex-mekugi-grok" ? join(runDir, state.arms.stock.home_template) : join(runDir, state.arms.current.home_template);
  if (state.execution.current_launcher === "mekugi" || state.comparison === "codex-mekugi-grok") {
    const mekugi = state.runtime_tools.mekugi_sha256;
    if (!mekugi || !state.runtime_tools.shared_binaries && await sha256(join(mekugiTemplate, ".local/bin/mekugi")) !== mekugi) throw new Error("snapshotted Mekugi changed");
  }
  if (state.comparison === "codex-mekugi-grok") {
    const grok = state.runtime_tools.grok_sha256;
    if (!grok || !state.runtime_tools.shared_binaries && await sha256(join(runDir, state.arms.current.home_template, ".grok/bin/grok")) !== grok) throw new Error("snapshotted Grok changed");
  }
}
function replaceProjectTrust(config: string): string {
  const parsed = Bun.TOML.parse(config) as Record<string, unknown>;
  parsed.projects = { "/workspace": { trust_level: "trusted" } };
  const adapted = Bun.TOML.stringify(parsed);
  if (adapted === undefined) throw new Error("cannot serialize current setup trust configuration");
  Bun.TOML.parse(adapted);
  return adapted;
}


export async function readSnapshotConfig(destination: string, sourceHome: string, configurationPath = ".codex/config.toml"): Promise<string> {
  let path = join(destination, configurationPath);
  const seen = new Set<string>();
  while ((await lstat(path)).isSymbolicLink()) {
    if (seen.has(path)) throw new Error("setup configuration has a symlink cycle");
    seen.add(path);
    const target = await readlink(path);
    if (isAbsolute(target)) {
      const owner = [resolve(sourceHome), "/home/ubuntu"].find(root => target.startsWith(`${root}/`));
      if (!owner) throw new Error("setup configuration symlink points outside the setup repository");
      path = resolve(destination, relative(owner, target));
    } else path = resolve(dirname(path), target);
    if (!path.startsWith(`${destination}/`)) throw new Error("setup configuration symlink escapes its snapshot");
  }
  if (!(await realpath(path)).startsWith(`${destination}/`)) throw new Error("setup configuration resolves outside its snapshot");
  return readFile(path, "utf8");
}

async function snapshotCurrent(home: string, destination: string, mekugiBinary: string | undefined, miseBinary: string | undefined, includeRuntimeSupplements: boolean, reviewTreatment?: string, revision?: string, runtimeHome = home, overlayTracked = false, resourceHome = runtimeHome): Promise<string> {
  const repository = (await checked(["git", "-C", home, "rev-parse", "--show-toplevel"])).stdout.trim();
  if (await realpath(repository) !== await realpath(home)) throw new Error("--current-home must be the configuration repository root");
  if (revision) {
    await checked(["git", "init", destination]);
    await checked(["git", "-C", destination, "fetch", "--depth=1", pathToFileURL(repository).href, revision]);
    await checked(["git", "-C", destination, "checkout", "--detach", "FETCH_HEAD"]);
  } else {
    await checked(["git", "clone", "--depth=1", "--no-local", "--no-hardlinks", pathToFileURL(repository).href, destination]);
    await checked(["git", "-C", destination, "remote", "remove", "origin"]);
  }
  const commit = (await checked(["git", "-C", destination, "rev-parse", "HEAD"])).stdout.trim();
  const tree = (await checked(["git", "-C", destination, "rev-parse", "HEAD^{tree}"])).stdout.trim();
  // Include current tracked edits, additions and deletions without copying the
  // host's index, Git configuration, untracked credentials or session state.
  const changed = revision && !overlayTracked ? [] : (await checked(["git", "-C", home, "diff", "--no-renames", "--name-only", "-z", commit, "--"])).stdout.split("\0").filter(Boolean);
  const changedSet = new Set(changed);
  const roots = changed.filter(item => {
    const parts = item.split("/");
    return !parts.slice(1).some((_, index) => changedSet.has(parts.slice(0, index + 1).join("/")));
  });
  for (const item of roots) await rm(join(destination, item), { recursive: true, force: true });
  const indexed = new Set((await checked(["git", "-C", home, "ls-files", "-z", "--"])).stdout.split("\0").filter(Boolean));
  for (const item of changed) {
    if (indexed.has(item) && await exists(join(home, item)) && !(await lstat(join(home, item))).isDirectory()) {
      await copyRequired(join(home, item), join(destination, item));
    }
  }
  // Runtime materializations are not authored configuration. Keep these
  // supplements separate from the Git-owned instructions, roles and skills.
  if (includeRuntimeSupplements) {
    if (revision) {
      await rm(join(destination, ".codex/hooks/bin"), { recursive: true, force: true });
      await copyRequired(join(runtimeHome, ".codex/hooks/bin"), join(destination, ".codex/hooks/bin"));
    } else if (runtimeHome !== home) {
      await rm(join(destination, ".codex/hooks/bin"), { recursive: true, force: true });
      await copyRequired(join(runtimeHome, ".codex/hooks/bin"), join(destination, ".codex/hooks/bin"));
      const trackedOrChanged = new Set([...indexed, ...changed]);
      const copyUntracked = async (rel: string): Promise<void> => {
        const src = join(runtimeHome, rel);
        const info = await lstat(src);
        if (info.isDirectory()) {
          await mkdir(join(destination, rel), { recursive: true });
          for (const entry of await readdir(src)) await copyUntracked(join(rel, entry));
          return;
        }
        if (trackedOrChanged.has(rel) || await exists(join(destination, rel))) return;
        await copyRequired(src, join(destination, rel));
      };
      if (await exists(join(runtimeHome, ".agents/skills"))) await copyUntracked(".agents/skills");
    } else {
      for (const item of [".codex/hooks", ".agents/skills"]) {
        await copyRequired(join(runtimeHome, item), join(destination, item));
      }
    }
    // This disposable cache is not materialized in every current setup.
    const bundledMarketplace = ".codex/.tmp/bundled-marketplaces/openai-bundled";
    if (revision) await rm(join(destination, bundledMarketplace), { recursive: true, force: true });
    if (await exists(join(runtimeHome, bundledMarketplace))) {
      await copyRequired(join(runtimeHome, bundledMarketplace), join(destination, bundledMarketplace));
    }
    if (!revision && await exists(join(home, ".codex/herdr-agent-state.sh"))) {
      await copyRequired(join(home, ".codex/herdr-agent-state.sh"), join(destination, ".codex/herdr-agent-state.sh"));
    }
    await copyRemoteSkillCache(resourceHome, destination);
    await copyRequired(join(runtimeHome, ".cache/go-modern-guidelines/v0.1.1"), join(destination, ".cache/go-modern-guidelines/v0.1.1"));
  }
  if (miseBinary) {
    await mkdir(join(destination, ".local/share/mise/installs"), { recursive: true });
    // The read-only tool store has already been migrated on the source home.
    // Preserve its completion records so mise does not try to migrate it again.
    const miseMigrations = ".local/share/mise/migrations";
    if (await exists(join(runtimeHome, miseMigrations))) {
      await copyRequired(join(runtimeHome, miseMigrations), join(destination, miseMigrations));
    }
    // mise.lock points at generated pipx lock directories outside Git. Copy
    // only the sidecars named by that lock, not the rest of the untracked home.
    const miseLockPath = join(destination, ".config/mise/mise.lock");
    const miseLock = await exists(miseLockPath) ? await readFile(miseLockPath, "utf8") : "";
    const sidecars = [...miseLock.matchAll(/\bpath\s*=\s*"(locks\/[^"\n]+)"/g)].map(match => match[1]!);
    for (const sidecar of new Set(sidecars)) {
      if (!/^locks\/[A-Za-z0-9._~-]+\/[A-Za-z0-9._~-]+$/.test(sidecar) || sidecar.split("/").some(seg => seg === "." || seg === "..")) throw new Error(`unsafe mise lock sidecar: ${sidecar}`);
      for (const name of ["pyproject.toml", "uv.lock"]) {
        const path = join(".config/mise", sidecar, name);
        if (!(await lstat(join(resourceHome, path))).isFile()) throw new Error(`mise lock sidecar is not a regular file: ${path}`);
        await copyRequired(join(resourceHome, path), join(destination, path));
      }
    }
    await rm(join(destination, ".local/bin/mise"), { force: true });
  }
  if (mekugiBinary) {
    await rm(join(destination, ".local/bin/mekugi"), { force: true });
  }
  const treatmentFiles: Array<{ source: string; destination: string; before_sha256: string; after_sha256: string }> = [];
  if (reviewTreatment) {
    for (const path of [".codex", ".codex/agents"]) {
      if (!(await lstat(join(destination, path))).isDirectory()) throw new Error(`treatment destination is not a real directory: ${path}`);
    }
    for (const [source, target] of REVIEW_TREATMENT_FILES) {
      const destinationPath = join(destination, target);
      if (!(await lstat(destinationPath)).isFile()) throw new Error(`treatment destination is not a regular file: ${target}`);
      const before = await sha256(destinationPath);
      await copyFile(join(reviewTreatment, source), destinationPath);
      treatmentFiles.push({ source, destination: target, before_sha256: before, after_sha256: await sha256(destinationPath) });
    }
  }
  const configPath = join(destination, ".codex/config.toml");
  const config = replaceProjectTrust(await readSnapshotConfig(destination, await realpath(home)));
  if (!(await realpath(dirname(configPath))).startsWith(`${destination}/`)) throw new Error("setup configuration directory resolves outside its snapshot");
  await rm(configPath, { force: true });
  await writeFile(configPath, config, { mode: 0o600 });
  const mekugiConfigPath = join(destination, ".config/mekugi/config.toml");
  let omittedMekugiReviewers = false;
  if (revision && mekugiBinary && await exists(mekugiConfigPath)) {
    const settings = Bun.TOML.parse(await readSnapshotConfig(destination, await realpath(home), ".config/mekugi/config.toml")) as {
      orchestration?: Record<string, unknown>;
    };
    if (settings.orchestration && Object.hasOwn(settings.orchestration, "reviewers")) {
      delete settings.orchestration.reviewers;
      if (!Object.keys(settings.orchestration).length) delete settings.orchestration;
      const adapted = Bun.TOML.stringify(settings);
      if (adapted === undefined) throw new Error("cannot serialize Mekugi compatibility configuration");
      if (!(await realpath(dirname(mekugiConfigPath))).startsWith(`${destination}/`)) throw new Error("Mekugi configuration directory resolves outside its snapshot");
      await rm(mekugiConfigPath, { force: true });
      await writeFile(mekugiConfigPath, adapted, { mode: 0o600 });
      omittedMekugiReviewers = true;
    }
  }
  const loginProfile = join(destination, ".bash_profile");
  const loginContents = await readFile(loginProfile, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "EACCES") throw error;
    return 'if [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"; elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; fi\n';
  });
  // Materialize symlinks before adapting the snapshot, never write through to the host.
  await rm(loginProfile, { force: true });
  await writeFile(loginProfile, `${loginContents}\n# Prefer the task environment after user shell initialization.\nexport PATH="/opt/task-deps/python/bin:$PATH"\n`);
  const output = join(dirname(destination), "snapshot-manifest.json");
  await writeFile(output, `${JSON.stringify({ created_at: new Date().toISOString(), source_home: home, runtime_home: runtimeHome,
    review_treatment: reviewTreatment ? { source: reviewTreatment, files: treatmentFiles } : null,
    configuration_repository: { path: repository, commit, tree, tracked_worktree_changes: changed }, adaptations: [
    revision && !overlayTracked ? "configuration repository shallow-fetched at the selected commit; no working-tree overlay" : "configuration repository independently captured with current tracked working-tree changes overlaid",
    "project trust entries replaced with /workspace",
    "Bash login profile restores task Python PATH after user shell initialization",
    ...(omittedMekugiReviewers ? [".config/mekugi/config.toml: obsolete orchestration.reviewers omitted for shared Mekugi runtime compatibility; original retained in the selected configuration commit"] : []),
    ...(includeRuntimeSupplements ? [
      "untracked home files excluded except explicit runtime supplements; no host auth, session history or Mekugi state copied",
      "mise executable and installed tool store mounted read-only without copying; migration completion records and referenced pipx lock sidecars copied",
      ...(mekugiBinary ? ["Mekugi launcher frozen separately for the container image without host Mekugi state"] : []),
      "only currently referenced remote-skill cache entries/content copied; stale generations and Git stores excluded",
      "existing go-modern-guidelines v0.1.1 provider copied without installation or update",
    ] : [
      "current-home guidance supplements omitted from minimal comparisons",
      ...(miseBinary ? ["configured mise runtime retained for identical tool access in both minimal arms"] : ["current-home tool runtime omitted"]),
    ]),
  ], files: await manifest(destination) }, null, 2)}\n`);
  return output;
}

async function verifyClone(seed: string, repository: string, base: string, tree: string, forbidden: string): Promise<void> {
  const head = (await checked(["git", "-C", repository, "rev-parse", "HEAD"])).stdout.trim();
  const actualTree = (await checked(["git", "-C", repository, "rev-parse", "HEAD^{tree}"])).stdout.trim();
  if (head !== base || actualTree !== tree) throw new Error(`clone identity mismatch: ${head}/${actualTree}`);
  if ((await checked(["git", "-C", repository, "remote"])).stdout.trim()) throw new Error("clone retained a remote");
  if (await exists(join(repository, ".git/objects/info/alternates"))) throw new Error("clone uses object alternates");
  const worktrees = (await checked(["git", "-C", repository, "worktree", "list", "--porcelain"])).stdout.match(/^worktree /gm) ?? [];
  if (worktrees.length !== 1) throw new Error("clone is linked to another worktree");
  if ((await exec(["git", "-C", repository, "cat-file", "-e", `${forbidden}^{commit}`])).exitCode === 0) {
    throw new Error("forbidden future solution commit is present in an arm clone");
  }
  const seedObjects = join(seed, "objects");
  const cloneObjects = join(repository, ".git/objects");
  const seedInodes = new Set<string>();
  async function collect(dir: string, set?: Set<string>): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await collect(p, set);
      else if (entry.isFile()) {
        const s = await stat(p);
        const key = `${s.dev}:${s.ino}`;
        if (set) set.add(key); else if (seedInodes.has(key)) throw new Error(`clone object is hardlinked to seed: ${p}`);
      }
    }
  }
  await collect(seedObjects, seedInodes);
  await collect(cloneObjects);
}

export const GODOXY_ICONS = {
  base_commit: "c335ef2d83d9fb8a774cb70b9b628ade54c654a2",
  base_tree: "56e1c3edff2087bbede0a6f2cc6628c937ea6cc2",
  forbidden_commit: "c67dabf1a880c858979d852bdc7bac9239d061c1",
  submodules: {
    goutils: "b7df9d8ce9b7c46db4dc33db5be692834d13b72e",
    "internal/go-oidc": "6080c3426efca50aca57fe85e6306cf0ce4e22ef",
    "internal/gopsutil": "aef7076194a18442395d7f483fa7f54a1b39f061",
  },
} as const;

export function verifyGodoxyIdentity(source: RunState["source"], submodules: RunState["submodules"]): void {
  if (source.base_commit !== GODOXY_ICONS.base_commit || source.base_tree !== GODOXY_ICONS.base_tree
    || source.forbidden_commit !== GODOXY_ICONS.forbidden_commit
    || submodules?.length !== 3 || new Set(submodules.map(sub => sub.path)).size !== 3
    || submodules.some(sub => GODOXY_ICONS.submodules[sub.path as keyof typeof GODOXY_ICONS.submodules] !== sub.sha)) {
    throw new Error("godoxy-icons benchmark identity mismatch");
  }
}

export async function verifyRepositoryIsolation(repository: string): Promise<void> {
  if ((await checked(["git", "-C", repository, "remote"])).stdout.trim()) throw new Error("root repository retained a remote");
  const webui = (await checked(["git", "-C", repository, "submodule", "status", "--", "webui"])).stdout;
  const registered = await exec(["git", "-C", repository, "config", "--get", "submodule.webui.url"]);
  if (registered.exitCode === 0 || !webui.startsWith("-") || await exists(join(repository, "webui/.git"))
    || (await exists(join(repository, "webui")) && (await readdir(join(repository, "webui"))).length > 0)) {
    throw new Error("webui must remain uninitialized and empty");
  }
}

export async function initializeSubmodules(repository: string, submodules: NonNullable<RunState["submodules"]>): Promise<void> {
  for (const sub of submodules) {
    const seed = await mkdtemp(join("/var/tmp", "task-source-"));
    try {
      await checked(["git", "init", "--bare", seed]);
      await checked(["git", "-C", seed, "fetch", "--depth=1", pathToFileURL(sub.source).href, `${sub.sha}:refs/heads/work`]);
      const target = join(repository, sub.path);
      await checked(["git", "clone", "--no-hardlinks", "--branch", "work", seed, target]);
      await checked(["git", "-C", target, "remote", "remove", "origin"]);
      await checked(["git", "-C", repository, "submodule", "init", "--", sub.path]);
    } finally {
      await rm(seed, { recursive: true, force: true });
    }
  }
  await verifySubmodules(repository, submodules);
}

export async function verifySubmodules(repository: string, submodules: NonNullable<RunState["submodules"]>): Promise<void> {
  for (const sub of submodules) {
    const target = join(repository, sub.path);
    const head = (await checked(["git", "-C", target, "rev-parse", "HEAD"])).stdout.trim();
    const link = (await checked(["git", "-C", repository, "ls-tree", "HEAD", "--", sub.path])).stdout.trim();
    const dirty = (await checked(["git", "-C", target, "status", "--porcelain", "--untracked-files=all"])).stdout.trim();
    const rootDiff = (await checked(["git", "-C", repository, "diff", "HEAD", "--", sub.path])).stdout.trim();
    const remotes = (await checked(["git", "-C", target, "remote"])).stdout.trim();
    const initialized = (await checked(["git", "-C", repository, "submodule", "status", "--", sub.path])).stdout;
    if (head !== sub.sha || !initialized.startsWith(` ${sub.sha} ${sub.path}`) || !link.startsWith(`160000 commit ${sub.sha}\t`) || dirty || remotes || rootDiff) {
      throw new Error(`submodule ${sub.path} is not clean, exact, and remote-free`);
    }
    if (await exists(join(target, ".git/objects/info/alternates"))) throw new Error(`submodule ${sub.path} uses alternates`);
  }
}

const REVIEW_TREATMENT_FILES = [
  ["parent-agents.md", ".codex/AGENTS.md"],
  ["review-correctness.toml", ".codex/agents/review-correctness.toml"],
  ["review-simplify.toml", ".codex/agents/review-simplify.toml"],
  ["web-reviewer.toml", ".codex/agents/web-reviewer.toml"],
] as const;

export async function prepare(options: PrepareOptions): Promise<string> {
  const runtimeHome = options.runtimeHome ?? options.currentHome;
  const build = options.mekugiBuild ? await readMekugiBuild(options.mekugiBuild) : undefined;
  if (build && !build.binaries.mekugi_exec) throw new Error("Mekugi build must pin both executables; capture a fresh build");
  if (build) options = { ...options, currentLauncher: options.comparison === "codex-mekugi-grok" ? "grok" : "mekugi",
    mekugiBinary: join(options.mekugiBuild!, "bin/mekugi"),
    mekugiSource: join(options.mekugiBuild!, "source") };
  const pack = options.taskPackPath ? await loadTaskPack(options.taskPackPath) : undefined;
  if (pack) options = { ...options, profile: "task", baseCommit: pack.manifest.source.base_commit,
    forbiddenCommit: pack.manifest.source.forbidden_commit, taskPath: pack.taskPath };
  const profile = options.profile ?? (options.criteriaPath ? "task" : "mekugi");
  const pidsLimit = options.pidsLimit ?? DEFAULT_PIDS_LIMIT;
  if (!Number.isSafeInteger(pidsLimit) || pidsLimit < MIN_PIDS_LIMIT) {
    throw new Error(`--pids-limit must be an integer >= ${MIN_PIDS_LIMIT}`);
  }
  const runawayGuard = normalizeRunawayGuardConfig(options.runawayGuard);
  const mekugiFlags = validateMekugiFlags(options.mekugiFlags ?? []);
  const comparison = options.comparison ?? "stock-current";
  if (!["custom", "stock-current", "setup-commits", "same-setup", "stock-mekugi", "codex-mekugi-grok", "journal-compaction", "duplicate-output"].includes(comparison)) throw new Error("unknown comparison");
  const customArms = comparison === "custom" ? parseArmConfigurations(options.arms) : undefined;
  if (comparison !== "custom" && options.arms) throw new Error("--arms requires custom comparison");
  const keys = compositionKeys(customArms?.length ?? 2);
  const armSettings = options.armSettings ? parseArmSettings(options.armSettings, keys) : undefined;
  const commitComparison = comparison === "setup-commits" || comparison === "custom";
  if ((comparison === "setup-commits") !== Boolean(options.setupACommit && options.setupBCommit)
    || comparison !== "setup-commits" && Boolean(options.setupACommit || options.setupBCommit)) {
    throw new Error("setup-commits requires both --setup-a-commit and --setup-b-commit; other comparisons do not accept them");
  }
  if (commitComparison && (options.reviewTreatment || options.protectMekugi)) throw new Error("setup-commits does not accept reviewer overlays or asymmetric protected runtime");
  const revisions = commitComparison ? await Promise.all((customArms?.map(arm => arm.setup_commit) ?? [options.setupACommit!, options.setupBCommit!]).map(async ref =>
    comparison === "custom" && ref === "stock" ? "stock" : (await checked(["git", "-C", options.currentHome, "rev-parse", "--verify", "--end-of-options", `${ref === "worktree" && comparison === "custom" ? "HEAD" : ref}^{commit}`])).stdout.trim())) : undefined;
  const pairedComparison = isPairedMekugiComparison(comparison);
  const pairedExports = pairedComparison || commitComparison && (customArms ? customArms.some(arm => arm.launcher === "mekugi") : options.currentLauncher === "mekugi" || Boolean(build));
  validatePairedMekugiComparison(comparison, options.autoCompactLimit, mekugiFlags, Boolean(options.protectMekugi));
  const grokComparison = comparison === "codex-mekugi-grok";
  const isolatedGuidance = comparison === "stock-mekugi" || grokComparison;
  const isolatedFromCurrentTools = grokComparison;
  const launcherComparison = comparison === "same-setup" || comparison === "stock-mekugi" || pairedComparison;
  const currentLauncher = (customArms ? customArms.some(arm => arm.launcher === "mekugi") ? "mekugi" : "codex" : options.currentLauncher) ?? (grokComparison ? "grok" : launcherComparison ? "mekugi" : "codex");
  if (commitComparison && currentLauncher === "grok") throw new Error("setup-commits requires the Codex or Mekugi launcher");
  if ((launcherComparison || grokComparison || pairedExports) && !options.mekugiSource) throw new Error(`${comparison} requires --mekugi-source to select export validation`);
  if (launcherComparison && currentLauncher !== "mekugi") throw new Error(`${comparison} requires the Mekugi launcher`);
  if (grokComparison && currentLauncher !== "grok") throw new Error("codex-mekugi-grok requires the Grok launcher");
  if ((comparison === "stock-mekugi" || grokComparison) && options.reviewTreatment) throw new Error(`${comparison} does not accept a current-home review treatment`);
  if ((comparison === "stock-mekugi" || grokComparison) && options.protectMekugi) throw new Error(`${comparison} does not support the current-home protected runtime`);
  if (options.protectMekugi && (currentLauncher !== "mekugi" || !options.mekugiSource)) throw new Error("protected runtime requires Mekugi and matching --mekugi-source or --mekugi-build");
  if (options.mekugiFlags?.length && currentLauncher !== "mekugi" && !grokComparison) throw new Error("Mekugi flags require the Mekugi launcher");
  const reasoningEffort = options.reasoningEffort ?? (grokComparison ? "high" : "medium");
  if (!["mekugi", "godoxy-icons", "skills-mgr-bundle", "task"].includes(profile)) throw new Error("unknown benchmark profile");
  if (!["codex", "mekugi", "grok"].includes(currentLauncher)) throw new Error("current launcher must be codex, mekugi, or grok");
  if (options.codexProfile !== undefined) {
    if (!isValidProfileName(options.codexProfile)) throw new Error("Codex profile name must contain only letters, digits, underscores, or hyphens");
    if (grokComparison) throw new Error("codex-mekugi-grok does not accept a Codex profile");
  }
  const referencedProfiles = [...new Set([
    options.codexProfile,
    ...Object.values(options.armSettings ?? {}).map(setting => setting?.profile),
  ].filter((value): value is string => Boolean(value)))];
  const profileAllowedHosts: string[] = [];
  const profileHttpPorts: number[] = [];
  const profileConnectPorts: number[] = [];
  if (referencedProfiles.length && options.networkPolicy !== "online-unrestricted") {
    const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
    for (const profileName of referencedProfiles) {
      try {
        const resolved = await resolveCodexProfile(codexHome, profileName);
        const endpoint = profileEndpointInfo(resolved.summary.baseUrl);
        if (endpoint) {
          profileAllowedHosts.push(endpoint.host);
          if (endpoint.protocol === "http:") profileHttpPorts.push(endpoint.port);
          else profileConnectPorts.push(endpoint.port);
        }
      } catch {
        // Profile file presence is enforced on run/check; prepare may run with synthetic inputs.
      }
    }
  }
  const extraAllowedHosts = options.networkPolicy === "online-unrestricted"
    ? options.egressAllowlist
    : [...(options.egressAllowlist ?? []), ...profileAllowedHosts];
  const networkPolicy = buildNetworkPolicy({
    mode: options.networkPolicy,
    comparison,
    extraAllowedHosts: extraAllowedHosts?.length ? extraAllowedHosts : undefined,
    extraHttpPorts: profileHttpPorts.length ? profileHttpPorts : undefined,
    extraConnectPorts: profileConnectPorts.length ? profileConnectPorts : undefined,
  });
  const needsMekugi = currentLauncher === "mekugi" || grokComparison;
  if (options.mekugiBinary && !needsMekugi) throw new Error("--mekugi-bin requires a Mekugi launcher treatment");
  if (!REASONING_EFFORTS.includes(reasoningEffort)) throw new Error(`reasoning effort must be one of: ${REASONING_EFFORTS.join(", ")}`);
  if (profile === "godoxy-icons" && (options.baseCommit !== GODOXY_ICONS.base_commit || options.forbiddenCommit !== GODOXY_ICONS.forbidden_commit)) {
    throw new Error("godoxy-icons benchmark identity mismatch");
  }
  if (!options.criteriaPath && !pack) throw new Error("prepare requires predetermined --criteria or --task-pack");
  if (!options.source || !options.baseCommit || !options.forbiddenCommit || !options.taskPath) {
    throw new Error("prepare requires --source and a task pack or explicit --base, --forbidden, and --task");
  }
  const hostUid = process.getuid?.();
  const hostGid = process.getgid?.();
  if (hostUid === undefined || hostGid === undefined || hostUid <= 0 || hostGid <= 0) throw new Error("prepare requires a non-root POSIX operator identity");
  const reviewTreatment = options.reviewTreatment ? await realpath(options.reviewTreatment) : undefined;
  if (reviewTreatment) {
    for (const [source] of REVIEW_TREATMENT_FILES) {
      const path = join(reviewTreatment, source);
      if (!(await lstat(path)).isFile()) throw new Error(`treatment input is not a regular file: ${source}`);
      const content = await readFile(path, "utf8");
      if (!content.trim()) throw new Error(`empty treatment input: ${source}`);
      if (source.endsWith(".toml")) Bun.TOML.parse(content);
    }
  }
  const source = await realpath(options.source);
  const taskPath = await realpath(options.taskPath);
  const criteriaPath = options.criteriaPath ? await realpath(options.criteriaPath) : undefined;
  const criteriaContract = pack?.contract ?? (criteriaPath ? validateCriteria(JSON.parse(await readFile(criteriaPath, "utf8")), await sha256(taskPath)) : undefined);
  const imageCodex = options.imageCodex ?? await readImageCodex(options);
  const pinnedBun = join(runtimeHome, ".local/share/mise/installs/bun/1.4.2/bin/bun");
  const selectedBun = options.bunBinary ?? (await exists(pinnedBun) ? pinnedBun : Bun.which("bun"));
  if (!selectedBun) throw new Error("Bun 1.4 or later is required; install Bun or pass --bun-bin");
  const bunBinary = await realpath(selectedBun);
  const bunStat = await stat(bunBinary);
  if (!bunStat.isFile() || (bunStat.mode & 0o111) === 0) throw new Error(`Bun is not executable: ${bunBinary}`);
  const bunVersion = (await checked([bunBinary, "--version"])).stdout.trim();
  const bunMatch = bunVersion.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!bunMatch || Number(bunMatch[1]) < 1 || (Number(bunMatch[1]) === 1 && Number(bunMatch[2]) < 4)) {
    throw new Error(`Bun 1.4 or later is required, got ${bunVersion || "(empty version)"}`);
  }
  const miseBinary = isolatedFromCurrentTools ? undefined : await realpath(join(runtimeHome, ".local/bin/mise"));
  const miseStat = miseBinary ? await stat(miseBinary) : undefined;
  if (miseStat && (!miseStat.isFile() || (miseStat.mode & 0o111) === 0)) throw new Error(`current setup manager is not executable: ${miseBinary}`);
  const miseSha256 = miseBinary ? await sha256(miseBinary) : undefined;
  const mekugiBinary = needsMekugi
    ? await realpath(options.mekugiBinary ?? join(runtimeHome, "go/bin/mekugi"))
    : undefined;
  const mekugiStat = mekugiBinary ? await stat(mekugiBinary) : undefined;
  if (mekugiStat && (!mekugiStat.isFile() || (mekugiStat.mode & 0o111) === 0)) throw new Error(`Mekugi launcher is not executable: ${mekugiBinary}`);
  const mekugiSha256 = mekugiBinary ? await sha256(mekugiBinary) : undefined;
  const mekugiExec = build ? await realpath(join(options.mekugiBuild!, "bin/mekugi-exec")) : undefined;
  if (mekugiExec) {
    const info = await stat(mekugiExec);
    if (!info.isFile() || (info.mode & 0o111) === 0) throw new Error("Mekugi companion is not executable");
  }
  const mekugiExecSha256 = mekugiExec ? await sha256(mekugiExec) : undefined;
  const grokBinary = grokComparison ? await realpath(options.grokBinary ?? join(runtimeHome, ".grok/bin/grok")) : undefined;
  const grokStat = grokBinary ? await stat(grokBinary) : undefined;
  if (grokStat && (!grokStat.isFile() || (grokStat.mode & 0o111) === 0)) throw new Error(`Grok executable is not executable: ${grokBinary}`);
  const grokSha256 = grokBinary ? await sha256(grokBinary) : undefined;
  const grokVersion = grokBinary ? (await checked([grokBinary, "--version"])).stdout.trim() : undefined;
  if (grokBinary && !/^grok \d+\.\d+\.\d+/.test(grokVersion ?? "")) throw new Error(`unexpected Grok version: ${grokVersion}`);
  if (options.model && !options.codexProfile && !CODEX_MODELS.some(item => item.id === options.model) && !(grokComparison && options.model === "grok:grok-4.7")) throw new Error("unsupported benchmark model");
  const model: BenchmarkModel = grokComparison ? "grok:grok-4.7" : options.model ?? DEFAULT_CODEX_MODEL;
  if (options.model && grokComparison && options.model !== model) throw new Error(`${comparison} uses ${model}`);
  if (!(await exists(join(source, ".git")))) throw new Error(`source is not a Git worktree: ${source}`);
  const runDir = await realpath(await mkdtemp(join(options.outputParent ?? "/var/tmp", "task-run-")));
  await chmod(runDir, 0o700);
  progress(`created isolated run ${runDir}`);
  for (const dir of ["control", "evaluator", "sessions", "snapshots", "artifacts"]) await mkdir(join(runDir, dir), { recursive: true });
  if (options.parallelWork && Object.values(options.armSettings ?? {}).some(setting => setting?.parallel_work !== undefined)) {
    throw new Error("cannot combine top-level --parallel-work with per-arm parallel_work overrides");
  }
  await copyFile(taskPath, join(runDir, "control/task.md"));
  if (options.parallelWork) await writeFile(join(runDir, "control/task.md"), parallelWorkTask(await readFile(join(runDir, "control/task.md"), "utf8")));
  const preparedCriteria = criteriaContract
    ? { ...criteriaContract, task_sha256: await sha256(join(runDir, "control/task.md")) } : undefined;
  if (preparedCriteria) await writeFile(join(runDir, "evaluator/criteria.json"), JSON.stringify(preparedCriteria, null, 2));
  if (pack) await writeFile(join(runDir, "evaluator/task-pack.json"), JSON.stringify(pack.snapshot, null, 2));
  const upstreamReference = pack ? await snapshotUpstreamReference(runDir, source, pack.manifest.source) : undefined;

  let buildProvenance: RunState["mekugi_build"];
  if (build) {
    const directory = join(runDir, "artifacts/mekugi-build");
    await mkdir(directory);
    const files: Array<{ path: string; sha256: string }> = [];
    for (const name of ["source.tar", "build_inputs.py", "build.json", "build.stdout", "build.stderr", "build-result.json", "bin/mekugi", "bin/mekugi-exec"]) {
      const target = join(directory, name);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(options.mekugiBuild!, name), target);
      files.push({ path: relative(runDir, target), sha256: await sha256(target) });
    }
    if (await sha256(join(directory, "source.tar")) !== build.source_archive_sha256 ||
        await sha256(join(directory, "build_inputs.py")) !== build.archiver_sha256 ||
        JSON.stringify(JSON.parse(await readFile(join(directory, "build.json"), "utf8"))) !== JSON.stringify(build) ||
        mekugiSha256 !== build.binaries.mekugi ||
        (build.binaries.mekugi_exec !== undefined && mekugiExecSha256 !== build.binaries.mekugi_exec)) throw new Error("build inputs changed during preparation");
    options.mekugiSource = join(directory, "source");
    await mkdir(options.mekugiSource);
    await checked(["python3", "-c",
      "import sys, tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter='data')",
      join(directory, "source.tar"), options.mekugiSource]);
    buildProvenance = { identity: build, files };
  }
  const repositories = Object.fromEntries(keys.map(arm => [arm, join("sessions", randomUUID(), "repo")]));
  const seed = join(runDir, "seed.git");
  await checked(["git", "init", "--bare", seed]);
  await checked(["git", "-C", seed, "fetch", "--depth=1", `file://${source}`, `${options.baseCommit}:refs/heads/work`]);
  const base = (await checked(["git", "-C", seed, "rev-parse", "refs/heads/work"])).stdout.trim();
  if (base !== options.baseCommit) throw new Error(`requested base resolved to ${base}`);
  const tree = (await checked(["git", "-C", seed, "rev-parse", `${base}^{tree}`])).stdout.trim();
  const sourceTimestamp = Number((await checked(["git", "-C", seed, "show", "-s", "--format=%ct", base])).stdout.trim());
  const submodules: NonNullable<RunState["submodules"]> = [];
  if (profile === "godoxy-icons") {
    for (const path of ["goutils", "internal/go-oidc", "internal/gopsutil"]) {
      const entry = (await checked(["git", "-C", seed, "ls-tree", base, "--", path])).stdout;
      const sha = entry.match(/^160000 commit ([0-9a-f]{40})\t/)?.[1];
      if (!sha) throw new Error(`missing gitlink: ${path}`);
      submodules.push({ path, sha, source: await realpath(join(source, path)) });
    }
  }
  if (profile === "godoxy-icons") verifyGodoxyIdentity({
    path: source, base_commit: base, base_tree: tree, source_timestamp: sourceTimestamp, forbidden_commit: options.forbiddenCommit,
  }, submodules);
  for (const arm of keys) {
    const repo = join(runDir, repositories[arm]);
    await mkdir(dirname(repo), { recursive: true });
    await checked(["git", "clone", "--no-hardlinks", "--branch", "work", seed, repo]);
    await checked(["git", "-C", repo, "remote", "remove", "origin"]);
    await checked(["git", "-C", repo, "config", "user.name", "Task Agent"]);
    await checked(["git", "-C", repo, "config", "user.email", "agent@example.invalid"]);
    await initializeSubmodules(repo, submodules);
    if (profile === "godoxy-icons") await verifyRepositoryIsolation(repo);
    await verifyClone(seed, repo, base, tree, options.forbiddenCommit);
  }
  progress("verified independent base-only clones");

  const frozenMekugi = mekugiBinary ? "snapshots/runtime/mekugi" : undefined;
  // A captured Go build still uses the already-installed native runtime. Do not
  // compile Rust or confuse its companion with the standalone Codex tool host.
  const mekugiRuntime = mekugiBinary ? await snapshotMekugiRuntime(runDir, mekugiBinary,
    build ? dirname(await realpath(join(runtimeHome, "go/bin/mekugi"))) : dirname(mekugiBinary), mekugiExec) : undefined;
  if (mekugiRuntime && (mekugiRuntime.find(file => file.name === "mekugi")!.sha256 !== mekugiSha256
      || mekugiRuntime.find(file => file.name === "mekugi-exec")?.sha256 !== mekugiExecSha256)) {
    throw new Error("Mekugi changed during preparation");
  }

  const currentTemplate = join(runDir, "snapshots/current/home/ubuntu");
  await mkdir(currentTemplate, { recursive: true });
  const captureSetup = async (template: string, revision: string | undefined, supplementHome: string, overlayTracked = false) => {
    if (revision !== "stock") return snapshotCurrent(options.currentHome, template,
      isolatedGuidance ? undefined : mekugiBinary, miseBinary, !isolatedGuidance, reviewTreatment, revision, supplementHome, overlayTracked, runtimeHome);
    await mkdir(join(template, ".codex"), { recursive: true });
    await writeFile(join(template, ".codex/config.toml"), minimalCodexConfig(model, reasoningEffort), { mode: 0o600 });
    for (const path of TOOL_SETUP_PATHS.filter(path => path !== ".local/bin/mise")) {
      if (await exists(join(runtimeHome, path))) await copyRequired(join(runtimeHome, path), join(template, path));
    }
    const output = join(dirname(template), "snapshot-manifest.json");
    await writeFile(output, JSON.stringify({ created_at: new Date().toISOString(), source_home: options.currentHome, runtime_home: runtimeHome,
      configuration_repository: { commit: "stock", tree: "stock", tracked_worktree_changes: [] },
      files: await manifest(template) }, null, 2));
    return output;
  };
  const snapshotManifest = await captureSetup(currentTemplate, revisions?.[1], runtimeHome, customArms?.[1]?.setup_commit === "worktree");
  let setupRevisions: RunState["setup_revisions"];
  if (revisions) {
    setupRevisions = {};
    for (const [index, arm] of keys.entries()) {
      const template = join(runDir, `snapshots/${arm}/home/ubuntu`);
      await mkdir(template, { recursive: true });
      const path = index === 1 ? snapshotManifest : await captureSetup(template, revisions[index], revisions[1] === "stock" ? runtimeHome : currentTemplate, customArms?.[index]?.setup_commit === "worktree");
      const document = JSON.parse(await readFile(path, "utf8"));
      setupRevisions[arm] = { commit: document.configuration_repository.commit, tree: document.configuration_repository.tree, ...(customArms?.[index]?.setup_commit === "worktree" ? { worktree: true } : {}),
        manifest: relative(runDir, path), manifest_sha256: await sha256(path) };
    }
  }
  const currentConfig = Bun.TOML.parse(await readFile(join(currentTemplate, ".codex/config.toml"), "utf8")) as Record<string, unknown>;
  const serviceTier = isolatedGuidance ? "default" : currentConfig.service_tier ?? "default";
  if (typeof serviceTier !== "string" || !serviceTier.trim()) throw new Error("configured service_tier must be a nonempty string");
  const currentSetupInstalls = isolatedFromCurrentTools
    ? join(runDir, "snapshots/current/mise/installs")
    : await realpath(join(runtimeHome, ".local/share/mise/installs"));
  let setupFiles: SnapshotFile[] = [];
  if (isolatedFromCurrentTools) {
    progress("omitting the unused current-home tool store from isolated launcher snapshots");
    await mkdir(currentSetupInstalls, { recursive: true });
  } else {
    progress(`recording tool metadata for read-only mount (no content reads): ${currentSetupInstalls}`);
    setupFiles = await recordToolStore(currentSetupInstalls);
    progress(`recorded metadata for ${setupFiles.length} tool-store entries; no installed tools read or copied`);
  }
  const currentSetupFiles = join(runDir, "snapshots/current/mise-files.json.gz");
  const toolManifest: ToolStoreManifest = { files: setupFiles };
  const brew = !isolatedFromCurrentTools && process.platform === "linux" ? Bun.which("brew", { PATH: process.env.PATH }) : null;
  if (brew) {
    const prefix = await realpath((await checked([brew, "--prefix"], { env: { HOMEBREW_NO_AUTO_UPDATE: "1" } })).stdout.trim());
    if (prefix === "/" || prefix === await realpath(options.currentHome)) throw new Error("Linuxbrew prefix must be a dedicated tool installation");
    progress(`recording Linuxbrew tool metadata for read-only mount: ${prefix}`);
    toolManifest.linuxbrew = { prefix, files: await recordToolStore(prefix) };
  }
  const cargoBin = join(await realpath(runtimeHome), ".cargo/bin");
  if (setupFiles.some(file => file.path.startsWith("rust/") && file.type === "symlink" && file.target === cargoBin)) {
    const rustup = join(await realpath(runtimeHome), ".rustup");
    progress("recording metadata for read-only Cargo binaries and Rustup runtime (no content reads)");
    toolManifest.rust = { cargo_bin: cargoBin, rustup,
      cargo_files: await recordToolStore(cargoBin), rustup_files: await recordToolStore(rustup) };
  }
  await writeFile(currentSetupFiles, gzipSync(JSON.stringify(toolManifest)));

  const snapshotDocument = JSON.parse(await readFile(snapshotManifest, "utf8")) as { created_at?: unknown };
  if (typeof snapshotDocument.created_at !== "string") throw new Error("current snapshot manifest has no capture timestamp");
  const stockTemplate = join(runDir, "snapshots/stock/home/ubuntu");
  await mkdir(join(stockTemplate, ".codex"), { recursive: true });
  const stockMekugiTemplate = join(runDir, "snapshots/stock-mekugi/home/ubuntu");
  if (comparison === "stock-mekugi" || grokComparison) {
    await mkdir(join(stockMekugiTemplate, ".codex"), { recursive: true });
    await writeFile(join(stockMekugiTemplate, ".codex/config.toml"), minimalCodexConfig(model, reasoningEffort), { mode: 0o600 });
  }
  if (grokComparison) {
    const grokTemplate = join(runDir, "snapshots/stock-grok/home/ubuntu");
    await mkdir(join(grokTemplate, ".grok"), { recursive: true });
    await writeFile(join(grokTemplate, ".grok/config.toml"), grokStockConfig(reasoningEffort), { mode: 0o600 });
  }
  if (!commitComparison) await writeFile(join(stockTemplate, ".codex/config.toml"), minimalCodexConfig(model, reasoningEffort), { mode: 0o600 });
  if (comparison === "stock-mekugi") {
    for (const target of [stockTemplate, stockMekugiTemplate]) {
      for (const path of TOOL_SETUP_PATHS) {
        if (await exists(join(currentTemplate, path))) await copyRequired(join(currentTemplate, path), join(target, path));
      }
    }
  }
  await mkdir(join(runDir, "snapshots/runtime"), { recursive: true });
  progress(commitComparison ? "captured selected setups with shared runtime tools" : "captured repository-based current and minimal stock setup templates");

  let mekugiExports: RunState["mekugi_exports"];
  if (mekugiBinary && options.mekugiSource) {
    const validatorPath = "snapshots/runtime/analyze_capture.py";
    const readerPath = "snapshots/runtime/benchmark_jsonl.py";
    await writeFile(join(runDir, readerPath), MEKUGI_EXPORT_SCRIPTS["benchmark_jsonl.py"]);
    await writeFile(join(runDir, validatorPath), MEKUGI_EXPORT_SCRIPTS["analyze_capture.py"]);
    const exportRoot = join(dirname(repositories[grokComparison ? "stock" : "current"]), "exports");
    mekugiExports = { capture: join(exportRoot, "capture.jsonl"), metrics: join(exportRoot, "metrics.json"),
      validator: { path: validatorPath, sha256: await sha256(join(runDir, validatorPath)) },
      reader: { path: readerPath, sha256: await sha256(join(runDir, readerPath)) } };
  }
  const mekugiExportsByArm: RunState["mekugi_exports_by_arm"] = pairedExports && mekugiExports
    ? Object.fromEntries(keys.filter((_, index) => !customArms || customArms[index]!.launcher === "mekugi").map(arm => [arm, {
      ...mekugiExports!, capture: join(dirname(repositories[arm]), "exports/capture.jsonl"), metrics: join(dirname(repositories[arm]), "exports/metrics.json"),
    }])) : undefined;
  if (pairedExports) mekugiExports = undefined;

  let protectedRuntime: RunState["protected_runtime"];
  if (options.protectMekugi) {
    const scripts = [];
    await mkdir(join(runDir, "snapshots/runtime/isolation"), { recursive: true });
    for (const name of ISOLATION_SCRIPTS) {
      const path = `snapshots/runtime/isolation/${name}`;
      await writeFile(join(runDir, path), MEKUGI_ISOLATION_SCRIPTS[name]);
      await chmod(join(runDir, path), 0o755);
      scripts.push({ path, sha256: await sha256(join(runDir, path)) });
    }
    protectedRuntime = { boundary: "direct-egress-vs-router-only", scripts };
  }
  const state: RunState = {
    profile,
    comparison,
    network_policy: networkPolicy,
    auto_compact_limit: options.autoCompactLimit,
    mekugi_flags: mekugiFlags,
    protected_runtime: protectedRuntime,
    mekugi_build: buildProvenance,
    mekugi_exports: mekugiExports,
    mekugi_exports_by_arm: mekugiExportsByArm,
    submodules,
    schema_version: 1,
    home_storage: "docker-cow",
    id: basename(runDir),
    created_at: new Date().toISOString(),
    status: "prepared",
    source: { path: source, base_commit: base, base_tree: tree, source_timestamp: sourceTimestamp, forbidden_commit: options.forbiddenCommit },
    task: { path: "control/task.md", sha256: await sha256(join(runDir, "control/task.md")) },
    task_pack: pack ? { id: pack.manifest.id, path: "evaluator/task-pack.json", sha256: await sha256(join(runDir, "evaluator/task-pack.json")) } : undefined,
    upstream_reference: upstreamReference,
    criteria: preparedCriteria ? { path: "evaluator/criteria.json", sha256: await sha256(join(runDir, "evaluator/criteria.json")), contract: preparedCriteria } : undefined,
    image: options.image,
    image_id: imageCodex.imageId,
    execution: { model, reasoning_effort: reasoningEffort, service_tier: serviceTier, current_launcher: currentLauncher, ...(options.codexProfile ? { profile: options.codexProfile } : {}) },
    resource_limits: { cpus: options.cpus, memory: options.memory, pids_limit: pidsLimit },
    timeout_seconds: options.timeoutSeconds,
    ...(runawayGuard ? { runaway_guard: runawayGuard } : {}),
    setup_revisions: setupRevisions,
    arm_settings: armSettings,
    arm_configurations: customArms?.map((arm, index) => ({ ...arm, setup_commit: revisions![index]! })),
    snapshot_manifest: relative(runDir, snapshotManifest),
    current_snapshot: { captured_at: snapshotDocument.created_at, manifest_sha256: await sha256(snapshotManifest) },
    runtime_tools: {
      bun: bunBinary, bun_sha256: await sha256(bunBinary), shared_binaries: true,
      ...imageCodex.tools,
      current_setup_installs: isolatedFromCurrentTools ? relative(runDir, currentSetupInstalls) : currentSetupInstalls,
      current_setup_files: relative(runDir, currentSetupFiles), current_setup_files_sha256: await sha256(currentSetupFiles),
      current_setup_mise_sha256: miseSha256,
      current_setup_mise_source: miseBinary,
      mekugi_exec_source: mekugiExec ? "snapshots/runtime/mekugi-exec" : undefined, mekugi_exec_sha256: mekugiExecSha256,
      mekugi_source: frozenMekugi, mekugi_sha256: mekugiSha256, mekugi_in_image: needsMekugi || undefined,
      mekugi_runtime: mekugiRuntime,
      grok_source: grokBinary, grok_sha256: grokSha256, grok_version: grokVersion,
    },
    operator: { uid: 1000, gid: 1000 },
    arms: customArms ? Object.fromEntries(keys.map((arm, index) => [arm, { repository: repositories[arm], home_template: `snapshots/${arm}/home/ubuntu`, launcher: customArms[index]!.launcher }])) : {
      stock: { repository: repositories.stock, home_template: (comparison === "same-setup" || pairedComparison) ? "snapshots/current/home/ubuntu" : grokComparison ? "snapshots/stock-mekugi/home/ubuntu" : "snapshots/stock/home/ubuntu" },
      current: { repository: repositories.current, home_template: grokComparison ? "snapshots/stock-grok/home/ubuntu" : comparison === "stock-mekugi" ? "snapshots/stock-mekugi/home/ubuntu" : "snapshots/current/home/ubuntu" },
    },
  };
  validateArmSettings(state);
  for (const [arm, settings] of Object.entries(armSettings ?? {})) if (settings.skills) await validateSkillSelection(join(runDir, state.arms[arm].home_template), settings.skills);
  await writeState(runDir, state);
  return runDir;
}
