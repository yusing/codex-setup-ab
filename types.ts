import type { CriterionEvidence } from "./semantic";
import type { CandidateFailureClassification, CandidateRetryAttempt } from "./candidate-failure";

export type BenchmarkProfile = "mekugi" | "godoxy-icons" | "skills-mgr-bundle" | "task";
export type CodexLauncher = "codex" | "mekugi";
export type Comparison = "custom" | "stock-current" | "setup-commits" | "same-setup" | "stock-mekugi" | "journal-compaction" | "duplicate-output";
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];
export const DEFAULT_CODEX_MODEL = "gpt-6-astra";
export const CODEX_MODELS = [
  { id: DEFAULT_CODEX_MODEL, title: "GPT-6 Astra" },
  { id: "gpt-6.1-sol", title: "GPT-6.1 Sol" },
  { id: "gpt-6.1-terra", title: "GPT-6.1 Terra" },
  { id: "gpt-6.2-astra", title: "GPT-6.2 Astra" },
  { id: "gpt-6.2-sol", title: "GPT-6.2 Sol" },
  { id: "gpt-6.3-astra", title: "GPT-6.3 Astra" },
] as const;
export type BenchmarkModel = typeof CODEX_MODELS[number]["id"] | (string & {});

export type ArmOrder = "concurrent" | "stock-first" | "current-first";
export type NetworkPolicyMode = "closed-book" | "online-unrestricted";

export type NetworkPolicy =
  | {
      schema: "codex-ab.network-policy.v1";
      candidate: "provider-allowlist-proxy";
      closed_book: true;
      allowed_hosts: string[];
      provider_hosts?: Partial<Record<GoogleProvider, string[]>>;
      allowed_http_ports?: number[];
      allowed_connect_ports?: number[];
      arm_connectivity: "separate-docker-networks";
      evaluator: "offline";
      judge: "provider-network-source-reader";
    }
  | {
      schema: "codex-ab.network-policy.v1";
      candidate: "online-unrestricted";
      closed_book: false;
      arm_connectivity: "separate-docker-networks";
      evaluator: "offline";
      judge: "provider-network-source-reader";
    };

export type ArmName = string;
export type CandidateId = `candidate-${number}`;
export const DEFAULT_PIDS_LIMIT = 512;
export const MIN_PIDS_LIMIT = 16;
export interface ResourceLimits {
  cpus: string;
  memory: string;
  pids_limit?: number;
}
export interface RunawayGuardConfig {
  max_turns?: number;
  max_total_tokens?: number;
  repeated_error_limit?: number;
}
export type RunawayGuardReason = "max_turns" | "max_total_tokens" | "repeated_error_loop";
export interface RunawayGuardTrigger {
  triggered: true;
  reason: RunawayGuardReason;
  detail: string;
  observed: number;
  limit: number;
}
export interface ArmConfiguration { launcher: "codex" | "mekugi"; setup_commit: string }
export type GoogleProvider = "agy" | "gemini-web";
export interface ArmSettings {
  provider?: GoogleProvider;
  profile?: string;
  model?: BenchmarkModel;
  reasoning_effort?: ReasoningEffort;
  cpus?: string;
  memory?: string;
  pids_limit?: number;
  timeout_seconds?: number;
  auto_compact_limit?: number;
  parallel_work?: boolean;
  mekugi_flags?: string[];
  skills?: Record<string, boolean>;
}
export interface ArmImport { target_arm: ArmName; run_dir: string; arm: ArmName; bundle_sha256?: string }
export interface EvaluationPlan { mode: "reuse" | "fresh" | "none"; baselines?: Record<ArmName, ArmName> }
export const armNames = (state: Pick<RunState, "arms">): ArmName[] => Object.keys(state.arms);
export const candidateIds = (count: number): CandidateId[] => Array.from({ length: count }, (_, index) => `candidate-${index + 1}` as const);

