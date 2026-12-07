import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { judgeOutputSchema, judgeRun, mappedWinner, validateJudgePass } from "./judge";
import { buildReport, invalidateRun } from "./report";
import { MEKUGI_EXPORT_SCRIPTS } from "./support/mekugi";
import { readState, sha256, writeState } from "./state";
import { CURRENT_SCORE_RUBRIC, LEGACY_SCORE_RUBRIC, SCORING_CATALOG, qualityAspectKeys, type ArmName, type ArmResult, type CommandEvidence, type JudgeReport, type RunState } from "./types";
import { verifiedBehaviorFixture } from "./test-support/behavioral-evidence";
import type { PricingSnapshot } from "./usage";

let root: string;

async function file(path: string, contents: string, mode?: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents, mode === undefined ? undefined : { mode });
}

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "codex-ab-judge-test-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function command(name: string, exitCode = 0): CommandEvidence {
  return { command: name, started_at: "2026-09-09T00:00:00.000Z", elapsed_ms: 250, exit_code: exitCode, stdout: `${name} in evaluator/stock at ${root}\n`, stderr: "" };
}

function armResult(arm: ArmName, passed: boolean): ArmResult {
  const assessed = { criterion: "behavior", status: passed ? "pass" as const : "fail" as const,
    basis: "executed" as const, reasoning: "Executed behavioral check", execution: command("node --test", passed ? 0 : 1) };
  const existing = { ...assessed, criterion: "__existing_tests" };
  return {
    arm, anonymous_id: arm === "stock" ? "candidate-1" : "candidate-2", container: `container-${arm}`,
    started_at: "2026-09-09T00:00:00.000Z", finished_at: "2026-09-09T00:00:01.000Z", agent_elapsed_ms: arm === "stock" ? 1000 : 1250,
    exit_code: 0, timed_out: false, canceled: false, patch_path: `artifacts/${arm}/changes.patch`, stdout_path: `artifacts/${arm}/codex.jsonl`, stderr_path: `artifacts/${arm}/codex.stderr`,
    changed_files: [`${arm}.ts`],
    grade: { preparation: command("prepare"), router_suite: command("router", passed ? 0 : 1), elapsed_ms: 750, passed,
      semantic: { "pass-1": [assessed], "pass-1-existing": [existing], "pass-2": [assessed], "pass-2-existing": [existing] } },
  };
}

async function verifyFixtureArm(run: string, state: RunState, arm: ArmName): Promise<void> {
  const result = state.results![arm]!;
  result.grade!.semantic = verifiedBehaviorFixture(state, result.grade!.passed);
  result.capture_identity = { status: "verified", manifest_path: `artifacts/${arm}/candidate-manifest.json`, tree: "fixture-tree", patch_sha256: "fixture-patch" };
  await file(join(run, result.capture_identity.manifest_path), JSON.stringify({ fixture: "model-free synthetic capture identity" }));
}

const pricing: PricingSnapshot = {
  fetched_at: "2026-09-09T00:00:00.000Z", source: "fallback", catalog_url: "fixture://pricing",
  assumptions: ["fixture list prices"], warnings: [],
  models: Object.fromEntries(["gpt-6-astra", "gpt-6.1-sol", "gpt-5.6-sol"].map(model => [model, {
    model_id: model, source: `fixture:${model}`, prompt: 0.000001, completion: 0.000002,
    input_cache_read: 0.0000001, input_cache_write: 0.00000125, overrides: [],
  }])),
};

async function usageSession(codexHome: string, id: string, model: string, base = 10): Promise<void> {
  const usage = { input_tokens: base, cached_input_tokens: 2, cache_write_input_tokens: 1, output_tokens: 4, reasoning_output_tokens: 2, total_tokens: base + 4 };
  const events = [
    { type: "session_meta", payload: { id } },
    { type: "turn_context", payload: { model } },
    { type: "token_usage_record", payload: { thread_id: id, response_id: `response-${id}`, usage } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: `command-${id}`, duration: { secs: 1, nanos: 0 } } } },
  ];
  await file(join(codexHome, "sessions", `${id}.jsonl`), `${events.map(event => JSON.stringify(event)).join("\n")}\n`);
}

async function fixtureRun(stockPassed = true, currentPassed = true): Promise<{ run: string; auth: string }> {
  const run = join(root, "run");
  await file(join(run, "control/task.md"), "Implement the requested behavior.\n");
  await file(join(run, "artifacts/stock/changes.patch"), "stock patch evidence\n");
  await file(join(run, "artifacts/current/changes.patch"), "current patch evidence\n");
  await file(join(run, "snapshots/stock/home/ubuntu/.codex/config.toml"), 'model = "gpt-6-astra"\n');
  await usageSession(join(run, "arms/stock/home/ubuntu/.codex"), "stock-agent", "gpt-6-astra", 20);
  await usageSession(join(run, "arms/current/home/ubuntu/.codex"), "current-agent", "gpt-6-astra", 30);
  const state: RunState = {
    schema_version: 1, id: "fixture-run", created_at: "2026-09-09T00:00:00.000Z", status: "complete",
    source: { path: "/source", base_commit: "base", base_tree: "tree", source_timestamp: 1, forbidden_commit: "future" },
    task: { path: "control/task.md", sha256: "task" },
    criteria: { path: "evaluator/criteria.json", sha256: "criteria",
      contract: { schema: "codex-ab.criteria.v1", task_sha256: "task",
        criteria: [{ id: "behavior", description: "Required behavior" }],
        preparation: "true", existing_tests: "true", qualification: "not-run" } },
    image: "codex-ab:test", image_id: "sha256:immutable-test-image",
    execution: { model: "gpt-6-astra", reasoning_effort: "medium", service_tier: "priority" },
    operator: { uid: 1000, gid: 1000 },
    resource_limits: { cpus: "2", memory: "4g" }, timeout_seconds: 5, snapshot_manifest: "snapshots/manifest.json",
    runtime_tools: { bun: "runtime/bun", bun_sha256: "bun", codex_source: "/codex", codex_version: "codex-cli 0.153.4", codex_sha256: "codex" },
    arms: { stock: { repository: "arms/stock/repo", home_template: "snapshots/stock/home/ubuntu" }, current: { repository: "arms/current/repo", home_template: "snapshots/current/home/ubuntu" } },
    arm_attempts: {
      stock: { codex_home: "arms/stock/home/ubuntu/.codex", container: "container-stock", started_at: "2026-09-09T00:00:00.000Z", finished_at: "2026-09-09T00:00:01.000Z", status: "stopped" },
      current: { codex_home: "arms/current/home/ubuntu/.codex", container: "container-current", started_at: "2026-09-09T00:00:00.000Z", finished_at: "2026-09-09T00:00:01.000Z", status: "stopped" },
    },
    pricing, results: { stock: armResult("stock", stockPassed), current: armResult("current", currentPassed) },
  };
  await verifyFixtureArm(run, state, "stock");
  await verifyFixtureArm(run, state, "current");
  await writeState(run, state);
  const auth = join(root, "auth.json");
  await file(auth, "{}\n", 0o600);
  await chmod(auth, 0o600);
  return { run, auth };
}

test("Mekugi native cost is retained separately from captured list-price comparison", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.execution.current_launcher = "mekugi";
  delete (state.pricing as PricingSnapshot).models["gpt-6.1-sol"];
  await writeState(run, state);
  await usageSession(join(run, "arms/current/home/ubuntu/.codex"), "current-agent", "gpt-6.1-sol", 30);
  await file(join(run, state.results!.current!.stdout_path), `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Router session usage · Main turn: 30 in / 4 out, $0.1234 · Total: 30 in / 4 out, $0.1234" } })}\n`);
  const direct = (await Bun.file((await buildReport(run)).jsonPath).json()).arms;
  expect(direct.current.usage.totals.estimated_api_usd).toBeNull();
  expect(direct.current.usage.recorded_api_usd).toBe(0.1234);
  expect(direct.current.usage.totals.total_tokens).toBe(34);
  expect(direct.current.usage.complete).toBe(false);
  expect(direct.current.usage.agents[0].estimated_api_usd).toBeNull();
  expect(direct.stock.usage.totals.estimated_api_usd).not.toBeNull();
});

test("separate report operations remeasure changed evidence and recorded prices", async () => {
  const { run } = await fixtureRun();
  const first = await Bun.file((await buildReport(run)).jsonPath).json();
  await usageSession(join(run, "arms/current/home/ubuntu/.codex"), "current-agent", "gpt-6-astra", 60);
  const state = await readState(run);
  const prices = state.pricing as PricingSnapshot;
  prices.models["gpt-6-astra"]!.prompt *= 2;
  await writeState(run, state);
  for (const options of [{ outputDirectory: join(root, "export") }, {}]) {
    const refreshed = await Bun.file((await buildReport(run, options)).jsonPath).json();
    expect(refreshed.arms.current.usage.totals.input_tokens).toBe(60);
    expect(refreshed.arms.current.usage.totals.estimated_api_usd).toBeGreaterThan(first.arms.current.usage.totals.estimated_api_usd);
    expect(refreshed.pricing).toEqual(prices);
  }
});

test("missing selected result leaves faster-arm timing unavailable without implying incompatible timing sources", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.selected_arms = ["stock", "current"];
  delete state.results!.current;
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.agent_timing.sources).toEqual({ stock: "native-controller", current: null });
  expect(report.efficiency.faster).toBeNull();
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("Faster arm: **not available**");
  expect(markdown).not.toContain("incompatible timing sources");
});

