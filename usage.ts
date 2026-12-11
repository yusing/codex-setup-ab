import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { createSessionDiagnostics, sessionDiagnostics, type SessionDiagnostics } from "./diagnostics";
import { journalEvidence } from "./journal";
import { mekugiMetricRuntimes, NATIVE_RESPONSE_METHOD, providerAttemptUsage, validCounter } from "./provider-usage";
import { evidenceLines, rolloutPaths } from "./rollout-evidence";

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_TIMEOUT_MS = 8_000;
const GROK_LONG_CONTEXT_TOKENS = 200_000;
const GROK_USD_TICKS_PER_DOLLAR = 10_000_000_000;
const LONG_CONTEXT_TOKENS = 272_000;

export const USAGE_KEYS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;

export type Usage = Record<(typeof USAGE_KEYS)[number], number>;

export interface PriceOverride {
  min_prompt_tokens: number;
  /** OpenRouter activates overrides strictly above its threshold; stock fallback tiers use >=. */
  min_prompt_tokens_exclusive?: boolean;
  prompt?: number | null;
  completion?: number | null;
  input_cache_read?: number | null;
  input_cache_write?: number | null;
}

export interface ModelPricing {
  model_id: string;
  source: string;
  /** All prices are USD per token. A null price is unknown; zero is a known free tier. */
  prompt: number | null;
  completion: number | null;
  input_cache_read: number | null;
  input_cache_write: number | null;
  overrides: PriceOverride[];
}

export interface PricingSnapshot {
  fetched_at: string;
  source: "openrouter+fallback" | "fallback";
  catalog_url: string;
  assumptions: string[];
  warnings: string[];
  models: Record<string, ModelPricing>;
}

export interface CostComponents {
  uncached_input_usd: number | null;
  cached_input_usd: number | null;
  cache_write_input_usd: number | null;
  output_usd: number | null;
}

export interface AgentUsage {
  model: string;
  thread_id: string;
  method: "token_usage_record" | "token_count.total_token_usage (request-cost approximation)" | "grok_usage.session (provider-recorded cost)" | "grok_usage.session (list-price estimate)" | "mekugi_capture.provider_attempts" | typeof NATIVE_RESPONSE_METHOD;
  usage: Usage;
  estimated_api_usd: number | null;
  recorded_api_usd?: number | null;
  request_count: number | null;
  mean_input_tokens: number | null;
  max_input_tokens: number | null;
  cost_components: CostComponents;
}

export interface MeteredRollouts {
  /** Absent in historical reports. `complete` is retained as a legacy observation flag. */
  measurement_schema?: "codex-ab.usage.v2";
  observation_validity?: "valid" | "partial" | "unavailable";
  request_coverage?: "verified" | "unverified" | "partial" | "unavailable";
  pricing_precision?: "per-request" | "aggregate-flat-rate" | "approximate" | "unavailable";
  coverage_basis?: string;
  unreconciled_cumulative?: Array<{ thread_id: string; model: string; usage: Usage }>;
  journal?: import("./journal").JournalEvidence;
  sessions: SessionDiagnostics[];
  agents: AgentUsage[];
  totals: Usage & {
    estimated_api_usd: number | null;
    command_seconds: number | null;
  };
  warnings: string[];
  complete: boolean;
  /** Present when Mekugi provider attempts replaced rollout usage: Codex-recorded requests per thread. */
  recorded_api_usd?: number | null;
  codex_visible_requests?: Record<string, number | null>;
  /** Ordered within each thread; null means request-level evidence is unavailable. */
  cache_usage?: {
    requests: Array<{ thread_id: string; model: string; usage: Usage }> | null;
    /** Observed startup usage only, excluded from paired task totals. */
    prewarm: { usage: Usage; request_count: number; estimated_api_usd: number | null } | null;
  };
}

/** A parseable observation is not proof that every billable request was retained. */
export function costRankingEligible(usage: MeteredRollouts | undefined): boolean {
  return usage?.measurement_schema === "codex-ab.usage.v2"
    && usage.observation_validity === "valid" && usage.request_coverage === "verified"
    && (usage.pricing_precision === "per-request" || usage.pricing_precision === "aggregate-flat-rate")
    && usage.totals.estimated_api_usd !== null && Number.isFinite(usage.totals.estimated_api_usd)
    && usage.totals.estimated_api_usd >= 0;
}

type JsonObject = Record<string, unknown>;

interface SessionFile {
  threadId: string;
  session: SessionDiagnostics;
}

interface UsageCandidate {
  key: string | null;
  fileThreadId: string;
  ownerThreadId: string;
  model: string;
  usage: Usage;
  position: number;
}

interface RequestUsage {
  threadId: string;
  model: string;
  usage: Usage;
  excluded?: boolean;
}

