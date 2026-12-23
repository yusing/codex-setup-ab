export const COMMAND_OPTIONS: Record<string, string[]> = {
    serve: ["host", "port"],
    launch: ["evaluation-mode", "evaluation-baselines", "import-arms", "preset", "task", "task-file", "prepare-only", "confirm-paid-inference", "count", "order", "source", "profile", "codex-profile", "base", "forbidden", "criteria", "task-pack", "model", "reasoning-effort", "parallel-work", "auto-compact-limit", "current-home", "runtime-home", "setup-a-commit", "setup-b-commit", "arms", "arm-settings", "review-treatment", "comparison", "mekugi-flags", "mekugi-source", "mekugi-build", "protect-mekugi", "current-launcher", "mekugi-bin", "grok-bin", "bun-bin", "image", "timeout", "cpus", "memory", "pids-limit", "max-turns", "max-total-tokens", "stuck-loop-limit", "network-policy", "egress-allowlist", "docker-bin", "auth-file", "grok-auth-file", "output-parent"],
    prepare: ["auto-compact-limit", "profile", "codex-profile", "model", "reasoning-effort", "parallel-work", "source", "base", "forbidden", "task", "criteria", "task-pack", "output-parent", "current-home", "runtime-home", "setup-a-commit", "setup-b-commit", "arms", "arm-settings", "review-treatment", "comparison", "mekugi-flags", "mekugi-source", "mekugi-build", "protect-mekugi", "current-launcher", "mekugi-bin", "grok-bin", "bun-bin", "image", "docker-bin", "timeout", "cpus", "memory", "pids-limit", "max-turns", "max-total-tokens", "stuck-loop-limit", "network-policy", "egress-allowlist"],
    "prepare-trials": ["run-dir", "count", "order", "output-parent", "docker-bin"],
    "prepare-suite": ["suite", "sources-file", "count", "comparison", "order", "output-parent", "current-home", "review-treatment", "mekugi-flags", "mekugi-source", "mekugi-build", "mekugi-bin", "bun-bin", "image", "timeout", "cpus", "memory", "pids-limit", "max-turns", "max-total-tokens", "stuck-loop-limit", "network-policy", "egress-allowlist", "docker-bin"],
    "run-suite": ["suite-run", "auth-file", "docker-bin", "confirm-paid-inference"],
    "report-suite": ["suite-run"],
    "run-trials": ["trial-set", "auth-file", "grok-auth-file", "docker-bin", "confirm-paid-inference"],
    "report-trials": ["trial-set"],
    preflight: ["run-dir", "docker-bin"],
    "configure-fixed": ["run-dir", "config", "task-dir", "prompt-path"],
    "verify-fixed": ["run-dir", "docker-bin", "arm", "config", "task-dir", "prompt-path"],
    run: ["evaluation-mode", "evaluation-baselines", "import-arms", "run-dir", "auth-file", "grok-auth-file", "docker-bin", "arm", "control-run", "control-bundle-sha256", "confirm-paid-inference"],
    finish: ["run-dir", "auth-file", "docker-bin", "confirm-paid-inference", "recover-judge"],
    reevaluate: ["run-dir", "output-parent", "auth-file", "docker-bin", "confirm-paid-inference"],
    judge: ["run-dir", "auth-file", "docker-bin", "confirm-paid-inference"],
    remeter: ["run-dir", "exclusions"],
    "first-request-diff": ["run-dir", "arm", "against-run", "against-arm"],
    report: ["run-dir", "output-dir", "source-assessments"],
    invalidate: ["run-dir", "reason"],
};

export type CliOptions = Record<string, string | boolean>;
export const BOOLEAN_FLAGS = new Set(["parallel-work", "confirm-paid-inference", "protect-mekugi", "recover-judge", "prepare-only"]);
