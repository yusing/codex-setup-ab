#!/usr/bin/env bun
import { parseArmImports } from "./control";
import { parseArmConfigurations } from "./arms";
import { CODEX_MODELS, DEFAULT_CODEX_MODEL, REASONING_EFFORTS } from "./types";
import { BOOLEAN_FLAGS, COMMAND_OPTIONS } from "./cli-options";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { validateMekugiFlags } from "./mekugi";
import { prepareTrials, reportTrials, runTrials } from "./trials";
import { prepareSuite, reportSuite, runSuite } from "./suite";
import { prepare } from "./prepare";
import { preflightRun } from "./runner";
import { remeterRun } from "./remeter";
import { finishBenchmark, reevaluateBenchmark, runBenchmark } from "./workflow";
import { judgeRun } from "./judge";
import { buildReport, invalidateRun } from "./report";
import { runLaunch } from "./launch";
import { serveWorkbench } from "./web-server";
import { configureFixedVerifierRun, runFixedVerifiersUnlocked, verifyFixedArm } from "./fixed-workflow";
import { withRunLock } from "./state";
import { parseEgressAllowlist, parseNetworkPolicyMode } from "./egress-proxy";

export const VERSION = "0.1.1";

const HELP = `codex-ab ${VERSION}

  serve [--host ADDRESS] [--port PORT]
                                   Open the human workbench (default 127.0.0.1:4849)
  launch [--preset NAME] [--task NAME] [--prepare-only]
         [--model NAME] [--reasoning-effort LEVEL]
         [--import-arms JSON] [--count N] [--order concurrent|alternating] [--confirm-paid-inference]
                                   Agent-directed preset launch with the existing path overrides

Prepare, run, grade, blindly judge, and report isolated Codex pairs or a pinned trial set.

Usage:
  codex-ab prepare [options]
  codex-ab prepare-trials --run-dir DIR --count N [--order concurrent|alternating] [--output-parent DIR] [--docker-bin FILE]
  codex-ab prepare-suite --suite FILE --sources-file FILE --count N [--comparison stock-current] [options]
  codex-ab run-suite --suite-run DIR --confirm-paid-inference [--auth-file FILE]
  codex-ab report-suite --suite-run DIR
  codex-ab run-trials --trial-set DIR --confirm-paid-inference [--auth-file FILE] [--docker-bin FILE]
  codex-ab report-trials --trial-set DIR
  codex-ab preflight --run-dir DIR [--docker-bin FILE]
  codex-ab configure-fixed --run-dir DIR --config FILE --task-dir DIR [--prompt-path instruction.md]
  codex-ab verify-fixed --run-dir DIR [--docker-bin FILE]
  codex-ab verify-fixed --run-dir DIR --arm NAME --config FILE --task-dir DIR [--prompt-path instruction.md]
  codex-ab run --run-dir DIR --confirm-paid-inference [--import-arms JSON] [options]
  codex-ab finish --run-dir DIR --confirm-paid-inference [--recover-judge] [options]
  codex-ab reevaluate --run-dir SOURCE [--output-parent DIR] --confirm-paid-inference [options]
  codex-ab judge --run-dir DIR --confirm-paid-inference [options]
  codex-ab remeter --run-dir DIR --exclusions FILE
  codex-ab first-request-diff --run-dir DIR [--arm NAME]
             [--against-run DIR] [--against-arm NAME]
  codex-ab report --run-dir DIR [--output-dir DIR]
  codex-ab invalidate --run-dir DIR --reason TEXT

Reevaluation creates an independent comparison from all arms in a complete sealed run.
It reruns evaluator tests and paid judges, preserving implementation measurements without launching implementation agents.

Import options (launch or run):
  --import-arms JSON   [{"target_arm":"stock","run_dir":"/previous/run","arm":"current"}]
                       import selected published arms; execute only the remaining slots
  --evaluation-mode MODE  reuse (default with imports) or fresh
  --evaluation-baselines JSON  Fresh arm to imported slot, e.g. {"current":"stock"}

Prepare options:
  --profile NAME        mekugi (default), godoxy-icons, skills-mgr-bundle, or task
  -p, --codex-profile N Codex/Mekugi provider profile (<name>.config.toml)
  --model NAME          Codex comparisons: ${CODEX_MODELS.map(({ id }) => id === DEFAULT_CODEX_MODEL ? `${id} (default)` : id).join(", ")}
  --parallel-work       ask both agents to delegate independent work in parallel
  --reasoning-effort N   ${REASONING_EFFORTS.join(", ")}
  --source DIR          source Git repository
  --base SHA            exact shallow base commit
  --forbidden SHA       future/oracle commit that arms must not contain
  --task FILE           task prompt
  --task-pack FILE      portable pinned manifest; requires --source; owns task/base/criteria
  --criteria FILE       predetermined behavioral contract; defaults to task profile
  --output-parent DIR   parent for mktemp run directory (default system temp)
  --current-home DIR    configuration Git repository root (default current home)
  --runtime-home DIR    installed tools and runtime supplements (default current-home)
  --setup-a-commit REF  baseline setup commit in --current-home (setup-commits)
  --setup-b-commit REF  treatment setup commit in --current-home (setup-commits)
  --review-treatment DIR  four-file reviewer overlay applied only to the current snapshot
  --arm-settings JSON  per-arm model, reasoning, resources, Mekugi flags and setup skills
  --arms JSON          ordered custom launcher/setup configurations
  --comparison NAME    stock-current (default), custom, setup-commits, same-setup, stock-mekugi, codex-mekugi-grok, or duplicate-output
  --auto-compact-limit N shared positive token limit for both stock-mekugi arms
  --mekugi-flags JSON   explicit Mekugi --flag=value array, before codex
  --protect-mekugi      protect B's capture/runtime; A retains direct provider networking
  --mekugi-build DIR    captured build bundle; selects its Mekugi executable and source
  --mekugi-source DIR   select Mekugi export validation; runner bundles validators
  --current-launcher N  codex (default; same-setup uses mekugi) or mekugi
  --mekugi-bin FILE     Mekugi executable used by --current-launcher mekugi
  --grok-bin FILE       Grok executable used by --comparison codex-mekugi-grok
  --bun-bin FILE        host Bun 1.4+ executable recorded as preparation provenance
  --image NAME          prebuilt bare-Codex image (default codex-ab:0.1.0)
  --timeout SECONDS     per agent and judge launch (default 1800)
  --cpus COUNT          identical per-container CPU limit (default 2)
  --memory LIMIT        identical per-container memory limit (default 4g)
  --pids-limit N        identical per-container PID limit (default 512, min 16)
  --max-turns N         optional runaway guard turn ceiling per candidate
  --max-total-tokens N  optional runaway guard cumulative token ceiling per candidate
  --stuck-loop-limit N  optional consecutive identical error cutoff (0 disables)
  --network-policy MODE closed-book (default; provider-allowlist proxy) or online-unrestricted
  --egress-allowlist H  comma-separated hostnames added to the closed-book provider allowlist

Run/judge options (run includes automatic source assessment and reporting):
  --grok-auth-file FILE Grok OAuth store copied privately into isolated homes
  --auth-file FILE      auth copied privately into isolated homes
  --docker-bin FILE     Docker-compatible fixture or executable
  --arms JSON           custom composition: [{"launcher":"codex","setup_commit":"HEAD"}, ...]
  --arm NAME            run only the selected retained arm key (run only; default is all)
  --control-run DIR     reuse original stock from a completed run; execute only current
  --control-bundle-sha256 HEX  required published SHA-256 of control bundle/MANIFEST.sha256

Report options:
  --output-dir DIR      export outside the source run without changing its reports or state
  --source-assessments FILE  include recorded supplemental assessments inline; never reruns judging

Started or finished commands are never resumed or restarted except for the explicit, audited judge recovery (finish --recover-judge).
Within an active judge command, Sol capacity errors retry twice (5s, 15s), preserving all attempts.
Test execution and accounting are programmatic; semantic harness authors and source judges use additional model calls.
Run and judge require the explicit model-execution confirmation flag.
`;