const FALLBACK_USD_PER_MILLION: Record<string, {
  prompt: number;
  completion: number;
  input_cache_read: number;
  input_cache_write?: number;
  long_prompt?: number;
  long_completion?: number;
  long_input_cache_read?: number;
  long_input_cache_write?: number;
}> = {
  "gpt-6-astra": { prompt: 10, completion: 50, input_cache_read: 1, input_cache_write: 12.5, long_prompt: 20, long_completion: 75, long_input_cache_read: 2, long_input_cache_write: 25 },
  "gpt-6-astra-pro": { prompt: 10, completion: 50, input_cache_read: 1, input_cache_write: 12.5, long_prompt: 20, long_completion: 75, long_input_cache_read: 2, long_input_cache_write: 25 },
  "gpt-6.1-sol": { prompt: 2, completion: 10, input_cache_read: 0.1, input_cache_write: 2.5, long_prompt: 4, long_completion: 15, long_input_cache_read: 0.2, long_input_cache_write: 5 },
  "gpt-6.1-terra": { prompt: 1, completion: 5, input_cache_read: 0.05, input_cache_write: 1.25, long_prompt: 2, long_completion: 7.5, long_input_cache_read: 0.1, long_input_cache_write: 2.5 },
  "gpt-6.2-astra": { prompt: 8, completion: 40, input_cache_read: 0.4, input_cache_write: 10, long_prompt: 16, long_completion: 60, long_input_cache_read: 0.8, long_input_cache_write: 20 },
  // List rates: Standard with 30-minute prompt-cache writes.
  "gpt-6.3-astra": { prompt: 8, completion: 40, input_cache_read: 0.4, input_cache_write: 10, long_prompt: 16, long_completion: 60, long_input_cache_read: 0.8, long_input_cache_write: 20 },
  "gpt-6.2-sol": { prompt: 2, completion: 10, input_cache_read: 0.1, input_cache_write: 2.5, long_prompt: 4, long_completion: 15, long_input_cache_read: 0.2, long_input_cache_write: 5 },
  "gpt-6-sol": { prompt: 2, completion: 10, input_cache_read: 0.2, input_cache_write: 2.5, long_prompt: 4, long_completion: 15, long_input_cache_read: 0.4, long_input_cache_write: 5 },
  "gpt-6-luna": { prompt: 0.1, completion: 0.5, input_cache_read: 0.01, input_cache_write: 0.125, long_prompt: 0.2, long_completion: 0.75, long_input_cache_read: 0.02, long_input_cache_write: 0.25 },
  "gpt-5.6-sol": { prompt: 4, completion: 20, input_cache_read: 0.4, input_cache_write: 5, long_prompt: 8, long_completion: 30, long_input_cache_read: 0.8, long_input_cache_write: 10 },
  "gpt-5.6-terra": { prompt: 2, completion: 12, input_cache_read: 0.2, input_cache_write: 2.5, long_prompt: 4, long_completion: 18, long_input_cache_read: 0.4, long_input_cache_write: 5 },
  "gpt-5.6-luna": { prompt: 0.2, completion: 1.2, input_cache_read: 0.02, input_cache_write: 0.25, long_prompt: 0.4, long_completion: 1.8, long_input_cache_read: 0.04, long_input_cache_write: 0.5 },
  "grok-4.6": { prompt: 2, completion: 6, input_cache_read: 0.5, long_prompt: 4, long_completion: 12, long_input_cache_read: 1 },
  "grok:grok-4.6": { prompt: 2, completion: 6, input_cache_read: 0.5, long_prompt: 4, long_completion: 12, long_input_cache_read: 1 },
  "grok-4.7": { prompt: 1.6, completion: 4.8, input_cache_read: 0.4, long_prompt: 3.2, long_completion: 9.6, long_input_cache_read: 0.8 },
  "grok:grok-4.7": { prompt: 1.6, completion: 4.8, input_cache_read: 0.4, long_prompt: 3.2, long_completion: 9.6, long_input_cache_read: 0.8 },
};

function emptyUsage(): Usage {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function addUsage(target: Usage, source: Usage): void {
  const sums = USAGE_KEYS.map(key => target[key] + source[key]);
  if (sums.some(value => !validCounter(value))) throw new Error("usage aggregation exceeds safe integer range");
  for (const [index, key] of USAGE_KEYS.entries()) target[key] = sums[index]!;
}

function usageFrom(value: unknown, context: string, warnings: string[]): Usage | null {
  if (!isObject(value)) {
    warnings.push(`${context}: missing usage object`);
    return null;
  }
  const usage = emptyUsage();
  let valid = true;
  for (const key of USAGE_KEYS) {
    const tokenCount = value[key];
    if (!validCounter(tokenCount)) {
      warnings.push(`${context}: ${key} is missing or invalid`);
      valid = false;
      continue;
    }
    usage[key] = tokenCount;
  }
  // Cache reads and reasoning are subsets in Codex's schema; cache writes are
  // separately charged. Do not impose a total-token identity on other providers.
  if (valid && (usage.cached_input_tokens > usage.input_tokens || usage.reasoning_output_tokens > usage.output_tokens)) {
    warnings.push(`${context}: cache/reasoning tokens exceed their owning totals`);
    valid = false;
  }
  return valid ? usage : null;
}

function modelSlug(model: string): string {
  return model.trim().toLowerCase().split("/").at(-1) ?? "";
}

function fallbackPricing(model: string, rates: (typeof FALLBACK_USD_PER_MILLION)[string]): ModelPricing {
  const perToken = (rate: number) => rate / 1_000_000;
  const overrides: PriceOverride[] = [];
  if (rates.long_prompt !== undefined) {
    overrides.push({
      min_prompt_tokens: model.includes("grok-4.") ? GROK_LONG_CONTEXT_TOKENS : LONG_CONTEXT_TOKENS,
      min_prompt_tokens_exclusive: !model.includes("grok-4."),
      prompt: perToken(rates.long_prompt),
      completion: perToken(rates.long_completion!),
      input_cache_read: perToken(rates.long_input_cache_read!),
      ...(rates.long_input_cache_write !== undefined ? { input_cache_write: perToken(rates.long_input_cache_write) } : {}),
    });
  }
  return {
    model_id: model,
    source: `fallback:${model}`,
    prompt: perToken(rates.prompt),
    completion: perToken(rates.completion),
    input_cache_read: perToken(rates.input_cache_read),
    input_cache_write: rates.input_cache_write === undefined ? null : perToken(rates.input_cache_write),
    overrides,
  };
}

/** Price a newly selected model without changing a recorded snapshot. */
export function embeddedFallbackPricing(model: string): ModelPricing {
  const rates = FALLBACK_USD_PER_MILLION[model];
  if (!rates) throw new Error(`no embedded fallback price for ${model}`);
  return fallbackPricing(model, rates);
}

function nullablePrice(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function openRouterPricing(item: JsonObject): ModelPricing | null {
  const id = typeof item.id === "string" ? item.id : "";
  if (!id || id.toLowerCase().includes(":batch") || !isObject(item.pricing)) return null;
  const overrides: PriceOverride[] = [];
  if (Array.isArray(item.pricing.overrides)) {
    for (const raw of item.pricing.overrides) {
      if (!isObject(raw) || typeof raw.min_prompt_tokens !== "number" || raw.min_prompt_tokens <= 0) continue;
      overrides.push({
        min_prompt_tokens: raw.min_prompt_tokens,
        min_prompt_tokens_exclusive: true,
        ...(Object.hasOwn(raw, "prompt") ? { prompt: nullablePrice(raw.prompt) } : {}),
        ...(Object.hasOwn(raw, "completion") ? { completion: nullablePrice(raw.completion) } : {}),
        ...(Object.hasOwn(raw, "input_cache_read") ? { input_cache_read: nullablePrice(raw.input_cache_read) } : {}),
        ...(Object.hasOwn(raw, "input_cache_write") ? { input_cache_write: nullablePrice(raw.input_cache_write) } : {}),
      });
    }
  }
  return {
    model_id: id,
    source: `openrouter:${id}`,
    prompt: nullablePrice(item.pricing.prompt),
    completion: nullablePrice(item.pricing.completion),
    input_cache_read: nullablePrice(item.pricing.input_cache_read),
    input_cache_write: nullablePrice(item.pricing.input_cache_write),
    overrides,
  };
}

/** Capture one reproducible pricing input for both A/B arms. */
export async function fetchPricing(): Promise<PricingSnapshot> {
  const models: Record<string, ModelPricing> = {};
  for (const [model, rates] of Object.entries(FALLBACK_USD_PER_MILLION)) {
    models[model] = fallbackPricing(model, rates);
  }

  const warnings: string[] = [];
  let fetchedCatalog = false;
  try {
    const response = await fetch(OPENROUTER_MODELS_URL, {
      headers: { Accept: "application/json", "User-Agent": "codex-ab-benchmark" },
      signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!isObject(body) || !Array.isArray(body.data)) throw new Error("catalog response has no data array");
    fetchedCatalog = true;
    for (const item of body.data) {
      if (!isObject(item)) continue;
      const parsed = openRouterPricing(item);
      if (!parsed) continue;
      const fullId = parsed.model_id.toLowerCase();
      models[fullId] = parsed;
      const slug = modelSlug(fullId);
      const existing = models[slug];
      if (!existing || fullId === slug || fullId === `openai/${slug}`) models[slug] = parsed;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`OpenRouter pricing unavailable; stock-model fallback rates used (${message})`);
  }

  return {
    fetched_at: new Date().toISOString(),
    source: fetchedCatalog ? "openrouter+fallback" : "fallback",
    catalog_url: OPENROUTER_MODELS_URL,
    assumptions: [
      "Prices are public list API rates in USD per token, not ChatGPT or Codex subscription rates.",
      "Each request selects its own long-context tier; OpenRouter overrides apply strictly above min_prompt_tokens, embedded OpenAI fallback tiers apply strictly above 272000 input tokens, and the Grok fallback tier applies at or above 200000 input tokens.",
      "Input includes cached input, cache writes are billed separately, and reasoning is already a subset of output.",
      "OpenRouter values take precedence when an exact model slug is available; embedded stock rates are the fallback.",
      "A missing price remains null; an explicit zero is retained as a known zero rate.",
    ],
    warnings,
    models,
  };
}

function responseKey(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const nested = responseKey(JSON.parse(trimmed));
        if (nested) return nested;
      } catch {
        // Ordinary response IDs are opaque strings, not JSON.
      }
    }
    return trimmed;
  }
  if (!isObject(value)) return null;
  for (const key of ["response", "response_id", "id"]) {
    if (Object.hasOwn(value, key)) {
      const nested = responseKey(value[key]);
      if (nested) return nested;
    }
  }
  return null;
}

function durationSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (!isObject(value)) return null;
  const seconds = typeof value.secs === "number" ? value.secs : 0;
  const nanos = typeof value.nanos === "number" ? value.nanos : 0;
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos) || seconds < 0 || nanos < 0) return null;
  return seconds + nanos / 1e9;
}

function ratesFor(pricing: PricingSnapshot, model: string): ModelPricing | null {
  const normalized = model.trim().toLowerCase();
  const withoutProvider = normalized.replace(/^grok:/, "");
  const withoutBuildAlias = withoutProvider.replace(/^(grok-4\.[67])-build$/, "$1");
  return pricing.models[normalized] ?? pricing.models[modelSlug(normalized)]
    ?? pricing.models[withoutProvider] ?? pricing.models[withoutBuildAlias] ?? null;
}

function requestCost(usage: Usage, rates: ModelPricing): CostComponents {
  let prompt = rates.prompt;
  let completion = rates.completion;
  let cacheRead = rates.input_cache_read;
  let cacheWrite = rates.input_cache_write;
  for (const override of [...rates.overrides].sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens)) {
    const belowBoundary = override.min_prompt_tokens_exclusive
      ? usage.input_tokens <= override.min_prompt_tokens
      : usage.input_tokens < override.min_prompt_tokens;
    if (belowBoundary) continue;
    if (Object.hasOwn(override, "prompt")) prompt = override.prompt ?? null;
    if (Object.hasOwn(override, "completion")) completion = override.completion ?? null;
    if (Object.hasOwn(override, "input_cache_read")) cacheRead = override.input_cache_read ?? null;
    if (Object.hasOwn(override, "input_cache_write")) cacheWrite = override.input_cache_write ?? null;
  }
  const uncached = Math.max(usage.input_tokens - usage.cached_input_tokens, 0);
  const cost = (tokens: number, price: number | null): number | null =>
    tokens === 0 ? 0 : price === null || !Number.isFinite(price) || price < 0 || !Number.isFinite(tokens * price) ? null : tokens * price;
  return {
    uncached_input_usd: cost(uncached, prompt),
    cached_input_usd: cost(usage.cached_input_tokens, cacheRead),
    cache_write_input_usd: cost(usage.cache_write_input_tokens, cacheWrite),
    output_usd: cost(usage.output_tokens, completion),
  };
}

function sumCosts(items: CostComponents[]): CostComponents {
  const result: CostComponents = { uncached_input_usd: 0, cached_input_usd: 0, cache_write_input_usd: 0, output_usd: 0 };
  for (const item of items) for (const key of Object.keys(result) as Array<keyof CostComponents>) {
    result[key] = result[key] === null || item[key] === null ? null : result[key] + item[key];
  }
  return result;
}

function totalCost(costs: CostComponents): number | null {
  const values = Object.values(costs);
  return values.some(value => value === null) ? null : values.reduce<number>((sum, value) => sum + value!, 0);
}

/** Read Mekugi's own four-decimal API estimate, rather than repricing its provider attempts. */
function mekugiReportCost(report: string): number | null {
  const compact = /^Router session usage · Main turn: [^\n]+ · Total: [\d.]+[KMB]? in \/ [\d.]+[KMB]? out, \$([\d]+\.[\d]{4})(?: · [^\n]*)?$/.exec(report);
  if (compact) return Number(compact[1]);
  const totalRow = report.startsWith("Router session usage\n\n| Agent |")
    ? report.split("\n").find(row => row.startsWith("| Total |")) : undefined;
  const cells = totalRow?.split("|").slice(1, -1).map(cell => cell.trim());
  return cells?.length === 11 && cells[0] === "Total" && cells[10] === "0" && /^\$[\d]+\.[\d]{4}$/.test(cells[9] ?? "")
    ? Number(cells[9]!.slice(1)) : null;
}