export interface CommandEvidence {
  /** Trusted offline supervisor record; never reconstructed from candidate output. */
  verifier?: import("./semantic-protocol").VerifierRecord;
  validation_error?: string;
  command: string;
  started_at: string;
  elapsed_ms: number;
  exit_code: number;
  stdout: string;
  stderr: string;
}

export interface ArmResult {
  arm: ArmName;
  anonymous_id: CandidateId;
  container: string;
  started_at: string;
  finished_at: string;
  agent_elapsed_ms: number;
  /** Recovered container duration is not the unavailable native controller duration. */
  recovery?: {
    source_run_id: string;
    source_arm: ArmName;
    collected_at: string;
    container_id: string;
    timing_source: "docker-inspect";
    controller_elapsed_available: false;
    caveats: string[];
    /** Explicit sanitized evidence only; raw sessions and full inspect remain private. */
    files: Array<{ path: string; sha256: string }>;
  };
  exit_code: number;
  timed_out: boolean;
  canceled: boolean;
  runaway_guard?: RunawayGuardTrigger;
  oom_killed?: boolean;
  failure_classification?: CandidateFailureClassification;
  retry_attempts?: CandidateRetryAttempt[];
  patch_path: string;
  stdout_path: string;
  stderr_path: string;
  changed_files: string[];
  head_after_agent: string;
  collection_error?: string;
  capture_identity?: { status: "verified"; manifest_path: string; tree: string; patch_sha256: string };
  lifecycle_error?: string;
  home_image_id?: string;
  grade?: {
    fixed?: import("./fixed-verifier").FixedVerifierResult;
    preparation: CommandEvidence;
    evaluator_error?: string;
    supplemental_infrastructure_error?: string;
    semantic?: Record<string, CriterionEvidence[]>;
    supplemental_repeat?: CommandEvidence;
    router_suite: CommandEvidence;
    elapsed_ms: number;
    passed: boolean;
  };
}

