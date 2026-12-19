export interface PairedObservation {
  task_id: string;
  attempt_id: string;
  baseline: number | null;
  treatment: number | null;
  source: "fresh" | "historical";
  schedule: string;
}
export interface BootstrapOptions { samples?: number; seed?: number }
const finite = (value: number | null): value is number => typeof value === "number" && Number.isFinite(value);
const mean = (values: number[]): number | null => {
  if (!values.length) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return Number.isFinite(sum) ? sum / values.length : values.reduce((total, value) => total + value / values.length, 0);
};
function quantile(sorted: number[], probability: number): number {
  const position = (sorted.length - 1) * probability;
  const low = Math.floor(position), high = Math.ceil(position);
  const fraction = position - low;
  return sorted[low]! * (1 - fraction) + sorted[high]! * fraction;
}

/** Resample task means, retaining all matched repeats inside each sampled task. */
export function pairedTaskUncertainty(observations: PairedObservation[], options: BootstrapOptions = {}) {
  const samples = options.samples ?? 5000, seed = options.seed ?? 1101;
  if (!Number.isSafeInteger(samples) || samples < 100 || samples > 1000000
    || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error("invalid bootstrap settings");
  const cohorts = new Set(observations.map(item => JSON.stringify([item.source, item.schedule])));
  if (cohorts.size > 1) throw new Error("paired uncertainty cannot pool historical/fresh runs or different schedules");
  const ids = new Set<string>();
  for (const item of observations) {
    if (!item.task_id || !item.attempt_id || !item.schedule || !["fresh", "historical"].includes(item.source)) throw new Error("invalid paired identity");
    const key = JSON.stringify([item.task_id, item.attempt_id]);
    if (ids.has(key)) throw new Error("duplicate paired task/attempt identity");
    ids.add(key);
  }
  const tasks = [...new Set(observations.map(item => item.task_id))].sort().map(task_id => {
    const planned = observations.filter(item => item.task_id === task_id);
    const matched = planned.filter(item => finite(item.baseline) && finite(item.treatment))
      .sort((a, b) => a.attempt_id.localeCompare(b.attempt_id));
    const differences = matched.map(item => item.treatment! - item.baseline!);
    if (differences.some(value => !Number.isFinite(value))) throw new Error("paired difference overflow");
    return { task_id, planned_pairs: planned.length, matched_pairs: matched.length,
      baseline_mean: mean(matched.map(item => item.baseline!)), treatment_mean: mean(matched.map(item => item.treatment!)),
      difference: mean(differences) };
  });
  const effects = tasks.flatMap(item => item.difference === null ? [] : [item.difference]);
  let state = seed;
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
  const draws = effects.length < 2 ? [] : Array.from({ length: samples }, () => {
    let sum = 0;
    for (let i = 0; i < effects.length; i++) sum += effects[Math.floor(random() * effects.length)]! / effects.length;
    return sum;
  }).sort((a, b) => a - b);
  return {
    schema: "codex-ab.paired-uncertainty.v1" as const,
    source: observations[0]?.source ?? null, schedule: observations[0]?.schedule ?? null,
    weighting: "equal task; matched repeats averaged within task" as const,
    planned_tasks: tasks.length, matched_tasks: effects.length, planned_pairs: observations.length,
    matched_pairs: tasks.reduce((sum, task) => sum + task.matched_pairs, 0),
    mean_difference: mean(effects), tasks,
    interval: { method: "paired task bootstrap percentile" as const, confidence: 0.95, samples, seed,
      lower: draws.length ? quantile(draws, 0.025) : null, upper: draws.length ? quantile(draws, 0.975) : null,
      status: effects.length < 2 ? "unavailable" : effects.length < 5 ? "unstable" : "available",
      caveat: effects.length < 2 ? "At least two distinct matched tasks are required; repeats on one task do not identify cross-task uncertainty."
        : effects.length < 5 ? "Fewer than five matched tasks: percentile intervals are unstable and have limited resolution; this reporting threshold is a caution, not a validity guarantee."
        : "Task resampling describes the observed task set; it does not establish causal effects or generalization to other tasks.",
    },
  };
}

function pairedCohorts(observations: PairedObservation[]) {
  const groups = new Map<string, PairedObservation[]>();
  for (const item of observations) {
    const key = JSON.stringify([item.source, item.schedule]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  return [...groups.keys()].sort().map(key => groups.get(key)!);
}

export function pairedUncertaintyByCohort(observations: PairedObservation[], options: BootstrapOptions = {}) {
  return pairedCohorts(observations).map(group => pairedTaskUncertainty(group, options));
}

function outcomeCounts() {
  return { wins: 0, losses: 0, both_pass: 0, both_fail: 0, unmatched: 0 };
}

/** Partition the very same binary pairs used for pass-rate uncertainty. */
export function pairedOutcomes(baseline_arm: string, treatment_arm: string, passRates: PairedObservation[]) {
  return pairedCohorts(passRates).map(group => {
    const { source, schedule } = group[0]!;
    const totals = outcomeCounts();
    const tasks = new Map<string, {
      task_id: string;
      counts: typeof totals;
      attempts: { attempt_id: string; outcome: keyof typeof totals }[];
    }>();
    for (const { task_id, attempt_id, baseline, treatment } of group) {
      if ((baseline !== null && baseline !== 0 && baseline !== 1)
        || (treatment !== null && treatment !== 0 && treatment !== 1)) throw new Error("expected binary pass observations");
      const outcome = baseline === null || treatment === null ? "unmatched"
        : baseline === treatment ? baseline ? "both_pass" : "both_fail"
        : treatment ? "wins" : "losses";
      if (!tasks.has(task_id)) tasks.set(task_id, { task_id, counts: outcomeCounts(), attempts: [] });
      const task = tasks.get(task_id)!;
      task.attempts.push({ attempt_id, outcome });
      task.counts[outcome]++;
      totals[outcome]++;
    }
    return { baseline_arm, treatment_arm, source, schedule, totals, tasks: [...tasks.values()] };
  });
}

export function pairedOutcomesMarkdown(groups: ReturnType<typeof pairedOutcomes>, labels: Record<string, string>,
  reports: Map<string, { index: number; path: string }>): string {
  if (!groups.length) return "";
  const sections = groups.map(({ baseline_arm, treatment_arm, source, schedule, totals, tasks }) => {
    const label = (arm: string) => labels[arm] ? `${labels[arm]} (\`${arm}\`)` : arm;
    const row = (name: string, counts: typeof totals, links: string) =>
      `| ${name} | ${counts.wins} | ${counts.losses} | ${counts.both_pass} | ${counts.both_fail} | ${counts.unmatched} | ${links} |`;
    const rows = tasks.map(({ task_id, counts, attempts }) => {
      const links = attempts.flatMap(({ attempt_id, outcome }) => {
        if (outcome !== "wins" && outcome !== "losses") return [];
        const name = outcome === "wins" ? "Win" : "Loss";
        const report = reports.get(attempt_id)!;
        return [`[${name} ${report.index}](${report.path})`];
      });
      return row(task_id.split("@")[0]!, counts, links.join(", "));
    });
    if (tasks.length > 1) rows.push(row("All pairs", totals, ""));
    return `### ${label(treatment_arm)} vs ${label(baseline_arm)} · ${source} / ${schedule}

| Task | Wins | Losses | Both passed | Both failed | Unmatched | Pair reports |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
${rows.join("\n")}`;
  });
  return `## Paired outcomes

A win means only the first setup in each heading passed. A loss means
only the baseline passed. Pairs with either result unscored are unmatched.
Each repeat counts once here. The uncertainty estimate weights tasks equally.

${sections.join("\n\n")}\n`;
}

export function uncertaintyMarkdown(groups: Record<string, ReturnType<typeof pairedUncertaintyByCohort>>): string {
  const n = (value: number | null) => value === null ? "unavailable" : Number(value.toFixed(6));
  return `## Paired uncertainty across tasks\n\nEach task has equal weight. Repeats are averaged within a task before a deterministic 95% task bootstrap; they do not increase the number of distinct tasks. Schedules and historical controls remain separate. Fewer than two tasks has no cross-task interval; fewer than five is marked unstable.\n\n| Metric / comparison | Source / schedule | Matched tasks | Matched pairs | Mean difference | 95% interval | Status |\n| --- | --- | ---: | ---: | ---: | --- | --- |\n${Object.entries(groups).flatMap(([metric, cohorts]) => cohorts.map(item => `| ${metric} | ${item.source} / ${item.schedule} | ${item.matched_tasks}/${item.planned_tasks} | ${item.matched_pairs}/${item.planned_pairs} | ${n(item.mean_difference)} | ${n(item.interval.lower)} to ${n(item.interval.upper)} | ${item.interval.status} |`)).join("\n")}\n`;
}