/**
 * Read Mekugi's native session cost from its exported token-metrics markdown. Runs recorded
 * before that export carried the report as a final Codex agent message instead.
 */
export async function readMekugiNativeCost(stdoutPath: string, tokenMetricsPath?: string): Promise<number | null> {
  const exported = tokenMetricsPath ? await readFile(tokenMetricsPath, "utf8").catch(() => null) : null;
  if (exported !== null) return mekugiReportCost(exported);
  const contents = await readFile(stdoutPath, "utf8").catch(() => null);
  if (contents === null) return null;
  let cost: number | null = null;
  for (const line of contents.split("\n")) {
    let event: unknown;
    try { event = JSON.parse(line); } catch { continue; }
    if (!isObject(event) || event.type !== "item.completed" || !isObject(event.item) ||
        event.item.type !== "agent_message" || typeof event.item.text !== "string" ||
        !event.item.text.startsWith("Router session usage")) continue;
    cost = mekugiReportCost(event.item.text);
  }
  return cost;
}

/**
 * Replace a Mekugi arm's rollout usage with its validated provider attempts.
 * Router-local tool re-sends and provider retries never reach the Codex rollout,
 * although Mekugi's native cost includes them. Prewarm stays excluded because
 * direct Codex rollouts do not record it either. Returns why rollout usage was
 * kept, or null after replacement.
 */
export function applyMekugiProviderUsage(metered: MeteredRollouts, metrics: unknown, pricing?: PricingSnapshot,
  validatedCapture = false, nativeResponses?: unknown[][]): string | null {
  const native = nativeResponses !== undefined;
  const observation = native ? "native response" : "provider attempt";
  const runtimes = nativeResponses?.map(exchanges => ({ exchanges })) ?? mekugiMetricRuntimes(metrics);
  if (!runtimes) return "validated metrics have no provider exchanges";
  const exchanges = runtimes.flatMap(runtime => runtime.exchanges);
  const groups = new Map<string, { threadId: string; model: string; requests: Usage[] }>();
  const cacheRequests: NonNullable<MeteredRollouts["cache_usage"]>["requests"] = [];
  const prewarm = { usage: emptyUsage(), request_count: 0, estimated_api_usd: pricing ? 0 as number | null : null };
  let kindsKnown = !native;
  // Snapshots retain completion order, which can differ from request order.
  const orderKnown = !native && runtimes.length === 1
    && exchanges.every(exchange => isObject(exchange) && Number.isSafeInteger(exchange.sequence) && Number(exchange.sequence) >= 0)
    && new Set(exchanges.map(exchange => isObject(exchange) ? exchange.sequence : undefined)).size === exchanges.length;
  const ordered = orderKnown ? [...exchanges].sort((a, b) =>
    Number(isObject(a) ? a.sequence : 0) - Number(isObject(b) ? b.sequence : 0)) : exchanges;
  for (const exchange of ordered) {
    if (!isObject(exchange)) return "a provider exchange is not an object";
    const warming = exchange.request_kind === "prewarm";
    if (!["prewarm", "turn", "compaction"].includes(String(exchange.request_kind))) kindsKnown = false;
    const label = `exchange ${String(exchange.sequence)}`;
    if (!warming && (typeof exchange.thread_id !== "string" || !exchange.thread_id)) return `${label} has no thread id`;
    const observations = native ? [exchange] : exchange.provider_attempts;
    if (!Array.isArray(observations)) return `${label} has no provider attempts`;
    for (const attempt of observations) {
      if (!isObject(attempt)) return `${label} has an invalid provider attempt`;
      const counts = providerAttemptUsage(attempt);
      if (!counts) return `${label} has a ${observation} without complete usage`;
      const { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_tokens: reasoning } = counts;
      const model = typeof attempt.model === "string" && attempt.model ? attempt.model : null;
      if (!model) return `${label} has a provider attempt without a model`;
      const usage: Usage = {
        input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0,
        output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output,
      };
      if (warming) {
        addUsage(prewarm.usage, usage);
        prewarm.request_count++;
        const rates = pricing ? ratesFor(pricing, model) : null;
        const cost = rates ? totalCost(requestCost(usage, rates)) : null;
        prewarm.estimated_api_usd = prewarm.estimated_api_usd === null || cost === null ? null : prewarm.estimated_api_usd + cost;
        continue;
      }
      const threadId = exchange.thread_id as string;
      const key = `${threadId}\u0000${model}`;
      let group = groups.get(key);
      if (!group) groups.set(key, group = { threadId, model, requests: [] });
      group.requests.push(usage);
      cacheRequests.push({ thread_id: threadId, model, usage });
    }
  }
  const captured = new Set([...groups.values()].map(group => group.threadId));
  const rolloutThreads = new Set([
    ...metered.agents.map(agent => agent.thread_id),
    ...(metered.unreconciled_cumulative ?? []).map(item => item.thread_id),
  ]);
  const known = new Set(metered.sessions.map(session => session.thread_id));
  for (const threadId of captured) if (!known.has(threadId)) return `capture thread ${threadId} has no Codex rollout`;
  for (const threadId of rolloutThreads) if (!captured.has(threadId)) {
    return `rollout thread ${threadId} has no captured ${observation}s`;
  }
  if (!groups.size) return native ? "native capture has no metered task responses; zero usage is not established"
    : "provider capture has no metered task attempts; zero usage is not established";

  const visible: Record<string, number | null> = {};
  for (const agent of metered.agents) {
    const prior = Object.hasOwn(visible, agent.thread_id) ? visible[agent.thread_id]! : 0;
    visible[agent.thread_id] = prior === null || agent.request_count === null ? null : prior + agent.request_count;
  }
  const rolloutRequests = Object.values(visible).reduce<number | null>((sum, count) => sum === null || count === null ? null : sum + count, 0);
  const rolloutInput = metered.totals.input_tokens;
  const nullCosts: CostComponents = { uncached_input_usd: null, cached_input_usd: null, cache_write_input_usd: null, output_usd: null };
  metered.agents = [...groups.values()].map((group): AgentUsage => {
    const total = emptyUsage();
    for (const request of group.requests) addUsage(total, request);
    const rates = pricing ? ratesFor(pricing, group.model) : null;
    const costs = rates ? sumCosts(group.requests.map(request => requestCost(request, rates))) : { ...nullCosts };
    const estimated = totalCost(costs);
    return {
      model: group.model,
      thread_id: group.threadId,
      method: native ? NATIVE_RESPONSE_METHOD : "mekugi_capture.provider_attempts",
      usage: total,
      estimated_api_usd: estimated,
      request_count: group.requests.length,
      mean_input_tokens: group.requests.length ? total.input_tokens / group.requests.length : null,
      max_input_tokens: group.requests.reduce((peak, request) => Math.max(peak, request.input_tokens), 0),
      cost_components: costs,
    };
  }).sort((a, b) => a.thread_id.localeCompare(b.thread_id) || a.model.localeCompare(b.model));
  const totals = emptyUsage();
  for (const agent of metered.agents) addUsage(totals, agent.usage);
  metered.totals = { ...metered.totals, ...totals,
    estimated_api_usd: metered.agents.some(agent => agent.estimated_api_usd === null) ? null
      : metered.agents.reduce((sum, agent) => sum + agent.estimated_api_usd!, 0) };
  if (pricing && metered.totals.estimated_api_usd === null) {
    metered.complete = false;
    metered.warnings.push(`Mekugi ${observation}s have missing list-price rates`);
  }
  if (!native) {
    metered.codex_visible_requests = visible;
    metered.journal = journalEvidence(metrics) ?? undefined;
  }
  metered.cache_usage = { requests: orderKnown ? cacheRequests : null, prewarm: kindsKnown ? prewarm : null };
  const hasRolloutErrors = metered.warnings.some(warning => /cannot enumerate rollout files|invalid JSONL|cannot read rollout|missing session_meta/.test(warning));
  if (!hasRolloutErrors) delete metered.unreconciled_cumulative;
  const observedCount = metered.agents.reduce((sum, agent) => sum + agent.request_count!, 0);
  metered.measurement_schema = "codex-ab.usage.v2";
  metered.observation_validity = hasRolloutErrors ? "partial" : "valid";
  metered.request_coverage = !native && validatedCapture && !hasRolloutErrors ? "verified" : "unverified";
  metered.pricing_precision = metered.totals.estimated_api_usd === null ? "unavailable" : "per-request";
  metered.coverage_basis = hasRolloutErrors
    ? `Rollout discovery or parsing was incomplete; captured ${observation}s cannot establish complete coverage.`
    : native
      ? "Native Mekugi captures record completed responses, not individual provider attempts or retries."
      : validatedCapture
        ? "Every retained provider attempt has explicit complete usage in externally validated Mekugi captures; prewarm is separate."
        : "Provider attempt counters are valid observations; full capture validation was not supplied.";
  metered.warnings.push(native
    ? `Mekugi tokens and response counts use ${observedCount} validated native responses; individual provider attempts and retries are not recorded`
    : `Mekugi tokens and requests use ${observedCount} validated provider attempts, excluding prewarm; the Codex rollout recorded ${rolloutRequests ?? "unknown"} requests and ${rolloutInput} input tokens`);
  return null;
}