export interface RunState {
  schema_version: 1;
  profile?: BenchmarkProfile;
  submodules?: Array<{ path: string; sha: string; source: string }>;
  id: string;
  created_at: string;
  status: "prepared" | "running" | "complete" | "partial";
  error?: string;
  source: { path: string; base_commit: string; base_tree: string; source_timestamp: number; forbidden_commit: string };
  task: { path: string; sha256: string };
  task_pack?: { id: string; path: string; sha256: string };
  upstream_reference?: { base_commit: string; end_commit: string; files: Array<{ path: string; sha256: string }> };
  criteria?: { path: string; sha256: string; contract: import("./semantic").CriteriaContract };
  image: string;
  image_id?: string;
  dependency_image?: { key: string; base_image: string; image_id: string };
  evaluator_cache_image?: { key: string; image_id: string };
  home_storage?: "docker-cow";
  runtime_plugin_image?: { key: string; image_id: string };
  runtime_homes?: Record<string, { key: string; image_id: string }>;
  comparison?: Comparison;
  experiment?: import("./factorial").GuidanceLauncherExperiment;
  network_policy?: NetworkPolicy;
  fixed_verifier?: { mode: "fixed-verifier"; config_path: string; config_sha256: string; task_directory: string; prompt_path: string };
  fixed_verifiers?: Record<ArmName, Array<{ result_path: string; result: import("./fixed-verifier").FixedVerifierResult }>>;
  auto_compact_limit?: number;
  arm_order?: ArmOrder;
  trial?: { set_id: string; index: number; controls_sha256: string; plan_sha256: string };
  protected_runtime?: { boundary: "direct-egress-vs-router-only"; scripts: Array<{ path: string; sha256: string }> };
  mekugi_build?: { identity: import("./provenance").MekugiBuild; files: Array<{ path: string; sha256: string }> };
  mekugi_exports?: { capture: string; metrics: string; validator: { path: string; sha256: string }; reader: { path: string; sha256: string } };
  mekugi_exports_by_arm?: Partial<Record<ArmName, { capture: string; metrics: string; validator: { path: string; sha256: string }; reader: { path: string; sha256: string } }>>;
  mekugi_flags?: string[];
  imported_control?: { source_run_id: string; bundle_sha256: string; controls_sha256: string; stdout_sha256: string; stderr_sha256: string };
  planned_imports?: ArmImport[];
  evaluation?: EvaluationPlan;
  imported_arms?: Record<ArmName, {
    source_run_id: string; source_arm: ArmName; bundle_sha256: string; label: string;
    directory: string; evidence_arm: ArmName; files: Array<{ path: string; sha256: string }>;
  }>;
  execution: { provider?: GoogleProvider; model: BenchmarkModel | "gpt-6-sol"; reasoning_effort: ReasoningEffort; service_tier: string; current_launcher?: CodexLauncher; profile?: string };
  resource_limits: ResourceLimits;
  timeout_seconds: number;
  runaway_guard?: RunawayGuardConfig;
  arm_configurations?: ArmConfiguration[];
  arm_settings?: Record<ArmName, ArmSettings>;
  setup_revisions?: Record<ArmName, { commit: string; tree: string; manifest: string; manifest_sha256: string; worktree?: boolean }>;
  snapshot_manifest: string;
  current_snapshot: { captured_at: string; manifest_sha256: string };
  runtime_tools: {
    bun: string;
    bun_sha256: string;
    codex_source: string;
    codex_version: string;
    codex_sha256: string;
    codex_code_mode_host_source: string;
    /** Absolute host tool-store mount source, or a run-relative empty store for isolated comparisons. */
    current_setup_installs: string;
    current_setup_files: string;
    current_setup_files_sha256: string;
    current_setup_mise_sha256?: string;
    current_setup_mise_source?: string;
    /** Bind shared executables read-only unless pinned in the image. */
    shared_binaries?: boolean;
    preflight_cache?: { go_build: string; go_pkg: string; bun?: string; source_run: string };
    codex_code_mode_host_sha256: string;
    mekugi_source?: string;
    mekugi_exec_source?: string;
    mekugi_exec_sha256?: string;
    mekugi_sha256?: string;
    agy_sha256?: string;
    mekugi_in_image?: boolean;
    mekugi_runtime?: import("./mekugi-runtime").MekugiRuntimeFile[];
    mekugi_runtime_libs?: import("./mekugi-runtime").MekugiRuntimeLibrary[];
    codex_code_mode_host_size: number;
  };
  operator: { uid: number; gid: number };
  /** Infrastructure problems that invalidate interpretation without discarding captured evidence. */
  invalidity_reasons?: string[];
  /** Arms intentionally selected for this attempt; absent on a prepared run. */
  selected_arms?: ArmName[];
  arms: Record<ArmName, { repository: string; home_template: string; launcher?: "codex" | "mekugi" }>;
  pricing?: unknown;
  /** New judge rate kept separate so historical trial pricing controls stay immutable. */
  judge_pricing?: { captured_at: string; rate: import("./usage").ModelPricing };
  results?: Partial<Record<ArmName, ArmResult>>;
  arm_attempts?: Partial<Record<ArmName, {
    codex_home: string;
    container: string;
    started_at: string;
    finished_at?: string;
    status: "started" | "stopped" | "failed";
    error?: string;
    home_image_id?: string;
  }>>;
  preflight?: { status: "running" | "complete" | "failed"; started_at: string; finished_at?: string; error?: string };
  finishing_history?: NonNullable<RunState["finishing"]>[];
  finishing?: {
    status: "running" | "complete" | "failed";
    started_at: string;
    finished_at?: string;
    error?: string;
    bundle_path: string;
  };
  judge?: JudgeReport;
}

export const qualityAspectKeys = ["simplicity", "performance", "approach"] as const;
export interface QualityAspectAssessment {
  status: "satisfactory" | "concern" | "unassessed";
  basis: "source" | "executed" | "none";
  reasoning: string;
}
export type QualityAspects = Record<(typeof qualityAspectKeys)[number], QualityAspectAssessment>;