test("recovered results disclose cancellation and keep incompatible duration comparisons unavailable", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  state.results!.current!.agent_elapsed_ms = 944292;
  state.results!.current!.recovery = { source_run_id: "stopped-source", source_arm: "current", collected_at: "2026-10-30T08:00:00.000Z",
    container_id: "completed-container", timing_source: "docker-inspect", controller_elapsed_available: false,
    caveats: ["The user canceled the original controller; subsequent successful container completion does not erase the cancellation. <private>"], files: [] };
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.measurement_complete).toBe(true);
  expect(report.recovery.current).toEqual(state.results!.current!.recovery);
  expect(report.agent_timing).toMatchObject({ sources: { stock: "native-controller", current: "docker-inspect" }, comparison_available: false });
  expect(report.efficiency.faster).toBeNull();
  expect(report.efficiency.lower_estimated_cost).toBe("none");
  expect(report.evidence_dimensions.stock.request_coverage).toBe("unverified");
  expect(report.current_minus_stock_percent.agent_elapsed_ms).toBeNull();
  expect(report.current_minus_stock_percent.total_tokens).not.toBeNull();
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("**Recovered evidence**");
  expect(markdown).toContain("944.292 (Docker container duration)");
  expect(markdown).toContain("user canceled the original controller");
  expect(markdown).toContain("Faster arm: **not available**");
  const source = (await readFile(join(import.meta.dir, "web/app.js"), "utf8")).replace(/\ninit\(\);\s*$/, "");
  const { runInNewContext } = await import("node:vm");
  // A stale report's numeric percentage must not override recovered timing provenance.
  report.baseline_differences_percent.current.agent_elapsed_ms = 123;
  const html = runInNewContext(source + "\nresultContent(input)", { input: { state, report, entry: { kind: "pair" } } });
  expect(html).toContain("Recovered evidence");
  expect(html).toContain("recovered Docker container duration");
  expect(html).toContain("user canceled the original controller");
  expect(html).toContain("&lt;private&gt;");
  expect(html).not.toContain("123%");
  delete state.results!.current!.grade;
  await writeState(run, state);
  expect((await Bun.file((await buildReport(run)).jsonPath).json()).measurement_complete).toBe(false);
});

test("report regeneration explains resource differences without another judge request", async () => {
  const { run } = await fixtureRun();
  const { jsonPath, markdownPath } = await buildReport(run);
  const report = await Bun.file(jsonPath).json();
  expect(report.resource_explanation[0].summary).toContain("10 more tokens");
  expect(report.resource_explanation[0].drivers.join(" ")).toContain("1 model request");
  expect(await readFile(markdownPath, "utf8")).toContain("Why token and request usage differs");
  expect((await readState(run)).judge).toBeUndefined();
});

test("native response reporting reconciles the full capture without claiming provider attempts", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.execution.current_launcher = "mekugi";
  const directory = "artifacts/current/mekugi";
  const validator = join(directory, "analyze_capture.py"), reader = join(directory, "benchmark_jsonl.py");
  const capture = join(directory, "capture.jsonl"), metrics = join(directory, "metrics.json");
  // A run prepared before native schema support keeps its original validator.
  await file(join(run, validator), [
    "import json",
    "def load_json(path): return json.loads(path.read_text())",
    "def validate_family(*_): raise ValueError('metrics have an unsupported schema')",
  ].join("\n"));
  await file(join(run, reader), MEKUGI_EXPORT_SCRIPTS["benchmark_jsonl.py"]);
  const counts = { input_tokens: 10, cached_input_tokens: 2, output_tokens: 4, reasoning_tokens: 1 };
  const thread_id = "current-agent", model = "gpt-6-astra", completed = 65;
  const records = Array.from({ length: completed }, (_, index) => ({
    schema_version: 7, capture_id: `response-${index}`, boundary: "native_response", thread_id, request_model: model,
    response_complete: true, response_status: "completed", duration_ms: 1, capture_error: "",
    usage: { ...counts, evidence_complete: true },
  }));
  const terminal = { schema_version: 7, capture_id: "terminal-failure", boundary: "native_turn", thread_id,
    response_complete: false, response_status: "failed", capture_error: "" };
  await file(join(run, capture), [...records, terminal].map(record => JSON.stringify(record)).join("\n") + "\n");
  const usage = { ...counts, uncached_input_tokens: 8, provider_attempts: 0,
    complete_attempts: 1, incomplete_attempts: 0, missing_attempts: 0 };
  const snapshot = {
    schema: "mekugi.native.responses.v1", mode: "native",
    capture: { records: completed + 1, write_errors: 0, dropped_exchange_details: 2 },
    requests: { retries: 0, logical: 0, provider_attempts: 0, completed, failed: 1 },
    usage: Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, value * completed])),
    exchanges: [
      ...records.slice(2).map((_, index) => ({ sequence: index + 3, thread_id, model, duration_ms: 1,
        response_complete: true, status: "completed", provider_attempts: [], usage })),
      { sequence: completed + 1, thread_id, duration_ms: 0, response_complete: false, status: "failed", provider_attempts: [] },
    ],
  };
  await file(join(run, metrics), JSON.stringify(snapshot));
  state.mekugi_exports = { capture, metrics,
    validator: { path: validator, sha256: await sha256(join(run, validator)) },
    reader: { path: reader, sha256: await sha256(join(run, reader)) },
  };
  await writeState(run, state);

  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.mekugi_diagnostics).toEqual({ status: "valid", metrics: snapshot });
  expect(report.arms.current.usage).toMatchObject({
    request_coverage: "unverified",
    agents: [{ method: "mekugi_capture.native_responses", request_count: completed }],
    totals: { input_tokens: 650, output_tokens: 260, total_tokens: 910 },
  });
  expect(report.arms.current.usage.journal).toBeUndefined();
  expect(report.evidence_dimensions.current.cost_ranking_eligible).toBe(false);
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("65 completed responses");
  expect(markdown).not.toContain("include validated provider attempts");
  expect(markdown).not.toContain("extra workflow turns");

  // Losing an older response outside the metrics history still invalidates the capture.
  await file(join(run, capture), [...records.slice(1), terminal].map(record => JSON.stringify(record)).join("\n") + "\n");
  const fallback = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(fallback.mekugi_diagnostics.status).toBe("unavailable");
  expect(fallback.arms.current.usage.agents[0].method).toBe("token_usage_record");
  expect(fallback.arms.current.usage.totals.total_tokens).toBe(34);

  const child = "capture.jsonl.runtimes/child/capture.jsonl";
  await file(join(run, capture), [...records, terminal].map(record => JSON.stringify(record)).join("\n") + "\n");
  await file(join(run, directory, child), JSON.stringify({ ...records[0], capture_id: "child-response" }) + "\n");
  await file(join(run, metrics), JSON.stringify({ schema: "mekugi.capture.family.v1", runtimes: [
    { capture: "capture.jsonl", metrics: snapshot },
    { capture: child, metrics: { ...snapshot, capture: { records: 1, write_errors: 0 },
      requests: { ...snapshot.requests, completed: 1, failed: 0 }, usage,
      exchanges: [{ ...snapshot.exchanges[0], sequence: 1 }] } },
  ] }));
  const family = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(family.arms.current.usage.agents[0].request_count).toBe(66);
  expect(family.arms.current.usage.totals.total_tokens).toBe(924);

  // Current native binaries publish counters, not a second copy of the capture.
  const compact = {
    schema: snapshot.schema, mode: snapshot.mode, requests: { completed: 1, failed: 0 },
    usage: { ...counts, uncached_input_tokens: 8, complete_attempts: 1, incomplete_attempts: 0,
      missing_attempts: 0, cached_observed: true, reasoning_observed: true,
      output_throughput: { output_tokens: 4, duration_ns: 1_000_000, measured_requests: 1 } },
  };
  const combined = { schema: "mekugi.capture.family.v1", runtimes: [
    { capture: "capture.jsonl", metrics: snapshot }, { capture: child, metrics: compact },
  ] };
  await file(join(run, metrics), JSON.stringify(combined));
  const native = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(native.mekugi_diagnostics.status).toBe("valid");
  expect(native.arms.current.usage.totals.total_tokens).toBe(924);
  compact.requests.completed++;
  await file(join(run, metrics), JSON.stringify(combined));
  const mismatch = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(mismatch.mekugi_diagnostics.reason).toContain("request totals do not reconcile");
});