export interface MeterExclusions {
  response_ids: string[];
  command_ids: string[];
}

/** Meter every rollout in a dedicated per-arm Codex home. */
export async function meterRollouts(codexHome: string, pricing: PricingSnapshot, exclusions?: MeterExclusions, costSource: "rollout" | "native" = "rollout"): Promise<MeteredRollouts> {
  const warnings = [...pricing.warnings];
  let complete = true;
  const files: SessionFile[] = [];
  let paths: string[] = [];
  try {
    paths = await rolloutPaths(codexHome);
  } catch (error) {
    warnings.push(`cannot enumerate rollout files: ${error instanceof Error ? error.message : String(error)}`);
    complete = false;
  }

  const candidates: UsageCandidate[] = [];
  const fallbackByThread = new Map<string, Pick<RequestUsage, "model" | "usage">>();
  const potentiallyDelegatedCounters = new Set<string>();
  const modelsSeenByThread = new Map<string, Set<string>>();
  const commandIds = new Set<string>();
  let commandSeconds = 0;
  // Parsing diagnostics precede accounting diagnostics, as with the batch reader.
  const accountingWarnings: string[] = [];

  for (const path of paths) {
    const diagnostics = createSessionDiagnostics(path);
    const fileWarnings: string[] = [];
    const parseWarnings: string[] = [];
    const fileCandidates: UsageCandidate[] = [];
    const fileCommandIds = new Set<string>();
    const modelsSeen = new Set<string>();
    let fallback: Pick<RequestUsage, "model" | "usage"> | undefined;
    let delegatedCounter = false;
    let fileComplete = true;
    let fileCommandSeconds = commandSeconds;
    let currentModel = "unknown";
    let threadId = "";
    let metadataSeen = false;
    let position = 0;
    let lineNumber = 0;
    try {
      for await (const line of evidenceLines(path)) {
        lineNumber++;
        if (!line.trim()) continue;
        let event: JsonObject;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!isObject(parsed)) throw new Error("event is not an object");
          event = parsed;
        } catch (error) {
          parseWarnings.push(`${path}:${lineNumber}: invalid JSONL (${error instanceof Error ? error.message : String(error)})`);
          complete = false;
          continue;
        }
        diagnostics.consume(event, lineNumber);
        const eventPosition = position++;
        const payload = isObject(event.payload) ? event.payload : {};
        if (event.type === "session_meta" && isObject(event.payload) && !metadataSeen) {
          metadataSeen = true;
          threadId = typeof payload.id === "string" ? payload.id : typeof payload.session_id === "string" ? payload.session_id : "";
        }
        if (event.type === "turn_context" && typeof payload.model === "string") currentModel = payload.model;
        if (event.type === "world_state" && isObject(payload.state) && typeof payload.state.model === "string") currentModel = payload.state.model;
        if (currentModel !== "unknown") modelsSeen.add(currentModel);

        if (event.type === "token_usage_record") {
          const usage = usageFrom(payload.usage, `${path}: token_usage_record`, fileWarnings);
          if (!usage) {
            fileComplete = false;
            continue;
          }
          const declared = typeof payload.thread_id === "string" ? payload.thread_id : typeof payload.session_id === "string" ? payload.session_id : "";
          const key = responseKey(payload.response_id);
          if (!key) {
            fileWarnings.push(`${path}: token_usage_record has no usable response_id; cross-rollout deduplication is not guaranteed`);
            fileComplete = false;
          }
          fileCandidates.push({ key, fileThreadId: "", ownerThreadId: declared, model: currentModel, usage, position: eventPosition });
        }
        if (event.type === "event_msg" && payload.type === "token_count" && isObject(payload.info)) {
          if (Array.isArray(payload.info.orchestrated_role_token_usage) && payload.info.orchestrated_role_token_usage.length) delegatedCounter = true;
          const usage = usageFrom(payload.info.total_token_usage, `${path}: token_count.total_token_usage`, fileWarnings);
          if (usage) fallback = { model: currentModel, usage };
          else fileComplete = false;
        }
        if (event.type === "event_msg" && payload.type === "item_completed" && isObject(payload.item) && payload.item.type === "CommandExecution") {
          const id = typeof payload.item.id === "string" ? payload.item.id : null;
          if (id && (commandIds.has(id) || fileCommandIds.has(id))) continue;
          const duration = durationSeconds(payload.item.duration);
          if (duration === null) {
            fileWarnings.push(`${path}: completed command has missing or invalid duration`);
          } else {
            if (!id || !exclusions?.command_ids.includes(id)) fileCommandSeconds += duration;
            if (id) fileCommandIds.add(id);
          }
        }
      }
    } catch (error) {
      warnings.push(`${path}: cannot read rollout (${error instanceof Error ? error.message : String(error)})`);
      complete = false;
      continue;
    }
    for (const warning of parseWarnings) warnings.push(warning);
    if (!threadId) {
      warnings.push(`${path}: missing session_meta thread id`);
      complete = false;
      continue;
    }
    files.push({ threadId, session: diagnostics.finish(threadId) });
    for (const candidate of fileCandidates) {
      candidate.fileThreadId = threadId;
      candidates.push(candidate);
    }
    if (fallback) fallbackByThread.set(threadId, fallback);
    if (delegatedCounter) potentiallyDelegatedCounters.add(threadId);
    const priorModels = modelsSeenByThread.get(threadId) ?? new Set<string>();
    for (const model of modelsSeen) priorModels.add(model);
    modelsSeenByThread.set(threadId, priorModels);
    for (const id of fileCommandIds) commandIds.add(id);
    commandSeconds = fileCommandSeconds;
    for (const warning of fileWarnings) accountingWarnings.push(warning);
    complete &&= fileComplete;
  }

  if (files.length === 0) {
    warnings.push("no readable Codex rollout sessions found");
    complete = false;
  }
  for (const warning of accountingWarnings) warnings.push(warning);
  const knownThreads = new Set(files.map(file => file.threadId));
  // Cross-thread ownership can name a session encountered later in path order.
  for (const candidate of candidates) {
    if (!knownThreads.has(candidate.ownerThreadId)) candidate.ownerThreadId = candidate.fileThreadId;
  }

  const chosen = new Map<string, UsageCandidate>();
  const requests: RequestUsage[] = [];
  for (const candidate of candidates) {
    if (!candidate.key) {
      requests.push({ threadId: candidate.ownerThreadId, model: candidate.model, usage: candidate.usage });
      continue;
    }
    const prior = chosen.get(candidate.key);
    if (!prior) {
      chosen.set(candidate.key, candidate);
      continue;
    }
    const candidateDirect = candidate.fileThreadId === candidate.ownerThreadId ? 1 : 0;
    const priorDirect = prior.fileThreadId === prior.ownerThreadId ? 1 : 0;
    if (candidate.ownerThreadId !== prior.ownerThreadId) {
      warnings.push(`response_id ${candidate.key} names conflicting owning threads; using the best direct record`);
      complete = false;
    }
    if (candidateDirect > priorDirect || (candidateDirect === priorDirect && candidate.usage.total_tokens >= prior.usage.total_tokens)) {
      chosen.set(candidate.key, { ...candidate, position: candidate.fileThreadId === prior.fileThreadId
        ? Math.min(candidate.position, prior.position) : candidate.position });
    }
  }
  for (const id of exclusions?.response_ids ?? []) {
    if (!chosen.has(id)) throw new Error(`excluded response not found: ${id}`);
  }
  for (const id of exclusions?.command_ids ?? []) {
    if (!commandIds.has(id)) throw new Error(`excluded command not found: ${id}`);
  }
  // Keep a zero-valued owner record to prevent cumulative fallback from
  // restoring excluded usage, including when all of a thread's requests go.
  for (const candidate of chosen.values()) requests.push({
    threadId: candidate.ownerThreadId, model: candidate.model,
    excluded: exclusions?.response_ids.includes(candidate.key!) ?? false,
    usage: exclusions?.response_ids.includes(candidate.key!) ? emptyUsage() : candidate.usage,
  });


  const threadsWithRecords = new Set(requests.map((request) => request.threadId));
  const unreconciled: NonNullable<MeteredRollouts["unreconciled_cumulative"]> = [];
  const parents = new Set(files.map(file => file.session.parent_thread_id).filter(Boolean));
  for (const [threadId, fallback] of fallbackByThread) {
    if (threadsWithRecords.has(threadId)) continue;
    if (knownThreads.size > 1 || parents.has(threadId) || potentiallyDelegatedCounters.has(threadId)) {
      unreconciled.push({ thread_id: threadId, ...fallback });
      warnings.push(`${threadId}: cumulative counters may include delegated work; retained separately without adding them to child/request totals`);
      complete = false;
      continue;
    }
    requests.push({ threadId, model: fallback.model, usage: fallback.usage });
    warnings.push(`${threadId}: token_count.total_token_usage is cumulative and priced as one request; long-context cost is approximate`);
    const models = modelsSeenByThread.get(threadId);
    if (models && models.size > 1) {
      warnings.push(`${threadId}: cumulative token_count cannot be split across ${models.size} models`);
      complete = false;
    }
  }

  const meteredThreads = new Set(requests.map((request) => request.threadId));
  let hasUnmeteredThread = files.length === 0;
  for (const threadId of knownThreads) {
    if (meteredThreads.has(threadId)) continue;
    warnings.push(`${threadId}: session has no usable token usage; API cost is unknown`);
    complete = false;
    hasUnmeteredThread = true;
  }

  const groups = new Map<string, { threadId: string; model: string; usage: Usage; requests: Usage[]; approximate: boolean }>();
  for (const request of requests) {
    const key = `${request.threadId}\u0000${request.model}`;
    let group = groups.get(key);
    if (!group) {
      group = { threadId: request.threadId, model: request.model, usage: emptyUsage(), requests: [], approximate: !threadsWithRecords.has(request.threadId) };
      groups.set(key, group);
    }
    addUsage(group.usage, request.usage);
    if (!request.excluded) group.requests.push(request.usage);
  }

  const observationValidity: MeteredRollouts["observation_validity"] = requests.length === 0 ? "unavailable" : complete ? "valid" : "partial";
  const agents: AgentUsage[] = [];
  for (const group of groups.values()) {
    const rates = ratesFor(pricing, group.model);
    let estimated: number | null = 0;
    const costs: CostComponents = { uncached_input_usd: 0, cached_input_usd: 0, cache_write_input_usd: 0, output_usd: 0 };
    if (costSource === "native") {
      for (const key of Object.keys(costs) as Array<keyof CostComponents>) costs[key] = null;
      estimated = null;
    } else if (!rates) {
      for (const key of Object.keys(costs) as Array<keyof CostComponents>) costs[key] = null;
      estimated = null;
      warnings.push(`${group.threadId}/${group.model}: no API price for model`);
      complete = false;
    } else {
      for (const request of group.requests) {
        const components = requestCost(request, rates);
        for (const key of Object.keys(costs) as Array<keyof CostComponents>) {
          if (components[key] === null) costs[key] = null;
          else if (costs[key] !== null) costs[key] += components[key];
        }
      }
      const values = Object.values(costs);
      if (values.some(value => value === null)) {
        estimated = null;
        warnings.push(`${group.threadId}/${group.model}: required API price component is missing`);
        complete = false;
      } else {
        estimated = values.reduce<number>((total, value) => total + value!, 0);
      }
    }
    agents.push({
      model: group.model,
      thread_id: group.threadId,
      method: group.approximate ? "token_count.total_token_usage (request-cost approximation)" : "token_usage_record",
      usage: group.usage,
      request_count: group.approximate ? null : group.requests.length,
      mean_input_tokens: group.approximate || group.requests.length === 0 ? null : group.usage.input_tokens / group.requests.length,
      max_input_tokens: group.approximate || group.requests.length === 0 ? null : group.requests.reduce((peak, request) => Math.max(peak, request.input_tokens), 0),
      cost_components: costs,
      estimated_api_usd: estimated,
    });
  }
  agents.sort((a, b) => a.thread_id.localeCompare(b.thread_id) || a.model.localeCompare(b.model));

  const usageTotals = emptyUsage();
  let estimatedTotal: number | null = 0;
  for (const agent of agents) {
    addUsage(usageTotals, agent.usage);
    if (agent.estimated_api_usd === null) estimatedTotal = null;
    else if (estimatedTotal !== null) estimatedTotal += agent.estimated_api_usd;
  }
  if (hasUnmeteredThread) estimatedTotal = null;

  return {
    measurement_schema: "codex-ab.usage.v2",
    observation_validity: observationValidity,
    request_coverage: observationValidity === "unavailable" ? "unavailable" : observationValidity === "partial" ? "partial" : "unverified",
    pricing_precision: estimatedTotal === null ? "unavailable" : [...groups.values()].some(group => group.approximate) ? "approximate" : "per-request",
    coverage_basis: "Retained Codex records are observations; no supported pinned-runtime protocol proves complete request coverage or reconciles delegated cumulative counters.",
    ...(unreconciled.length ? { unreconciled_cumulative: unreconciled } : {}),
    agents,
    cache_usage: {
      requests: complete && files.length === knownThreads.size && candidates.every(candidate => candidate.key) &&
        [...chosen.values()].every(candidate => candidate.fileThreadId === candidate.ownerThreadId) &&
        [...meteredThreads].every(thread => threadsWithRecords.has(thread))
        ? [...chosen.values()].filter(candidate => !exclusions?.response_ids.includes(candidate.key!))
          .sort((a, b) => a.position - b.position)
          .map(candidate => ({ thread_id: candidate.ownerThreadId, model: candidate.model, usage: candidate.usage }))
        : null,
      prewarm: null,
    },
    sessions: files.map(file => file.session),
    totals: { ...usageTotals, estimated_api_usd: estimatedTotal, command_seconds: commandSeconds },
    warnings: [...new Set(warnings)],
    complete,
  };
}