export const LEGACY_SCORE_RUBRIC = "legacy-four-axis-v1";
export const CURRENT_SCORE_RUBRIC = "expanded-seven-axis-v2";
export const SCORE_WEIGHTS = { correctness: 25, simplicity: 25, completeness: 20, performance: 12, maintainability: 10, approach: 4, test_quality: 4 } as const;
export const LEGACY_SCORE_WEIGHTS = { correctness: 50, completeness: 20, maintainability: 20, test_quality: 10 } as const;
export const SCORE_LABELS = { correctness: "Correctness", simplicity: "Simplicity", completeness: "Completeness", performance: "Implementation performance", maintainability: "Maintainability", approach: "Approach", test_quality: "Test quality" } as const;
export const SCORE_RUBRICS = {
  [LEGACY_SCORE_RUBRIC]: { label: "Legacy four-axis rubric", weights: LEGACY_SCORE_WEIGHTS },
  [CURRENT_SCORE_RUBRIC]: { label: "Expanded seven-axis rubric", weights: SCORE_WEIGHTS },
} as const;
export const SCORING_CATALOG = { current_rubric: CURRENT_SCORE_RUBRIC, legacy_rubric: LEGACY_SCORE_RUBRIC, labels: SCORE_LABELS, rubrics: SCORE_RUBRICS } as const;
export type ScoreAxis = keyof typeof SCORE_WEIGHTS;
export type ScoreRubric = keyof typeof SCORE_RUBRICS;
export const SCORE_KEYS = Object.keys(SCORE_WEIGHTS) as ScoreAxis[];
export const LEGACY_SCORE_KEYS = Object.keys(LEGACY_SCORE_WEIGHTS) as Array<keyof typeof LEGACY_SCORE_WEIGHTS>;
export interface JudgeScore {
  correctness: number;
  completeness: number;
  maintainability: number;
  test_quality: number;
  simplicity?: number | null;
  performance?: number | null;
  approach?: number | null;
  weighted_total: number | null;
  /** Missing provenance denotes the original four-axis rubric in retained records. */
  rubric?: ScoreRubric;
}
export const scoreRubric = (score: JudgeScore): ScoreRubric => score.rubric ?? LEGACY_SCORE_RUBRIC;

export interface JudgePass {
  pass: 1 | 2;
  presentation: ArmName[];
  scores: Record<CandidateId, JudgeScore>;
  evidence: string[];
  issues: Array<{ candidate: CandidateId; severity: "critical" | "major" | "minor"; detail: string }>;
  winner: CandidateId | "tie" | "none";
  criteria?: Record<CandidateId, CriterionEvidence[]>;
  quality_aspects?: Record<CandidateId, QualityAspects>;
  rationale: string;
  reused?: Record<CandidateId, { source_run_id: string; source_arm: ArmName; pass: 1 | 2 }>;
}

export interface JudgeAttempt {
  home_image_id?: string;
  service_tier?: "default" | "priority" | "fast";
  stage?: string;
  pass: 1 | 2;
  attempt: number;
  status: "running" | "complete" | "failed" | "canceled";
  started_at: string;
  finished_at?: string;
  stdout_path: string;
  stderr_path: string;
  usage_home: string;
  error?: string;
  retry_delay_ms?: number;
}

export interface JudgeReport {
  status: "incomplete" | "complete" | "failed" | "canceled";
  started_at: string;
  finished_at?: string;
  /** Older completed reports retain their original judge model. */
  model: "gpt-6.2-sol" | "gpt-6.1-sol" | "gpt-6-sol" | "gpt-5.6-sol";
  /** Medium is retained for completed reports created before high became the judge default. */
  reasoning_effort: "medium" | "high";
  /** Optional because completed medium/default reports predate persisted judge-tier metadata. */
  service_tier?: "default" | "priority" | "fast";
  passes: JudgePass[];
  agreement?: boolean;
  winner: ArmName | "tie" | "none";
  disagreement?: string;
  failed_pass?: 1 | 2;
  error?: string;
  attempts?: JudgeAttempt[];
  usage_homes: string[];
  recovery?: { started_at: string; previous_error: string; reused_passes: number[] };
}