test("validated journal evidence survives rollout accounting fallback for a capture thread mismatch", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.execution.current_launcher = "mekugi";
  const validator = "artifacts/current/mekugi/analyze_capture.py";
  const reader = "artifacts/current/mekugi/benchmark_jsonl.py";
  const capture = "artifacts/current/mekugi/capture.jsonl";
  const metricsPath = "artifacts/current/mekugi/metrics.json";
  await file(join(run, validator), [
    "import json",
    "def load_json(path): return json.loads(path.read_text())",
    "def validate_snapshot(metrics, *_):",
    "    assert metrics['schema'] == 'fixture-validated'",
    "def validate_raw_capture(path, metrics):",
    "    assert path.read_text() == metrics['capture_marker']",
    "",
  ].join("\n"));
  await file(join(run, reader), MEKUGI_EXPORT_SCRIPTS["benchmark_jsonl.py"]);
  await file(join(run, capture), "matching raw capture\n");
  await file(join(run, metricsPath), JSON.stringify({
    schema: "fixture-validated", capture_marker: "matching raw capture\n",
    exchanges: [
      { sequence: 1, thread_id: "capture-only-thread", request_kind: "compaction", status: "completed",
        compaction_answer: "router", compaction_summary_bytes: 112, compaction_changes: 2, compaction_failures: 1,
        provider_attempts: [], journal: { started_at: "2026-09-09T00:00:00.000Z", sequence: 3,
          operations: { plan: 1, log: 2 }, standalone_requests: 0, final_answers: 1,
          final_answer_bytes: 14, empty_outcomes: 0, last_outcome_empty: false } },
    ],
  }));
  state.mekugi_exports = {
    validator: { path: validator, sha256: await sha256(join(run, validator)) },
    reader: { path: reader, sha256: await sha256(join(run, reader)) },
    capture, metrics: metricsPath,
  };
  await writeState(run, state);

  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  const current = report.arms.current.usage;
  expect(current.totals.total_tokens).toBe(34);
  expect(current.agents[0].thread_id).toBe("current-agent");
  expect(current.warnings).toContainEqual(expect.stringContaining("rollout thread current-agent has no captured provider attempts"));
  expect(current.journal.compactions).toMatchObject([{ answer: "router", summary_bytes: 112, changes: 2, failures: 1 }]);
  expect(current.journal.threads["capture-only-thread"]).toMatchObject({ operations: { plan: 1, log: 2 }, final_answer_bytes: 14 });
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("router: 1, provider: 0, unknown: 0");
  expect(markdown).toContain("rollout thread current-agent has no captured provider attempts");
});

function verdict(winner: "candidate-1" | "candidate-2" | "tie" | "none", rationale: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scores: {
      "candidate-1": { correctness: 5, completeness: 4, maintainability: 4, test_quality: 4 },
      "candidate-2": { correctness: 3, completeness: 3, maintainability: 3, test_quality: 3 },
    }, evidence: ["specific fixture observation"], issues: [], winner, rationale, ...extra,
  };
}

async function fixtureJudge(run: string, first: "candidate-1" | "candidate-2", second: "candidate-1" | "candidate-2"): Promise<JudgeReport> {
  const state = await readState(run);
  const orders: [ArmName, ArmName][] = [["stock", "current"], ["current", "stock"]];
  const passes = orders.map((order, index) => validateJudgePass(verdict(index === 0 ? first : second, "fixture assessment"), (index + 1) as 1 | 2, order, {
    "candidate-1": state.results![order[0]]!.grade!.passed,
    "candidate-2": state.results![order[1]]!.grade!.passed,
  }));
  const winners = passes.map(mappedWinner);
  const usageHomes = ["evaluator/judge/pass-1/.codex", "evaluator/judge/pass-2/.codex"];
  for (const [index, home] of usageHomes.entries()) await usageSession(join(run, home), `judge-${index}`, "gpt-6.1-sol");
  const report: JudgeReport = {
    status: "complete", started_at: "2026-09-09T00:00:02.000Z", finished_at: "2026-09-09T00:00:03.000Z",
    model: "gpt-6.1-sol", reasoning_effort: "high", service_tier: "priority", passes,
    agreement: winners[0] === winners[1], winner: winners[0] === winners[1] ? winners[0]! : "none",
    disagreement: winners[0] === winners[1] ? undefined : "stock versus current",
    usage_homes: usageHomes,
  };
  state.judge = report;
  await writeState(run, state);
  return report;
}

test("third-arm quality winner maps through both blind orders and missing third-arm usage suppresses it", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  const third = "arm-3";
  state.arms[third] = { repository: "arms/arm-3/repo", home_template: "snapshots/stock/home/ubuntu", launcher: "codex" };
  state.comparison = "custom";
  state.setup_revisions = Object.fromEntries(Object.keys(state.arms).map((arm, index) => [arm,
    { commit: String(index).repeat(40), tree: "tree", manifest: "manifest", manifest_sha256: "hash" }]));
  state.results![third] = armResult(third, true);
  await verifyFixtureArm(run, state, third);
  state.arm_attempts![third] = { codex_home: "arms/arm-3/home/ubuntu/.codex", container: "third", status: "stopped", started_at: "fixture" };
  await usageSession(join(run, state.arm_attempts![third]!.codex_home), "third-agent", "gpt-6-astra");
  const orders = [["stock", "current", third], [third, "current", "stock"]];
  state.judge!.passes = orders.map((order, index) => {
    const response = verdict("tie", "Third setup has the strongest implementation.");
    const scores = response.scores as Record<string, unknown>;
    scores["candidate-3"] = scores["candidate-1"];
    response.winner = index === 0 ? "candidate-3" : "candidate-1";
    return validateJudgePass(response, (index + 1) as 1 | 2, order, { "candidate-1": true, "candidate-2": true, "candidate-3": true });
  });
  expect(state.judge!.passes.map(mappedWinner)).toEqual([third, third]);
  state.judge!.winner = third;
  await writeState(run, state);
  const report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report.winner).toBe(third);
  expect(report.arm_labels[third]).toContain("222222222222");
  expect(Object.keys(report.arms)).toEqual(["stock", "current", third]);
  expect(report.current_minus_stock_percent).toEqual(report.baseline_differences_percent.current);
  expect(report.baseline_differences_percent[third].grader_seconds).toBe(0);
  const reportMarkdown = await readFile(join(run, "reports/report.md"), "utf8");
  expect(reportMarkdown).toContain("Codex (setup 222222222222): commit " + "2".repeat(40) + "; tree tree; manifest SHA-256 hash.");
  expect(Object.keys(report.performance_breakdown.baseline_differences)).toEqual(["current", third]);
  for (const arm of ["current", third]) {
    const minus = `${report.arm_labels[arm]} minus ${report.arm_labels.stock}`;
    expect(reportMarkdown).toMatch(new RegExp(`${minus.replace(/[()]/g, "\\$&")}: -?\\d+ total input tokens, but -?\\d+ uncached input tokens`));
    expect(reportMarkdown).toContain(`- ${minus}: `);
    expect(reportMarkdown).toContain(`${minus}, uncached input:`);
  }
  await rm(join(run, state.arm_attempts![third]!.codex_home), { recursive: true });
  const missingPaths = await buildReport(run);
  const missing = await Bun.file(missingPaths.jsonPath).json();
  expect(missing.winner).toBe("none");
  expect(missing.baseline_differences_percent[third]).toMatchObject({ total_tokens: null, input_tokens: null, output_tokens: null, estimated_api_usd: null, command_seconds: null });
  expect(missing.arms[third].usage.complete).toBe(false);
  expect(missing.arms[third].usage.totals.total_tokens).toBe(0); // Retained raw accumulator, not a measured total.
  const markdown = await readFile(missingPaths.markdownPath, "utf8");
  const row = markdown.split("## Arms\n\n")[1]!.split("\n").find(line => line.startsWith("| Codex (setup 222222222222) |") && line.includes(" | pass | "));
  expect(row?.split("|").slice(5, -1).map(value => value.trim())).toEqual(Array(9).fill("unknown"));
  const source = (await readFile(join(import.meta.dir, "web/app.js"), "utf8")).replace(/\ninit\(\);\s*$/, "");
  const { runInNewContext } = await import("node:vm");
  const html = runInNewContext(source + "\nmetricTable(report, {}, report.arm_labels)", { report: missing });
  for (const label of [
    "Input tokens", "Cached input tokens", "Output tokens",
    "Estimated API cost", "Command time",
  ]) {
    const cells = html.split("<tr><th>" + label + "</th>")[1].split("</tr>")[0].split("<td").slice(1);
    expect(cells[2]).toContain(">Unknown<span");
    expect(cells[2]).toContain("Not available");
    expect(cells[2]).not.toContain("-100%");
  }
});

test("a new judge on a historical pricing snapshot keeps complete accounting", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  const recorded = state.pricing as PricingSnapshot;
  const judgeRate = recorded.models["gpt-6.1-sol"];
  delete recorded.models["gpt-6.1-sol"];
  state.judge_pricing = { captured_at: "2026-09-23T00:00:00.000Z", rate: judgeRate };
  await writeState(run, state);

  const { jsonPath } = await buildReport(run);
  const report = await Bun.file(jsonPath).json();
  expect(report.judge_usage_complete).toBe(true);
  expect(report.measurement_complete).toBe(true);
  expect(report.winner).toBe("stock");
  expect(report.pricing.models["gpt-6.1-sol"]).toEqual(judgeRate);
  expect((await readState(run)).pricing).toEqual(recorded);
});

test("judge requires task-derived criteria instead of legacy source-only grading", async () => {
  const { run, auth } = await fixtureRun();
  const state = await readState(run);
  delete state.criteria;
  await writeState(run, state);
  await expect(judgeRun(run, auth)).rejects.toThrow("requires a frozen task-derived criteria contract");
  expect((await readState(run)).judge).toBeUndefined();
});

test("judge validation rejects schema errors and ineligible winners", () => {
  const order: [ArmName, ArmName] = ["stock", "current"];
  expect(() => validateJudgePass(verdict("candidate-1", "invalid", { surprise: true }), 1, order,
    { "candidate-1": true, "candidate-2": true })).toThrow("must contain exactly");
  expect(() => validateJudgePass(verdict("candidate-1", "ineligible"), 1, order,
    { "candidate-1": false, "candidate-2": false })).toThrow("required benchmark gates");
});

test("live aspects are required while legacy passes stay readable without invented evidence", () => {
  const response = verdict("candidate-1", "Legacy assessment");
  const order = ["stock", "current"], passing = { "candidate-1": true, "candidate-2": true };
  expect(validateJudgePass(response, 1, order, passing).quality_aspects).toBeUndefined();
  expect(() => validateJudgePass(response, 1, order, passing, { requireQualityAspects: true })).toThrow("quality_aspects");
  const schema = judgeOutputSchema(["candidate-1", "candidate-2"]);
  expect(schema.required).toContain("quality_aspects");
  expect(schema.properties.quality_aspects.required).toEqual(["candidate-1", "candidate-2"]);
  expect(schema.properties.quality_aspects.properties["candidate-1"].required).toEqual([...qualityAspectKeys]);
});