async function grokTiming(directory: string, threadId: string): Promise<{ seconds: number | null; session?: SessionDiagnostics }> {
  let events: JsonObject[];
  try {
    const lines = (await readFile(join(directory, "events.jsonl"), "utf8")).split("\n").filter(line => line.trim());
    events = lines.map(line => JSON.parse(line) as JsonObject);
    if (!events.length || events.some(event => !isObject(event))) return { seconds: null };
  } catch { return { seconds: null }; }
  const starts = new Map<string, number>();
  const completions = new Map<string, number>();
  const trace: JsonObject[] = [];
  const completed = new Map<string, string>();
  let seconds = 0;
  let valid = true;
  for (const event of events) {
    if (event.type !== "tool_started" && event.type !== "tool_completed") continue;
    if (typeof event.tool_name !== "string") { valid = false; continue; }
    const name = event.tool_name;
    if (event.type === "tool_started") {
      starts.set(name, (starts.get(name) ?? 0) + 1);
      continue;
    }
    const id = event.tool_call_id;
    if (typeof id !== "string") { valid = false; continue; }
    const serialized = JSON.stringify(event);
    if (completed.has(id)) { if (completed.get(id) !== serialized) valid = false; continue; }
    completed.set(id, serialized);
    completions.set(name, (completions.get(name) ?? 0) + 1);
    const duration = event.duration_ms;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) { valid = false; continue; }
    if (name === "run_terminal_command") seconds += duration / 1000;
    const end = typeof event.ts === "string" ? Date.parse(event.ts) : NaN;
    trace.push({ type: "response_item", timestamp: Number.isFinite(end) ? new Date(end - duration).toISOString() : null,
      payload: { type: "function_call", call_id: id, name } });
    trace.push({ type: "response_item", timestamp: event.ts,
      payload: { type: "function_call_output", call_id: id } });
  }
  // Grok starts carry no call ID. Reconcile counts, but use completion durations
  // for spans rather than guessing start/completion pairing under concurrency.
  for (const name of new Set([...starts.keys(), ...completions.keys()])) {
    if (starts.get(name) !== completions.get(name)) valid = false;
  }
  const session = sessionDiagnostics(threadId, trace, join(directory, "events.jsonl"));
  session.tool_timing_complete &&= valid;
  return { seconds: valid ? seconds : null, session };
}