function options(command: string, args: string[]): Record<string, string | boolean> {
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) throw new Error(`unknown command: ${command}`);
  const parsed: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    let key: string;
    let separator: number;
    let inlineValue: string | undefined;
    if (item === "-p" || item.startsWith("-p=")) {
      key = "codex-profile";
      separator = item.indexOf("=");
      inlineValue = separator >= 0 ? item.slice(separator + 1) : undefined;
    } else {
      if (!item.startsWith("--")) throw new Error(`unexpected argument: ${item}`);
      separator = item.indexOf("=");
      key = item.slice(2, separator < 0 ? undefined : separator);
      inlineValue = separator >= 0 ? item.slice(separator + 1) : undefined;
    }
    if (!COMMAND_OPTIONS[command].includes(key)) throw new Error(`unknown option for ${command}: ${item}`);
    if (Object.hasOwn(parsed, key)) throw new Error(`duplicate option: ${item}`);
    if (BOOLEAN_FLAGS.has(key)) {
      if (separator >= 0) throw new Error(`${item} does not accept a value`);
      parsed[key] = true; continue;
    }
    const value = separator >= 0 ? inlineValue : args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${item} requires a value`);
    parsed[key] = value;
  }
  return parsed;
}

function string(o: Record<string, string | boolean>, key: string, fallback?: string): string {
  const value = o[key] ?? fallback;
  if (typeof value !== "string") throw new Error(`--${key} is required`);
  return value;
}

function parseOptionalInteger(o: Record<string, string | boolean>, key: string, min: number): number | undefined {
  if (o[key] === undefined) return undefined;
  const value = Number(string(o, key));
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`--${key} must be an integer >= ${min}`);
  }
  return value;
}

function parseRunawayGuardOptions(o: Record<string, string | boolean>): import("./types").RunawayGuardConfig | undefined {
  const maxTurns = parseOptionalInteger(o, "max-turns", 1);
  const maxTotalTokens = parseOptionalInteger(o, "max-total-tokens", 1);
  const repeatedErrorLimit = parseOptionalInteger(o, "stuck-loop-limit", 0);
  const config: import("./types").RunawayGuardConfig = {};
  if (maxTurns !== undefined) config.max_turns = maxTurns;
  if (maxTotalTokens !== undefined) config.max_total_tokens = maxTotalTokens;
  if (repeatedErrorLimit !== undefined && repeatedErrorLimit > 0) config.repeated_error_limit = repeatedErrorLimit;
  return Object.keys(config).length > 0 ? config : undefined;
}

export function parseMekugiFlags(value: string): string[] {
  return validateMekugiFlags(JSON.parse(value));
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") { process.stdout.write(HELP); return 0; }
  if (argv[0] === "--version" || argv[0] === "-V") { process.stdout.write(`${VERSION}\n`); return 0; }
  const command = argv[0];
  const o = options(command, argv.slice(1));
  if (command === "serve") {
    const port = Number(string(o, "port", "4849"));
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("--port must be an integer from 1 to 65535");
    const workbench = serveWorkbench(port, string(o, "host", "127.0.0.1"));
    const stop = () => { void workbench.shutdown().then(() => process.exit(0)); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    return 0;
  }
  if (command === "launch") {
    await runLaunch(o);
    return 0;
  }
  if (command === "prepare") {
    if (o.profile === "skills-mgr-bundle" && ["source", "base", "forbidden", "task", "criteria"].some(key => typeof o[key] !== "string")) {
      throw new Error("skills-mgr-bundle requires explicit --source, --base, --forbidden, --task, and --criteria");
    }
    if (o["task-pack"] && (typeof o.source !== "string" ||
        ["base", "forbidden", "task", "criteria", "profile"].some(key => o[key] !== undefined))) {
      throw new Error("--task-pack requires --source and cannot override its base, forbidden, task, criteria, or profile");
    }
    if (o["mekugi-build"] && ["mekugi-bin", "mekugi-source"].some(key => o[key] !== undefined)) {
      throw new Error("--mekugi-build owns its executable and source; do not override them");
    }
    const timeout = Number(string(o, "timeout", "1800"));
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("--timeout must be a positive integer");
    const pidsLimit = parseOptionalInteger(o, "pids-limit", 16);
    const runawayGuard = parseRunawayGuardOptions(o);
    const runDir = await prepare({
      profile: string(o, "profile", o.criteria ? "task" : "mekugi") as import("./types").BenchmarkProfile,
      codexProfile: o["codex-profile"] as string | undefined,
      model: o.model as import("./types").BenchmarkModel | undefined,
      parallelWork: o["parallel-work"] === true,
      reasoningEffort: string(o, "reasoning-effort", o.comparison === "codex-mekugi-grok" ? "high" : "medium") as import("./types").ReasoningEffort,
      source: string(o, "source", ""), baseCommit: string(o, "base", ""),
      forbiddenCommit: string(o, "forbidden", ""), taskPath: string(o, "task", ""),
      taskPackPath: o["task-pack"] as string | undefined,
      criteriaPath: o.criteria as string | undefined,
      outputParent: o["output-parent"] as string | undefined,
      armSettings: o["arm-settings"] ? JSON.parse(string(o, "arm-settings")) : undefined,
      arms: o.arms ? parseArmConfigurations(JSON.parse(String(o.arms))) : undefined,
      setupACommit: o["setup-a-commit"] as string | undefined, setupBCommit: o["setup-b-commit"] as string | undefined,
      reviewTreatment: o["review-treatment"] as string | undefined,
      comparison: string(o, "comparison", "stock-current") as import("./types").Comparison,
      autoCompactLimit: o["auto-compact-limit"] === undefined ? undefined : Number(o["auto-compact-limit"]),
      mekugiFlags: o["mekugi-flags"] ? parseMekugiFlags(string(o, "mekugi-flags")) : undefined,
      currentLauncher: o["current-launcher"] as import("./types").CodexLauncher | undefined,
      protectMekugi: o["protect-mekugi"] === true,
      mekugiBuild: o["mekugi-build"] as string | undefined,
      mekugiSource: o["mekugi-source"] as string | undefined,
      mekugiBinary: o["mekugi-bin"] as string | undefined,
      grokBinary: o["grok-bin"] as string | undefined,
      currentHome: string(o, "current-home", homedir()), runtimeHome: o["runtime-home"] as string | undefined, image: string(o, "image", "codex-ab:0.1.0"),
      cpus: string(o, "cpus", "2"), memory: string(o, "memory", "4g"), pidsLimit, timeoutSeconds: timeout, runawayGuard,
      dockerBin: o["docker-bin"] as string | undefined,
      bunBinary: o["bun-bin"] as string | undefined,
      networkPolicy: o["network-policy"] ? parseNetworkPolicyMode(string(o, "network-policy")) : undefined,
      egressAllowlist: o["egress-allowlist"] ? parseEgressAllowlist(string(o, "egress-allowlist")) : undefined,
    });
    process.stdout.write(`${runDir}\n`);
    return 0;
  }
  if (command === "prepare-trials") {
    const order = string(o, "order", "concurrent");
    if (order !== "concurrent" && order !== "alternating") throw new Error("--order must be concurrent or alternating");
    process.stdout.write(`${await prepareTrials({ runDir: string(o, "run-dir"), count: Number(string(o, "count")),
      schedule: order, outputParent: o["output-parent"] as string | undefined, dockerBin: o["docker-bin"] as string | undefined })}\n`);
    return 0;
  }
  if (command === "configure-fixed") {
    await configureFixedVerifierRun({ runDir: string(o, "run-dir"), configPath: string(o, "config"), taskDir: string(o, "task-dir"), promptPath: o["prompt-path"] as string | undefined });
    process.stdout.write("Pinned original verifier configured; no model calls made.\n");
    return 0;
  }
  if (command === "verify-fixed") {
    const runDir = resolve(string(o, "run-dir"));
    if (o.arm || o.config || o["task-dir"]) {
      await verifyFixedArm({ runDir, arm: string(o, "arm"), configPath: string(o, "config"), taskDir: string(o, "task-dir"),
        promptPath: o["prompt-path"] as string | undefined, dockerBin: o["docker-bin"] as string | undefined });
    } else await withRunLock(runDir, () => runFixedVerifiersUnlocked(runDir, string(o, "docker-bin", process.env.CODEX_AB_DOCKER_BIN ?? "docker")));
    const paths = await buildReport(runDir);
    process.stdout.write(`${paths.markdownPath}\n`);
    return 0;
  }
  if (command === "prepare-suite") {
    const comparison = string(o, "comparison", "stock-current");
    const order = string(o, "order", "alternating");
    if (comparison !== "stock-current") throw new Error("suite comparison must be stock-current");
    if (order !== "concurrent" && order !== "alternating") throw new Error("suite order must be concurrent or alternating");
    const count = Number(string(o, "count"));
    const timeout = Number(string(o, "timeout", "1800"));
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("suite timeout must be a positive integer");
    const pidsLimit = parseOptionalInteger(o, "pids-limit", 16);
    const runawayGuard = parseRunawayGuardOptions(o);
    process.stdout.write(`${await prepareSuite({ manifestPath: string(o, "suite"), sourcesPath: string(o, "sources-file"),
      comparison, count, schedule: order, outputParent: o["output-parent"] as string | undefined,
      dockerBin: o["docker-bin"] as string | undefined,
      common: { currentHome: string(o, "current-home", homedir()), image: string(o, "image", "codex-ab:0.1.0"),
        cpus: string(o, "cpus", "2"), memory: string(o, "memory", "4g"), pidsLimit, timeoutSeconds: timeout, runawayGuard,
        reasoningEffort: "medium",
        reviewTreatment: o["review-treatment"] as string | undefined,
        mekugiFlags: o["mekugi-flags"] ? parseMekugiFlags(string(o, "mekugi-flags")) : undefined,
        mekugiSource: o["mekugi-source"] as string | undefined, mekugiBuild: o["mekugi-build"] as string | undefined,
        mekugiBinary: o["mekugi-bin"] as string | undefined,
        bunBinary: o["bun-bin"] as string | undefined,
        networkPolicy: o["network-policy"] ? parseNetworkPolicyMode(string(o, "network-policy")) : undefined,
        egressAllowlist: o["egress-allowlist"] ? parseEgressAllowlist(string(o, "egress-allowlist")) : undefined } })}\n`);
    return 0;
  }
  if (command === "run-suite") {
    if (o["confirm-paid-inference"] !== true) throw new Error("run-suite launches model inference; pass --confirm-paid-inference");
    process.stdout.write(`${await runSuite({ directory: string(o, "suite-run"),
      authFile: string(o, "auth-file", join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")),
      dockerBin: o["docker-bin"] as string | undefined })}\n`);
    return 0;
  }
  if (command === "report-suite") {
    process.stdout.write(`${await reportSuite(string(o, "suite-run"))}\n`);
    return 0;
  }
  if (command === "run-trials") {
    if (o["confirm-paid-inference"] !== true) throw new Error("run-trials launches model inference; pass --confirm-paid-inference to confirm intentional execution");
    process.stdout.write(`${await runTrials({ directory: string(o, "trial-set"),
      authFile: string(o, "auth-file", join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")),
      grokAuthFile: o["grok-auth-file"] as string | undefined,
      dockerBin: o["docker-bin"] as string | undefined })}\n`);
    return 0;
  }
  if (command === "report-trials") {
    process.stdout.write(`${await reportTrials(string(o, "trial-set"))}\n`);
    return 0;
  }
  if (command === "reevaluate") {
    if (o["confirm-paid-inference"] !== true) throw new Error("reevaluate launches paid evaluator inference; pass --confirm-paid-inference");
    process.stdout.write(`${await reevaluateBenchmark({ runDir: string(o, "run-dir"), outputParent: o["output-parent"] as string | undefined,
      authFile: string(o, "auth-file", join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")),
      dockerBin: o["docker-bin"] as string | undefined })}\n`);
    return 0;
  }
  if (command === "run" || command === "judge" || command === "finish") {
    if (o["confirm-paid-inference"] !== true) throw new Error(`${command} launches model inference; pass --confirm-paid-inference to confirm intentional execution`);
    const runDir = string(o, "run-dir");
    const auth = string(o, "auth-file", join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"));
    if (command === "run") {
      const arm = o.arm === undefined ? undefined : string(o, "arm");

      await runBenchmark({ runDir, authFile: auth, grokAuthFile: o["grok-auth-file"] as string | undefined, dockerBin: o["docker-bin"] as string | undefined, arm,
        importArms: o["import-arms"] ? parseArmImports(JSON.parse(String(o["import-arms"]))) : undefined,
        evaluationMode: o["evaluation-mode"] as string | undefined,
        evaluationBaselines: o["evaluation-baselines"] ? JSON.parse(String(o["evaluation-baselines"])) : undefined,
        controlRun: o["control-run"] as string | undefined, controlBundleSha256: o["control-bundle-sha256"] as string | undefined });
    }
    else if (command === "finish") await finishBenchmark({ runDir, authFile: auth, dockerBin: o["docker-bin"] as string | undefined, recoverJudge: o["recover-judge"] === true });
    else await judgeRun(runDir, auth, o["docker-bin"] as string | undefined);
    process.stdout.write(`${resolve(runDir)}\n`);
    return 0;
  }
  if (command === "preflight") {
    await preflightRun(string(o, "run-dir"), o["docker-bin"] as string | undefined);
    process.stdout.write(`${resolve(string(o, "run-dir"))}\n`);
    return 0;
  }
  if (command === "remeter") {
    process.stdout.write(`${await remeterRun(string(o, "run-dir"), string(o, "exclusions"))}\n`);
    return 0;
  }
  if (command === "first-request-diff") {
    const { firstRequestDiff } = await import("./first-request-diff");
    const run = string(o, "run-dir");
    process.stdout.write(await firstRequestDiff(run, string(o, "arm", "current"),
      string(o, "against-run", run),
      string(o, "against-arm", o["against-run"] ? "current" : "stock")));
    return 0;
  }
  if (command === "report") {
    const result = await buildReport(string(o, "run-dir"), { outputDirectory: o["output-dir"] as string | undefined, sourceAssessmentsFile: o["source-assessments"] as string | undefined });
    process.stdout.write(`${result.markdownPath}\n`);
    return 0;
  }
  if (command === "invalidate") {
    const runDir = string(o, "run-dir");
    await invalidateRun(runDir, [string(o, "reason")]);
    process.stdout.write(`${resolve(runDir)}\n`);
    return 0;
  }
  throw new Error(`unknown command: ${command}`);
}

if (import.meta.main) {
  main().then(code => { if (process.argv[2] !== "serve") process.exit(code); }).catch(error => { process.stderr.write(`codex-ab: ${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); });
}