function aspectVerdict() {
  return { ...verdict("candidate-1", "Explicit assessments"), quality_aspects: Object.fromEntries(["candidate-1", "candidate-2"].map(id => [id,
    Object.fromEntries(qualityAspectKeys.map(key => [key, { status: "concern", basis: "source", reasoning: `${id} concrete ${key} observation.` }]))])) };
}

test.each([
  ["null map", (value: ReturnType<typeof aspectVerdict>) => { Object.assign(value, { quality_aspects: null }); }],
  ["missing candidate", (value: ReturnType<typeof aspectVerdict>) => { delete value.quality_aspects["candidate-2"]; }],
  ["unknown candidate", (value: ReturnType<typeof aspectVerdict>) => { value.quality_aspects["candidate-3"] = value.quality_aspects["candidate-1"]!; }],
  ["missing aspect", (value: ReturnType<typeof aspectVerdict>) => { delete value.quality_aspects["candidate-1"]!.approach; }],
  ["unknown aspect", (value: ReturnType<typeof aspectVerdict>) => { value.quality_aspects["candidate-1"]!.style = value.quality_aspects["candidate-1"]!.simplicity!; }],
  ["unknown status", (value: ReturnType<typeof aspectVerdict>) => { value.quality_aspects["candidate-1"]!.simplicity!.status = "pass"; }],
  ["unknown basis", (value: ReturnType<typeof aspectVerdict>) => { value.quality_aspects["candidate-1"]!.simplicity!.basis = "assumed"; }],
  ["unsupported conclusion", (value: ReturnType<typeof aspectVerdict>) => { value.quality_aspects["candidate-1"]!.simplicity!.basis = "none"; }],
  ["empty reasoning", (value: ReturnType<typeof aspectVerdict>) => { value.quality_aspects["candidate-1"]!.simplicity!.reasoning = " \n"; }],
  ["extra field", (value: ReturnType<typeof aspectVerdict>) => { Object.assign(value.quality_aspects["candidate-1"]!.simplicity!, { score: 5 }); }],
])("supplied aspect validation rejects %s in both live and historical input", (_name, mutate) => {
  const response = aspectVerdict();
  mutate(response);
  for (const requireQualityAspects of [false, true]) {
    expect(() => validateJudgePass(response, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireQualityAspects })).toThrow("quality_aspects");
  }
});

test("legacy qualitative records retain their original score weights and winner gates", () => {
  const response = aspectVerdict();
  response.quality_aspects["candidate-2"]!.performance = { status: "unassessed", basis: "none", reasoning: "No relevant evidence." };
  response.quality_aspects["candidate-1"]!.performance!.basis = "executed";
  const passing = { "candidate-1": true, "candidate-2": true };
  const judged = validateJudgePass(response, 1, ["stock", "current"], passing, { requireQualityAspects: true });
  expect(judged.scores).toEqual(validateJudgePass(verdict("candidate-1", "legacy"), 1, ["stock", "current"], passing).scores);
  expect(judged.scores["candidate-1"].weighted_total).toBe(90);
  expect(judged.scores["candidate-1"].rubric).toBe(LEGACY_SCORE_RUBRIC);
  expect(judged.winner).toBe("candidate-1");
  expect(judged.quality_aspects).toEqual(response.quality_aspects);
  expect(() => validateJudgePass(response, 1, ["stock", "current"], { ...passing, "candidate-1": false }, { requireQualityAspects: true })).toThrow("required benchmark gates");
  response.issues = [{ candidate: "candidate-1", severity: "critical", detail: "Material defect." }];
  expect(() => validateJudgePass(response, 1, ["stock", "current"], passing, { requireQualityAspects: true })).toThrow("critical issue");
});

function expandedVerdict() {
  return { ...aspectVerdict(), scores: {
    "candidate-1": { correctness: 5, simplicity: 4, completeness: 3, performance: 2, maintainability: 1, approach: 5, test_quality: 0 },
    "candidate-2": { correctness: 5, simplicity: 5, completeness: 5, performance: 5, maintainability: 5, approach: 5, test_quality: 5 },
  } };
}

test("expanded scoring applies all seven weights while retaining fresh judge selection semantics", () => {
  const judged = validateJudgePass(expandedVerdict(), 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true });
  expect(judged.scores["candidate-1"]).toMatchObject({ rubric: CURRENT_SCORE_RUBRIC, weighted_total: 67.8 });
  expect(judged.scores["candidate-2"].weighted_total).toBe(100);
  expect(judged.winner).toBe("candidate-1");
  const tied = expandedVerdict(); Object.assign(tied, { winner: "tie" });
  expect(validateJudgePass(tied, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true }).winner).toBe("tie");
  expect(() => validateJudgePass(expandedVerdict(), 1, ["stock", "current"], { "candidate-1": false, "candidate-2": true }, { requireCurrentRubric: true })).toThrow("required benchmark gates");
  expect(() => validateJudgePass(aspectVerdict(), 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true })).toThrow("simplicity");
  expect(judgeOutputSchema(["candidate-1"]).properties.scores.properties["candidate-1"].required).toEqual(["correctness", "simplicity", "completeness", "performance", "maintainability", "approach", "test_quality"]);
});

test("unassessed numeric aspects keep expanded totals unavailable without renormalizing", () => {
  const response = expandedVerdict();
  Object.assign(response.scores["candidate-1"], { performance: null });
  response.quality_aspects["candidate-1"]!.performance = { status: "unassessed", basis: "none", reasoning: "No relevant performance evidence." };
  for (const winner of ["candidate-1", "tie"]) {
    Object.assign(response, { winner });
    expect(() => validateJudgePass(response, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true })).toThrow("unassessed weighted total");
  }
  Object.assign(response, { winner: "none" });
  const judged = validateJudgePass(response, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true });
  expect(judged.scores["candidate-1"].performance).toBeNull();
  expect(judged.scores["candidate-1"].weighted_total).toBeNull();
  expect(judged.scores["candidate-2"].weighted_total).toBe(100);
  Object.assign(response, { winner: "candidate-2" });
  expect(validateJudgePass(response, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true }).winner).toBe("candidate-2");
});

test.each([
  ["partial score map", (value: ReturnType<typeof expandedVerdict>) => { Reflect.deleteProperty(value.scores["candidate-1"], "approach"); }],
  ["out-of-range score", (value: ReturnType<typeof expandedVerdict>) => { value.scores["candidate-1"].simplicity = 6; }],
  ["non-finite score", (value: ReturnType<typeof expandedVerdict>) => { value.scores["candidate-1"].performance = NaN; }],
  ["null substantive score", (value: ReturnType<typeof expandedVerdict>) => { Object.assign(value.scores["candidate-1"], { approach: null }); }],
  ["numeric unassessed score", (value: ReturnType<typeof expandedVerdict>) => { value.quality_aspects["candidate-1"]!.approach.status = "unassessed"; }],
])("expanded validation rejects %s", (_name, mutate) => {
  const value = expandedVerdict(); mutate(value);
  expect(() => validateJudgePass(value, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true })).toThrow();
});

test("mixed-rubric source responses cannot select a quality winner", () => {
  const response = expandedVerdict();
  for (const key of qualityAspectKeys) Reflect.deleteProperty(response.scores["candidate-2"], key);
  expect(() => validateJudgePass(response, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true })).toThrow("different scoring rubrics");
  Object.assign(response, { winner: "none" });
  const judged = validateJudgePass(response, 1, ["stock", "current"], { "candidate-1": true, "candidate-2": true });
  expect(judged.scores["candidate-2"].rubric).toBe(LEGACY_SCORE_RUBRIC);
});

test("JSON and Markdown project legacy aspects as unassessed while preserving recorded assessments", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  const response = aspectVerdict();
  response.quality_aspects["candidate-1"]!.simplicity!.reasoning = "candidate-1 scope | state\nfocused";
  Object.assign(response, { winner: "candidate-2" });
  state.judge!.passes[1] = validateJudgePass(response, 2, ["current", "stock"], { "candidate-1": true, "candidate-2": true }, { requireQualityAspects: true });
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  for (const id of ["candidate-1", "candidate-2"]) for (const key of qualityAspectKeys) {
    expect(report.judge.result.passes[0].quality_aspects[id][key]).toMatchObject({ status: "unassessed", basis: "none" });
  }
  expect(report.judge.result.passes[1].quality_aspects).toEqual(response.quality_aspects);
  expect((await readState(run)).judge!.passes[0]!.quality_aspects).toBeUndefined();
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("| candidate-1 | simplicity | unassessed | none |");
  expect(markdown).toContain("| candidate-1 | simplicity | concern | source | candidate-1 scope \\| state focused |");
  expect(report.gates_complete).toBe(true);
  expect(report.winner).toBe("stock");
});