export async function meterGrokHome(grokHome: string, pricing: PricingSnapshot): Promise<MeteredRollouts> {
  const warnings = [...pricing.warnings];
  const usagePath = join(grokHome, "sessions");
  const sessions: SessionDiagnostics[] = [];
  let commandSeconds: number | null = 0;
  const agents: AgentUsage[] = [];
  const totals = emptyUsage();
  let estimatedTotal: number | null = 0;
  let complete = true;
  let observationsValid = true;
  let approximatePricing = false;
  let allSingleRequests = true;
  let found = false;
  const markIncomplete = (warning: string, invalidObservation = true): void => {
    warnings.push(warning);
    complete = false;
    estimatedTotal = null;
    if (invalidObservation) observationsValid = false;
  };
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name === "usage.json") {
        found = true;
        let parsed: unknown;
        try { parsed = JSON.parse(await readFile(path, "utf8")); }
        catch (error) {
          markIncomplete(`${path}: cannot parse Grok usage (${error instanceof Error ? error.message : String(error)})`);
          continue;
        }
        if (!isObject(parsed) || !isObject(parsed.session)) {
          markIncomplete(`${path}: Grok usage.json has no session totals`);
          continue;
        }
        const session = parsed.session;
        const threadId = typeof parsed.sessionId === "string" ? parsed.sessionId : directory;
        const timing = await grokTiming(directory, threadId);
        if (timing.session) sessions.push(timing.session);
        if (timing.seconds === null) {
          commandSeconds = null;
          warnings.push(`${path}: Grok command timing is unavailable or incomplete in events.jsonl`);
        } else if (commandSeconds !== null) commandSeconds += timing.seconds;
        const model = typeof session.primaryModelId === "string" && session.primaryModelId ? session.primaryModelId : "unknown";
        const fields = { input_tokens: session.inputTokens, cached_input_tokens: session.cachedReadTokens,
          cache_write_input_tokens: session.cacheCreationTokens, output_tokens: session.outputTokens,
          reasoning_output_tokens: session.reasoningTokens, total_tokens: session.totalTokens };
        // Validate shared scalar invariants without importing Codex's total-token equation.
        if (Object.values(fields).some(value => !validCounter(value))
          || Number(fields.cached_input_tokens) > Number(fields.input_tokens)
          || Number(fields.reasoning_output_tokens) > Number(fields.output_tokens)) {
          markIncomplete(`${path}: Grok usage totals are incomplete or invalid`);
          continue;
        }
        const usage = fields as Usage;
        const modelCalls = validCounter(session.modelCalls) ? session.modelCalls : null;
        if (modelCalls === null || modelCalls === 0 && USAGE_KEYS.some(key => usage[key] !== 0)) {
          markIncomplete(`${path}: Grok modelCalls is missing or inconsistent`);
        }
        allSingleRequests &&= modelCalls === 1;
        const emptyCosts: CostComponents = {
          uncached_input_usd: null, cached_input_usd: null, cache_write_input_usd: null, output_usd: null,
        };
        let costs = emptyCosts;
        let estimated: number | null = null;
        let method: AgentUsage["method"];
        const recordedTicks = typeof session.costUsdTicks === "number" && Number.isSafeInteger(session.costUsdTicks)
          && session.costUsdTicks >= 0 && session.costIsPartial !== true ? session.costUsdTicks : null;
        method = "grok_usage.session (list-price estimate)";
        const rates = ratesFor(pricing, model);
        if (!rates) {
          markIncomplete(`${path}: no API price for Grok model ${model}`, false);
        } else {
          // Session totals are not a single prompt. Without request usage, quote base rates
          // explicitly rather than activating a long-context tier on the cumulative total.
          const aggregate = modelCalls !== 1;
          if (aggregate && rates.overrides.length > 0) {
            approximatePricing = true;
            warnings.push(`${path}: Grok list-price estimate uses base rates; request-level long-context tiers cannot be reconstructed from session totals`);
          }
          costs = requestCost(usage, aggregate ? { ...rates, overrides: [] } : rates);
          estimated = totalCost(costs);
          if (estimated === null) markIncomplete(`${path}: required Grok API price component is missing`, false);
        }
        agents.push({
          model,
          thread_id: threadId,
          method,
          recorded_api_usd: recordedTicks === null ? null : recordedTicks / GROK_USD_TICKS_PER_DOLLAR,
          usage,
          estimated_api_usd: estimated,
          request_count: modelCalls,
          mean_input_tokens: modelCalls !== null && modelCalls > 0 ? usage.input_tokens / modelCalls : null,
          max_input_tokens: modelCalls === 1 ? usage.input_tokens : null,
          cost_components: costs,
        });
        addUsage(totals, usage);
        if (estimated === null) estimatedTotal = null;
        else if (estimatedTotal !== null) estimatedTotal += estimated;
      }
    }
  };
  try { await visit(usagePath); }
  catch (error) {
    markIncomplete(`cannot enumerate Grok usage: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!found) markIncomplete("no readable Grok usage.json found");
  return { measurement_schema: "codex-ab.usage.v2",
    observation_validity: !agents.length ? "unavailable" : observationsValid ? "valid" : "partial",
    request_coverage: !agents.length ? "unavailable" : observationsValid ? "unverified" : "partial",
    pricing_precision: estimatedTotal === null ? "unavailable" : approximatePricing ? "approximate" : allSingleRequests ? "per-request" : "aggregate-flat-rate",
    coverage_basis: "Grok session totals do not independently prove that all billable attempts were retained.",
    agents, sessions, totals: { ...totals, estimated_api_usd: estimatedTotal, command_seconds: found ? commandSeconds : null }, warnings: [...new Set(warnings)], complete };
}