test.each([false, true])("reports expose expanded scores and retain identifiable legacy totals (mixed: %s)", async mixed => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  for (const [index, pass] of state.judge!.passes.entries()) {
    const response = expandedVerdict();
    Object.assign(response, { winner: index === 0 ? "candidate-1" : "candidate-2" });
    const current = validateJudgePass(response, pass.pass, pass.presentation, { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true });
    pass.quality_aspects = current.quality_aspects;
    pass.scores["candidate-1"] = current.scores["candidate-1"];
    if (!mixed) pass.scores["candidate-2"] = current.scores["candidate-2"];
  }
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.scoring).toEqual(SCORING_CATALOG);
  expect(report.measurement_complete).toBe(true);
  expect(report.gates_complete).toBe(true);
  expect(report.judge.result.passes[0].scores["candidate-1"].weighted_total).toBe(67.8);
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("Correctness 25%, Simplicity 25%, Completeness 20%, Implementation performance 12%, Maintainability 10%, Approach 4%, Test quality 4%");
  const source = (await readFile(join(import.meta.dir, "web/app.js"), "utf8")).replace(/\ninit\(\);\s*$/, "");
  const { runInNewContext } = await import("node:vm");
  const html = runInNewContext(source + "\nscoreTable(report, report.arm_labels)", { report });
  expect(html).toContain("Expanded seven-axis rubric");
  expect(html).toContain("Implementation performance");
  expect(html).toContain("Approach");
  expect(html).toContain("67.8");
  if (mixed) {
    expect(report.winner).toBe("none");
    expect(report.winner_reason).toContain("different scoring rubrics");
    expect(report.score_comparison_issue).toContain("different scoring rubrics");
    expect(report.judge.result.passes[0].scores["candidate-2"]).toMatchObject({ rubric: LEGACY_SCORE_RUBRIC, weighted_total: 60, simplicity: null, performance: null, approach: null });
    expect(html).toContain("Legacy four-axis rubric");
    expect(html).toContain("Unassessed");
    expect(html).not.toContain(" lead");
    expect(markdown).toContain("Legacy four-axis rubric");
    expect(markdown).toContain("unassessed");
    expect((await readState(run)).judge!.passes[0]!.scores["candidate-2"].simplicity).toBeUndefined();
  } else {
    expect(report.winner).toBe("stock");
    expect(report.score_comparison_issue).toBeNull();
    for (const label of ["Correctness (25%)", "Simplicity (25%)", "Completeness (20%)", "Implementation performance (12%)", "Maintainability (10%)", "Approach (4%)", "Test quality (4%)"]) expect(html).toContain(label);
  }
});

test("incomplete expanded totals render as unassessed without altering functional acceptance", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  for (const pass of state.judge!.passes) {
    const response = expandedVerdict();
    Object.assign(response, { winner: "none" });
    Object.assign(response.scores["candidate-1"], { simplicity: null });
    response.quality_aspects["candidate-1"]!.simplicity = { status: "unassessed", basis: "none", reasoning: "Scope was not assessed." };
    Object.assign(pass, validateJudgePass(response, pass.pass, pass.presentation, { "candidate-1": true, "candidate-2": true }, { requireCurrentRubric: true }));
  }
  state.judge!.winner = "none";
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.winner).toBe("none");
  expect(report.measurement_complete).toBe(true);
  expect(report.arms.stock.result.grade.passed).toBe(true);
  expect(report.judge.result.passes[0].scores["candidate-1"].weighted_total).toBeNull();
  expect(await readFile(paths.markdownPath, "utf8")).toContain("unassessed");
  const source = (await readFile(join(import.meta.dir, "web/app.js"), "utf8")).replace(/\ninit\(\);\s*$/, "");
  const { runInNewContext } = await import("node:vm");
  const html = runInNewContext(source + "\nscoreTable(report, report.arm_labels)", { report });
  const totals = html.split("Recorded weighted total (of 100)</th>")[1].split("</tr>")[0];
  expect(totals.match(/Unassessed/g)?.length).toBe(2);
  expect(totals).not.toContain(">0<");
});

describe("report completion and winner eligibility", () => {
  test("partial accounting cannot win the descriptive cost ranking", async () => {
    const { run } = await fixtureRun();
    const path = join(run, "arms/stock/home/ubuntu/.codex/sessions/stock-agent.jsonl");
    await writeFile(path, `${await readFile(path, "utf8")}not-json\n`);
    const report = await Bun.file((await buildReport(run)).jsonPath).json();
    expect(report.arms.stock.usage.complete).toBe(false);
    expect(report.arms.stock.usage.totals.estimated_api_usd).not.toBeNull();
    expect(report.efficiency.lower_estimated_cost).toBe("none");
  });

  test("explains failed candidates while reporting efficiency without a quality winner", async () => {
    const { run } = await fixtureRun(false, false);
    const paths = await buildReport(run);
    const report = await Bun.file(paths.jsonPath).json();
    expect(report.winner).toBe("none");
    expect(report.winner_reason).toBe("Neither candidate passed the required checks.");
    expect(report.efficiency).toEqual({ faster: "stock", lower_estimated_cost: "none" });
    const markdown = await readFile(paths.markdownPath, "utf8");
    expect(markdown).toContain("Winner explanation: Neither candidate passed the required checks.");
    expect(markdown).toContain("Lower estimated list-price cost: **none**");
    expect(markdown).toContain("| input | uncached input | cached input | cache write input |");
    expect(markdown).toContain("minus Codex (minimal setup): 10 total input tokens, but 10 uncached input tokens");
    expect(markdown).toContain("descriptive only, not a quality winner");
  });

  test("allows the passing candidate to win when the other fully measured candidate fails", async () => {
    const { run, auth } = await fixtureRun(true, false);
    await fixtureJudge(run, "candidate-1", "candidate-2");
    const paths = await buildReport(run);
    const report = await Bun.file(paths.jsonPath).json();
    expect(report.gates_complete).toBe(true);
    expect(report.measurement_complete).toBe(true);
    expect(report.winner).toBe("stock");
    expect(report.failure_taxonomy.stock.passed).toBe(true);
    expect(report.failure_taxonomy.current.passed).toBe(false);
    expect(report.failure_taxonomy.current.buckets.length).toBeGreaterThan(0);
    expect(report.trajectory_diff).toHaveLength(1);
    expect(report.trajectory_diff[0]).toMatchObject({ failed_arm: "current", passing_arm: "stock" });
    const markdown = await readFile(paths.markdownPath, "utf8");
    expect(markdown).toContain("priority service tier");
    expect(markdown).toContain("## Automated failure taxonomy");
    expect(markdown).toContain("### Trajectory diff against passing sibling");
    for (const heading of ["input | cached input | cache write input | output | reasoning output | total | command seconds | estimated list-price API USD", "## Codex (current-home setup) minus Codex (minimal setup)", "## Pricing provenance", "### Judge usage by attempted pass", "not subscription charges or invoices", "service-tier premiums are not modeled"]) expect(markdown).toContain(heading);

    // Passing pair reports omit the failure taxonomy Markdown section
    const passingFixture = await fixtureRun(true, true);
    await fixtureJudge(passingFixture.run, "tie", "tie");
    const passingPaths = await buildReport(passingFixture.run);
    const passingReport = await Bun.file(passingPaths.jsonPath).json();
    expect(passingReport.trajectory_diff).toEqual([]);
    expect(await readFile(passingPaths.markdownPath, "utf8")).not.toContain("## Automated failure taxonomy");

    const state = await readState(run);
    delete state.results?.current?.grade;
    await writeState(run, state);
    const incomplete = await buildReport(run);
    const incompleteReport = await Bun.file(incomplete.jsonPath).json();
    expect(incompleteReport.gates_complete).toBe(false);
    expect(incompleteReport.winner).toBe("none");
  });

  test("treats skipped grader placeholders as unexecuted while retaining an executed preparation failure", async () => {
    const { run } = await fixtureRun();
    const state = await readState(run);
    const skipped = { command: "not run", started_at: "2026-09-09T00:00:02.000Z", elapsed_ms: 0, exit_code: -1, stdout: "", stderr: "grading preparation failed" };
    state.results!.current!.grade = { preparation: command("prepare", 9), router_suite: skipped, elapsed_ms: 250, passed: false };
    state.judge = {
      status: "complete", started_at: "2026-09-09T00:00:02.000Z", finished_at: "2026-09-09T00:00:03.000Z",
      model: "gpt-5.6-sol", reasoning_effort: "medium", passes: [], agreement: true, winner: "stock", usage_homes: [],
    };
    await writeState(run, state);
    const paths = await buildReport(run);
    const report = await Bun.file(paths.jsonPath).json();
    expect(report.gates_complete).toBe(false);
    expect(report.measurement_complete).toBe(false);
    expect(report.winner).toBe("none");
    expect(report.judge.result.reasoning_effort).toBe("medium");
    expect(report.judge.result.service_tier).toBeUndefined();
  });

  test("meters an attempted arm even when no result was collected", async () => {
    const { run } = await fixtureRun();
    const state = await readState(run);
    state.status = "partial";
    delete state.results!.current;
    await writeState(run, state);
    const paths = await buildReport(run);
    const report = await Bun.file(paths.jsonPath).json();
    expect(report.arms.current.result).toBeNull();
    expect(report.arms.current.attempt.status).toBe("stopped");
    expect(report.arms.current.usage.totals.total_tokens).toBe(34);
  expect(report.winner).toBe("none");
});


  test("retains reversed-pass disagreement without forcing an overall winner", async () => {
    const { run, auth } = await fixtureRun();
    const judge = await fixtureJudge(run, "candidate-1", "candidate-1");
    expect(judge.agreement).toBe(false);
    expect(judge.winner).toBe("none");
    expect(judge.disagreement).toContain("stock versus current");
    const paths = await buildReport(run);
    const report = await Bun.file(paths.jsonPath).json();
    expect(report.measurement_complete).toBe(true);
    expect(report.winner).toBe("none");
    expect(report.judge.result.disagreement).toContain("stock versus current");
  });

  test("marks infrastructure-invalid runs prominently without discarding measured evidence", async () => {
    const { run, auth } = await fixtureRun();
    await fixtureJudge(run, "candidate-1", "candidate-2");
    const validPaths = await buildReport(run);
    const validReport = await Bun.file(validPaths.jsonPath).json();
    expect(validReport.validity).toBe("valid");
    expect(validReport.winner).toBe("stock");

    const reasons = ["missing code-mode host prevented tool execution", "runner prewarm mutated shared_core.wasm"];
    await invalidateRun(run, reasons);
    const invalidState = await readState(run);
    expect(invalidState.invalidity_reasons).toEqual(reasons);
    invalidState.judge!.status = "failed";
    invalidState.judge!.error = "retained judge diagnostic";
    await writeState(run, invalidState);
    await expect(judgeRun(run, auth)).rejects.toThrow("infrastructure-invalid run");

    const invalidPaths = await buildReport(run);
    const invalidReport = await Bun.file(invalidPaths.jsonPath).json();
    expect(invalidReport.validity).toBe("invalid");
    expect(invalidReport.invalidity_reasons).toEqual(reasons);
    expect(invalidReport.checks_executed).toBe(true);
    expect(invalidReport.gates_complete).toBe(false);
    expect(invalidReport.measurement_complete).toBe(false);
    expect(invalidReport.winner).toBe("none");
    expect(invalidReport.arms.stock.usage.totals).toEqual(validReport.arms.stock.usage.totals);
    expect(invalidReport.judge.usage.totals).toEqual(validReport.judge.usage.totals);
    const markdown = await readFile(invalidPaths.markdownPath, "utf8");
    expect(markdown).toContain("**Infrastructure validity: INVALID**");
    expect(markdown).toContain("Status: **invalidated**");
    expect(markdown).toContain("No judge winner is eligible from an incomplete or invalidated assessment.");
    expect(markdown).toContain("Judge result and usage complete: **no**");
    expect(markdown).toContain(reasons[0]);
    expect(markdown).toContain("Recorded error: retained judge diagnostic");
    expect(markdown).toContain(reasons[1]);
    expect(markdown).toContain("Measurements are retained, but gates, completion, and winner are suppressed.");
  });
});

test("imported controls are labeled as historical comparisons", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.imported_control = { source_run_id: "prior-pair", bundle_sha256: "a".repeat(64),
    controls_sha256: "b".repeat(64), stdout_sha256: "c".repeat(64), stderr_sha256: "d".repeat(64) };
  await writeState(run, state);
  const paths = await buildReport(run);
  expect((await Bun.file(paths.jsonPath).json()).design).toContain("historical stock control");
  expect(await readFile(paths.markdownPath, "utf8")).toContain("Host tool-store contents and configuration may differ across runs.");
});

test("stock singleton reports executed checks and complete root plus child usage without a winner", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.selected_arms = ["stock"];
  delete state.results!.current;
  delete state.arm_attempts!.current;
  await usageSession(join(run, "arms/stock/home/ubuntu/.codex"), "stock-child", "gpt-6-astra", 40);
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = JSON.parse(await readFile(paths.jsonPath, "utf8"));
  expect(report.checks_executed).toBe(true);
  expect(report.arm_usage_complete).toBe(true);
  expect(report.arms.stock.usage.agents).toHaveLength(2);
  expect(report.arms.stock.usage.totals.input_tokens).toBe(60);
  expect(report.measurement_complete).toBe(false);
  expect(report.winner).toBe("none");
});

test("report exports one self-contained Markdown without modifying historical state or reports", async () => {
  const { run } = await fixtureRun();
  await file(join(run, "control/task.md"), "Implement the requested behavior.\nKeep it local.\n");
  await file(join(run, "reports/report.md"), "original report");
  const stateBefore = await readFile(join(run, "run.json"), "utf8");
  const directory = join(root, "export");
  const result = Bun.spawn([process.execPath, resolve(import.meta.dir, "cli.ts"), "report", "--run-dir", run, "--output-dir", directory], { stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(result.stdout).text();
  expect(await result.exited).toBe(0);
  expect(stdout).toBe(`${join(directory, "report.md")}\n`);
  const markdown = await readFile(join(directory, "report.md"), "utf8");
  for (const text of ["## Why the observed workflow added work", "## Task and setup", "> Implement the requested behavior.", "## Check details", "## Programmatic performance breakdown", "## Judge"]) expect(markdown).toContain(text);
  expect(markdown).toContain("> Implement the requested behavior.\n> Keep it local.");
  expect(markdown).not.toMatch(/\]\([^)]*(?:ANALYSIS|PERFORMANCE|SOURCE-REVIEW|COMPARISON)\.md\)/);
  expect(await readFile(join(run, "run.json"), "utf8")).toBe(stateBefore);
  expect(await readFile(join(run, "reports/report.md"), "utf8")).toBe("original report");
  expect((await Bun.file(join(directory, "report.json")).json()).workflow_mechanisms).toBeDefined();
  await expect(buildReport(run, { outputDirectory: join(run, "export") })).rejects.toThrow("outside the source run");
});

test("supplied source assessments are rescored and rendered inline without replacing the official judge", async () => {
  const { run } = await fixtureRun();
  const input = join(root, "assessments.json");
  const passes = [
    { presentation: ["stock", "current"], response: verdict("candidate-1", "first assessment evidence") },
    { presentation: ["current", "stock"], response: verdict("candidate-1", "second assessment evidence") },
  ];
  await file(input, JSON.stringify({ passes }));
  const before = await readFile(join(run, "run.json"), "utf8");
  const paths = await buildReport(run, { outputDirectory: join(root, "export"), sourceAssessmentsFile: input });
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.supplied_source_assessments.agreement).toBe(false);
  expect(report.supplied_source_assessments.passes[0].scores["candidate-1"].weighted_total).toBe(90);
  expect(report.judge).toBeNull();
  expect(report.winner).toBe("none");
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(markdown).toContain("no consistent source-quality winner is established");
  expect(markdown).toContain("first assessment evidence");
  expect(markdown).toContain("second assessment evidence");
  expect(await readFile(join(run, "run.json"), "utf8")).toBe(before);
  passes[1]!.presentation = ["stock", "current"];
  await file(input, JSON.stringify({ passes }));
  await expect(buildReport(run, { outputDirectory: join(root, "bad-export"), sourceAssessmentsFile: input })).rejects.toThrow("reverse presentation");
});

test("report export preserves the source through directory aliases and linked output files", async () => {
  const { run } = await fixtureRun();
  await file(join(run, "reports/report.md"), "original markdown");
  await file(join(run, "reports/report.json"), "original json");
  const alias = join(root, "report-alias");
  await symlink(join(run, "reports"), alias);
  await expect(buildReport(run, { outputDirectory: alias })).rejects.toThrow("outside the source run");
  const parentAlias = join(root, "run-alias");
  await symlink(run, parentAlias);
  await expect(buildReport(run, { outputDirectory: join(parentAlias, "new-report") })).rejects.toThrow("outside the source run");
  const output = join(root, "safe-export");
  await mkdir(output);
  await symlink(join(run, "reports/report.md"), join(output, "report.md"));
  await link(join(run, "reports/report.json"), join(output, "report.json"));
  await buildReport(run, { outputDirectory: output });
  expect(await readFile(join(run, "reports/report.md"), "utf8")).toBe("original markdown");
  expect(await readFile(join(run, "reports/report.json"), "utf8")).toBe("original json");
  expect(await readFile(join(output, "report.md"), "utf8")).toContain("## Task and setup");
});

test("rejected semantic response remains available without another model request", async () => {
  const { run } = await fixtureRun(false, false);
  const state = await readState(run);
  state.judge = {
    status: "failed", started_at: "2026-09-09T00:00:02.000Z", model: "gpt-5.6-sol",
    reasoning_effort: "high", passes: [], winner: "none", usage_homes: [], failed_pass: 2,
    error: "incomplete per-criterion assessment",
    attempts: [{ pass: 2, stage: "assessment", attempt: 1, status: "complete", started_at: "2026-09-09T00:00:02.000Z",
      stdout_path: "evaluator/judge/pass-2-assessment.jsonl", stderr_path: "evaluator/judge/stderr", usage_home: "evaluator/judge/home" }],
  };
  await file(join(run, "evaluator/judge/pass-2-assessment.jsonl"), JSON.stringify({ type: "item.completed",
    item: { type: "agent_message", text: JSON.stringify(verdict("candidate-1", "source observations remain useful")) } }));
  await writeState(run, state);
  const { jsonPath } = await buildReport(run);
  const report = JSON.parse(await readFile(jsonPath, "utf8"));
  expect(report.winner).toBe("none");
  expect(report.rejected_source_assessment.pass).toBe(2);
  expect(report.rejected_source_assessment.response.rationale).toBe("source observations remain useful");
  expect(report.judge_complete).toBe(false);
});

test("a later covered semantic pass cannot hide earlier unassessed criteria", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.criteria = { path: "evaluator/criteria.json", sha256: "criteria",
    contract: { schema: "codex-ab.criteria.v1", task_sha256: state.task.sha256,
      criteria: [{ id: "behavior", description: "Required behavior" }], preparation: "true", existing_tests: "true", qualification: "not-run" } };
  for (const arm of ["stock", "current"] as const) {
    const passed = { criterion: "behavior", status: "pass" as const, basis: "executed" as const, reasoning: "Executed" };
    state.results![arm]!.grade!.semantic = {
      "pass-1": [{ ...passed, status: "unassessed" }], "pass-1-existing": [passed],
      "pass-2": [passed], "pass-2-existing": [passed],
    };
  }
  await writeState(run, state);
  const result = await buildReport(run);
  const report = JSON.parse(await readFile(result.jsonPath, "utf8"));
  expect(report.checks_executed).toBe(false);
  const markdown = await readFile(result.markdownPath, "utf8");
  expect(markdown).toContain("| Codex (minimal setup) | unassessed |");
  expect(markdown).toContain("| Codex (current-home setup) | unassessed |");
  expect(report.measurement_complete).toBe(false);
  expect(report.winner).toBe("none");
});

test("an executed failure decides the losing arm despite another pass's unassessed criteria", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.results!.stock!.grade!.passed = false;
  await verifyFixtureArm(run, state, "stock");
  state.results!.stock!.grade!.semantic!["pass-1"]![0]!.status = "unassessed";
  await writeState(run, state);
  await fixtureJudge(run, "candidate-2", "candidate-1");
  const result = await buildReport(run);
  const report = JSON.parse(await readFile(result.jsonPath, "utf8"));
  expect(report.checks_executed).toBe(true);
  expect(report.measurement_complete).toBe(true);
  expect(report.winner).toBe("current");
  expect(await readFile(result.markdownPath, "utf8")).toContain("| Codex (minimal setup) | fail |");
});

test("source-only interface failures cannot establish a verified behavioral assessment", async () => {
  const { run } = await fixtureRun(false, true);
  const state = await readState(run);
  state.criteria = { path: "evaluator/criteria.json", sha256: "criteria",
    contract: { schema: "codex-ab.criteria.v1", task_sha256: state.task.sha256,
      criteria: [{ id: "behavior", description: "Required behavior", required_interface: "export add" }],
      preparation: "true", existing_tests: "true", qualification: "not-run" } };
  for (const arm of ["stock", "current"] as const) {
    const executed = { criterion: "behavior", status: "pass" as const, basis: "executed" as const, reasoning: "Executed" };
    const assessed = arm === "stock" ? { ...executed, status: "fail" as const, basis: "source-only" as const, reasoning: "Required export absent" } : executed;
    state.results![arm]!.grade!.semantic = {
      "pass-1": [assessed], "pass-1-existing": [executed],
      "pass-2": [assessed], "pass-2-existing": [executed],
    };
  }
  await writeState(run, state);
  const result = await buildReport(run);
  const report = JSON.parse(await readFile(result.jsonPath, "utf8"));
  expect(report.checks_executed).toBe(false);
  expect(report.reliability.arms.stock.scored).toBe(0);
  expect(report.winner).toBe("none");
});

test("command outcomes alone cannot complete behavioral grading without supervisor evidence", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.criteria = { path: "evaluator/criteria.json", sha256: "criteria",
    contract: { schema: "codex-ab.criteria.v1", task_sha256: state.task.sha256,
      criteria: [{ id: "behavior", description: "Required behavior" }],
      preparation: "true", existing_tests: "true", qualification: "not-run" } };
  for (const arm of ["stock", "current"] as const) {
    const executed = { criterion: "behavior", status: "pass" as const, basis: "executed" as const,
      reasoning: "Adaptive behavioral assertion passed", execution: command("node --test") };
    state.results![arm]!.grade!.semantic = {
      "pass-1": [executed], "pass-1-existing": [{ ...executed, criterion: "__existing_tests" }],
      "pass-2": [executed], "pass-2-existing": [{ ...executed, criterion: "__existing_tests" }],
    };
  }
  await writeState(run, state);
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const paths = await buildReport(run);
  const report = JSON.parse(await readFile(paths.jsonPath, "utf8"));
  expect(report.checks_executed).toBe(false);
  expect(report.measurement_complete).toBe(false);
  expect(report.winner).toBe("none");
  expect(report.reliability.arms.stock.scored).toBe(0);
  expect(report.arms.stock.result.grade.semantic["pass-1"][0].execution.command).toBe("node --test");
  expect(Object.keys(report.arms.stock.result.grade).sort()).toEqual(["elapsed_ms", "passed", "preparation", "router_suite", "semantic"]);
});

test("historical records without semantic criteria remain descriptive despite stored stale judges", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const statePath = join(run, "run.json");
  const historical = JSON.parse(await readFile(statePath, "utf8"));
  delete historical.criteria;
  for (const arm of ["stock", "current"]) delete historical.results[arm].grade.semantic;
  historical.regrade = { status: "complete", judge_stale: true };
  await writeFile(statePath, JSON.stringify(historical));
  const before = await readFile(statePath, "utf8");
  const paths = await buildReport(run);
  const report = JSON.parse(await readFile(paths.jsonPath, "utf8"));
  expect(report.checks_executed).toBe(false);
  expect(report.gates_complete).toBe(false);
  expect(report.measurement_complete).toBe(false);
  expect(report.winner).toBe("none");
  expect(report.judge.result.winner).toBe("stock");
  expect(report.arms.stock.usage.totals.total_tokens).toBe(24);
  expect(await readFile(paths.markdownPath, "utf8")).toContain("Historical measurements are descriptive only");
  expect(await readFile(statePath, "utf8")).toBe(before);
});

test("verified fresh and historical attempts retain separate provenance without inventing historical holistic choices", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  let report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report.reliability.arms.stock).toMatchObject({ scored: 1, passing: 1, sources: ["fresh"] });
  expect(report.quality_selection.passes[0]).toMatchObject({ holistic_judge_preference: "stock", selection_eligible: true });
  const state = await readState(run);
  state.imported_control = { source_run_id: "historical-source", bundle_sha256: "bundle", controls_sha256: "controls", stdout_sha256: "stdout", stderr_sha256: "stderr" };
  state.evaluation = { mode: "reuse" };
  await writeState(run, state);
  report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report.reliability.attempts.map((attempt: { arm: string; source: string }) => [attempt.arm, attempt.source])).toEqual([["stock", "historical"], ["current", "fresh"]]);
  expect(report.quality_selection.policy).toBe("eligible-weighted-score");
  expect(report.quality_selection.passes.every((pass: { holistic_judge_preference: unknown }) => pass.holistic_judge_preference === null)).toBe(true);
});

test("legacy or mixed supervisor coverage cannot pass, rank, or enter scored reliability", async () => {
  for (const mixed of [false, true]) {
    const { run } = await fixtureRun();
    await fixtureJudge(run, "candidate-1", "candidate-2");
    const state = await readState(run);
    for (const result of Object.values(state.results!)) {
      for (const rows of Object.values(result!.grade!.semantic!)) for (const row of rows) delete row.schema;
      if (mixed) result!.grade!.semantic!["pass-1"]![0]!.schema = "codex-ab.criterion-evidence.v2";
      else delete result!.capture_identity;
    }
    await writeState(run, state);
    const before = await readFile(join(run, "run.json"), "utf8");
    const report = await Bun.file((await buildReport(run)).jsonPath).json();
    expect(report).toMatchObject({ winner: "none", checks_executed: false, measurement_complete: false });
    expect(report.reliability.arms.stock).toMatchObject({ scored: 0, passing: 0, excluded: 1 });
    expect(report.quality_selection.behavioral_eligibility).toEqual([]);
    expect(report.quality_selection.passes[0]).toMatchObject({ weighted_score_leaders: [], selection_eligible: false, disagreement: false });
    expect(report.judge.result.winner).toBe("stock");
    expect(await readFile(join(run, "run.json"), "utf8")).toBe(before);
  }
});

test("an active candidate attempt is unknown rather than an infrastructure failure", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  delete state.results!.current;
  state.status = "running";
  state.arm_attempts!.current!.status = "started";
  delete state.arm_attempts!.current!.finished_at;
  await writeState(run, state);
  const report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report.evidence_dimensions.current.execution).toBe("unknown");
  expect(report.reliability.arms.current.outcomes).toMatchObject({ infrastructure_failure: 0, unassessed: 1 });
});

test.each(["critical", "incomplete-competitor"])("overall selection obeys the same quality eligibility as its explanation: %s", async fault => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  const first = state.judge!.passes[0]!;
  if (fault === "critical") first.issues.push({ candidate: "candidate-1", severity: "critical", detail: "Retained critical finding excludes the preferred candidate." });
  else first.scores["candidate-2"].weighted_total = null;
  await writeState(run, state);
  const report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report.measurement_complete).toBe(true);
  expect(report.winner).toBe("none");
  expect(report.quality_selection.passes[0].selection_eligible).toBe(false);
  expect(report.winner_reason).toContain("eligible quality evidence");
});

test("fixed-verifier singletons have no comparison winner and invalid cleanup excludes eligibility", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.fixed_verifier = { mode: "fixed-verifier", config_path: "evaluator/fixed-inputs/config.json", config_sha256: "fixture", task_directory: "evaluator/fixed-inputs/task", prompt_path: "instruction.md" };
  state.selected_arms = ["stock"];
  state.results!.stock!.grade!.fixed = { schema: "codex-ab.fixed-result.v1", mode: "fixed-verifier", execution_status: "completed",
    behavioral_result: "pass", evaluation_validity: "valid", cleanup_verified: true, reason: "Synthetic fixed result fixture." } as NonNullable<NonNullable<ArmResult["grade"]>["fixed"]>;
  await writeState(run, state);
  let report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report).toMatchObject({ evaluator_mode: "fixed-verifier", judge_required: false, winner: "none", measurement_complete: true });
  expect(report.quality_selection.behavioral_eligibility).toEqual(["stock"]);
  state.results!.stock!.grade!.fixed!.cleanup_verified = false;
  await writeState(run, state);
  report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report).toMatchObject({ winner: "none", measurement_complete: false });
  expect(report.quality_selection.behavioral_eligibility).toEqual([]);
  expect(report.reliability.arms.stock).toMatchObject({ scored: 0, passing: 0 });
});


test("reports use actual comparison names while preserving reversed blind judge identities", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.comparison = "stock-mekugi";
  state.execution.current_launcher = "mekugi";
  await writeState(run, state);
  await file(join(run, state.results!.current!.stdout_path), `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Router session usage · Main turn: 30 in / 4 out, $0.1234 · Total: 30 in / 4 out, $0.1234" } })}\n`);
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(report.arm_labels).toEqual({ stock: "Codex (minimal setup)", current: "Codex + Mekugi (minimal setup)" });
  expect(report.winner).toBe("stock");
  expect(markdown).toContain("Overall winner: **Codex (minimal setup)**");
  expect(markdown).toContain("| Codex + Mekugi (minimal setup) | pass |");
  expect(markdown).toContain("| Codex + Mekugi (minimal setup) / root |");
  expect(markdown).toContain("Presentation: candidate-1 = Codex + Mekugi (minimal setup), candidate-2 = Codex (minimal setup)");
  expect(markdown).not.toContain("| current |");
  expect(markdown).not.toContain("| stock |");
});


test("display labels do not change historical rollout storage lookup", async () => {
  const { run } = await fixtureRun();
  await fixtureJudge(run, "candidate-1", "candidate-2");
  const state = await readState(run);
  delete state.arm_attempts;
  await writeState(run, state);
  const report = await Bun.file((await buildReport(run)).jsonPath).json();
  expect(report.arms.stock.usage.totals.total_tokens).toBe(24);
  expect(report.arms.current.usage.totals.total_tokens).toBe(34);
  expect(report.measurement_complete).toBe(true);
  expect(report.winner).toBe("stock");
});

test("journal-compaction report excludes unavailable compaction evidence without a tie", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.comparison = "journal-compaction";
  state.auto_compact_limit = 8000;
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  expect(report.comparison_exclusion).toBe("compaction evidence unavailable");
  expect(report.measurement_complete).toBe(false);
  expect(report.winner).toBe("none");
  expect(report.setup.auto_compact_limit).toBe(8000);
  expect(await readFile(paths.markdownPath, "utf8")).toContain("Comparison excluded: compaction evidence unavailable.");
});

for (const comparison of ["journal-compaction", "duplicate-output"] as const) {
  const missingArms = comparison === "duplicate-output" ? [null, "stock", "current"] as const : [null, "stock", "current", "both"] as const;
  for (const missingArm of missingArms) {
    test(`${comparison} report consumes both validated exports (${missingArm ?? "both observed"})`, async () => {
      const { run } = await fixtureRun();
      await fixtureJudge(run, "candidate-1", "candidate-2");
      const state = await readState(run);
      state.comparison = comparison;
      state.auto_compact_limit = comparison === "journal-compaction" ? 4096 : undefined;
      const validator = "artifacts/validator.py", reader = "artifacts/benchmark_jsonl.py";
      await file(join(run, validator), [
        "import json", "def load_json(path): return json.loads(path.read_text())",
        "def validate_snapshot(metrics, *_): assert metrics['schema'] == 'fixture-validated'",
        "def validate_raw_capture(path, metrics): assert path.read_text() == metrics['capture_marker']", "",
      ].join("\n"));
      await file(join(run, reader), MEKUGI_EXPORT_SCRIPTS["benchmark_jsonl.py"]);
      state.mekugi_exports_by_arm = {};
      for (const arm of ["stock", "current"] as const) {
        const capture = `artifacts/${arm}/mekugi/capture.jsonl`, metrics = `artifacts/${arm}/mekugi/metrics.json`;
        const attempt = { model: "gpt-6-astra", usage: { input_tokens: 20, cached_input_tokens: 2, output_tokens: 4, reasoning_tokens: 2 } };
        await file(join(run, capture), `${arm} fixture capture\n`);
        await file(join(run, metrics), JSON.stringify({ schema: "fixture-validated", capture_marker: `${arm} fixture capture\n`, exchanges: [
          { sequence: 1, thread_id: `${arm}-agent`, request_kind: "turn", provider_attempts: comparison === "duplicate-output" && arm === "stock" ? [attempt, attempt] : [attempt] },
          ...(comparison === "duplicate-output" || missingArm === arm || missingArm === "both" ? [] : [{ sequence: 2, thread_id: `${arm}-agent`, request_kind: "compaction",
            compaction_answer: arm === "stock" ? "provider" : "router", provider_attempts: arm === "stock" ? [attempt] : [] }]),
        ] }));
        if (comparison === "duplicate-output" && missingArm === arm) await rm(join(run, metrics));
        state.mekugi_exports_by_arm[arm] = { capture, metrics,
          validator: { path: validator, sha256: await sha256(join(run, validator)) },
          reader: { path: reader, sha256: await sha256(join(run, reader)) } };
      }
      await writeState(run, state);
      const paths = await buildReport(run);
      const report = await Bun.file(paths.jsonPath).json();
      expect(report.comparison_exclusion).toBe(comparison === "duplicate-output" || missingArm === null ? null : "no compaction observed");
      for (const arm of ["stock", "current"] as const) {
        if (comparison === "duplicate-output") {
          expect(report.mekugi_diagnostics_by_arm[arm].status).toBe(missingArm === arm ? "unavailable" : "valid");
          expect(report.arms[arm].usage.totals.total_tokens).toBe(missingArm === arm ? (arm === "stock" ? 24 : 34) : arm === "stock" ? 48 : 24);
          expect(report.arms[arm].usage.totals.estimated_api_usd).not.toBeNull();
          if (missingArm === arm) expect(report.arms[arm].usage.warnings)
            .toContainEqual(expect.stringContaining("provider-attempt accounting is unavailable"));
          else expect(report.arms[arm].usage.journal.compactions).toHaveLength(0);
        } else {
          expect(report.arms[arm].usage.journal.compactions).toHaveLength(missingArm === arm || missingArm === "both" ? 0 : 1);
          expect(report.arms[arm].usage.totals.total_tokens).toBe(arm === "stock" && (missingArm === null || missingArm === "current") ? 48 : 24);
        }
      }
      if (missingArm === null) {
        expect(report.measurement_complete).toBe(true);
        expect(report.winner).toBe("stock");
      } else {
        expect(report.measurement_complete).toBe(false);
        expect(report.winner).toBe("none");
        const markdown = await readFile(paths.markdownPath, "utf8");
        if (comparison === "journal-compaction") {
          expect(markdown).toContain("Comparison excluded: no compaction observed.");
          expect(markdown).toContain("## Journal and compaction evidence");
        }
      }
    });
  }
}

test("report maps candidate OOM, model_failure, infrastructure_failure, unknown exits, and retry provenance into reliability and Markdown", async () => {
  const { run } = await fixtureRun();
  const state = await readState(run);
  state.results!.stock!.exit_code = 137;
  state.results!.stock!.oom_killed = true;
  state.results!.stock!.failure_classification = {
    execution: "infrastructure_failure",
    reason: "container_oom_killed",
    retryable: false,
    detail: "Container was OOM-killed (exit 137)",
  };
  state.results!.current!.exit_code = 1;
  state.results!.current!.failure_classification = {
    execution: "model_failure",
    reason: "model_error",
    retryable: false,
    detail: "Maximum number of turns reached",
  };
  await writeState(run, state);
  const paths = await buildReport(run);
  const report = await Bun.file(paths.jsonPath).json();
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(report.evidence_dimensions.stock.execution).toBe("infrastructure_failure");
  expect(report.reliability.arms.stock).toMatchObject({ scored: 0, excluded: 1, outcomes: { infrastructure_failure: 1 } });
  expect(report.evidence_dimensions.current.execution).toBe("model_failure");
  expect(report.reliability.arms.current).toMatchObject({ scored: 1, excluded: 0, outcomes: { model_failure: 1 } });
  expect(markdown).toContain("container_oom_killed");
  expect(markdown).toContain("model_error");

  // Legacy nonzero exit without failure_classification stays unknown -> unassessed;
  // oom_killed alone still forces infrastructure_failure; retry_attempts surface in warnings.
  state.results!.stock!.exit_code = 0;
  state.results!.stock!.oom_killed = false;
  delete state.results!.stock!.failure_classification;
  state.results!.stock!.retry_attempts = [{
    attempt: 1,
    started_at: "2026-11-27T00:00:00.000Z",
    finished_at: "2026-11-27T00:00:01.000Z",
    exit_code: 1,
    reason: "provider_transient_error",
    detail: "Selected model is at capacity",
    stdout_path: "artifacts/stock/codex.attempt-1.jsonl",
    stderr_path: "artifacts/stock/codex.attempt-1.stderr",
  }];
  state.results!.current!.exit_code = 2;
  delete state.results!.current!.failure_classification;
  await writeState(run, state);
  const secondPaths = await buildReport(run);
  const secondReport = await Bun.file(secondPaths.jsonPath).json();
  const secondMarkdown = await readFile(secondPaths.markdownPath, "utf8");
  expect(secondReport.evidence_dimensions.stock.execution).toBe("completed");
  expect(secondReport.evidence_dimensions.current.execution).toBe("unknown");
  expect(secondReport.reliability.arms.current.outcomes.unassessed).toBe(1);
  expect(secondMarkdown).toContain("retried 1 time(s) after transient failure");
});
