import { access, readdir, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";

export const CONFIG_PROFILE_SUFFIX = ".config.toml";
export const PROFILE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface CodexProfileSummary {
  id: string | null;
  providerId: string;
  baseUrl?: string;
  model?: string;
  reasoningEffort?: string;
  isDefault: boolean;
}

export interface ProfileEndpoint {
  host: string;
  port: number;
  protocol: "http:" | "https:";
  endpoint: string;
}

export function isValidProfileName(value: unknown): value is string {
  return typeof value === "string" && PROFILE_NAME_PATTERN.test(value);
}

interface ParsedConfigMeta {
  providerId: string;
  baseUrl?: string;
  model?: string;
  reasoningEffort?: string;
}

function parseConfigMeta(text: string): ParsedConfigMeta {
  const raw = Bun.TOML.parse(text) as Record<string, unknown>;
  const providerId = typeof raw.model_provider === "string" && raw.model_provider.trim()
    ? raw.model_provider.trim()
    : "openai";
  const providers = raw.model_providers && typeof raw.model_providers === "object" && !Array.isArray(raw.model_providers)
    ? raw.model_providers as Record<string, unknown>
    : undefined;
  const provider = providers?.[providerId];
  const baseUrl = provider && typeof provider === "object" && !Array.isArray(provider)
    && typeof (provider as Record<string, unknown>).base_url === "string"
    && ((provider as Record<string, unknown>).base_url as string).trim()
    ? ((provider as Record<string, unknown>).base_url as string).trim()
    : undefined;
  const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  const reasoningEffort = typeof raw.model_reasoning_effort === "string" && raw.model_reasoning_effort.trim()
    ? raw.model_reasoning_effort.trim()
    : undefined;
  return { providerId, baseUrl, model, reasoningEffort };
}

/**
 * List available Codex/Mekugi profiles from a CODEX_HOME directory, mirroring
 * Mekugi's app-server `profile/list`. Never returns secrets or raw TOML.
 */
export async function listCodexProfiles(codexHome: string): Promise<CodexProfileSummary[]> {
  let baseMeta: ParsedConfigMeta = { providerId: "openai" };
  try {
    baseMeta = parseConfigMeta(await readFile(join(codexHome, "config.toml"), "utf8"));
  } catch {
    // Missing or unreadable base config defaults to native OpenAI.
  }

  const items: CodexProfileSummary[] = [];
  let entries: string[];
  try {
    entries = await readdir(codexHome);
  } catch {
    entries = [];
  }

  for (const name of entries) {
    if (!name.endsWith(CONFIG_PROFILE_SUFFIX)) continue;
    const stem = name.slice(0, -CONFIG_PROFILE_SUFFIX.length);
    if (!isValidProfileName(stem)) continue;
    try {
      const text = await readFile(join(codexHome, name), "utf8");
      const meta = parseConfigMeta(text);
      items.push({
        id: stem,
        providerId: meta.providerId,
        ...(meta.baseUrl ? { baseUrl: meta.baseUrl } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
        isDefault: false,
      });
    } catch {
      // Skip invalid or unreadable profile files without exposing private TOML values.
    }
  }

  items.sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
  const matching = items.filter(item => item.providerId === baseMeta.providerId);
  const preferred = matching.find(item => item.id === baseMeta.providerId) ?? matching[0];
  if (preferred) {
    preferred.isDefault = true;
  } else {
    items.unshift({
      id: null,
      providerId: baseMeta.providerId,
      ...(baseMeta.baseUrl ? { baseUrl: baseMeta.baseUrl } : {}),
      ...(baseMeta.model ? { model: baseMeta.model } : {}),
      ...(baseMeta.reasoningEffort ? { reasoningEffort: baseMeta.reasoningEffort } : {}),
      isDefault: true,
    });
  }

  return items;
}

export async function resolveCodexProfile(codexHome: string, profile: string): Promise<{
  path: string;
  summary: CodexProfileSummary;
}> {
  if (!isValidProfileName(profile)) {
    throw new Error(`Invalid profile name: ${profile}`);
  }
  const path = join(codexHome, `${profile}${CONFIG_PROFILE_SUFFIX}`);
  let info;
  try {
    info = await stat(path);
    if (!info.isFile()) throw new Error("not a file");
    await access(path, constants.R_OK);
  } catch {
    throw new Error(`Profile configuration is unavailable: ${path}`);
  }
  let meta: ParsedConfigMeta;
  try {
    meta = parseConfigMeta(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Profile configuration is invalid TOML: ${profile}`);
  }
  return {
    path,
    summary: {
      id: profile,
      providerId: meta.providerId,
      ...(meta.baseUrl ? { baseUrl: meta.baseUrl } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
      isDefault: false,
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeTomlTables(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key];
    merged[key] = isPlainObject(existing) && isPlainObject(value)
      ? mergeTomlTables(existing, value)
      : value;
  }
  return merged;
}

/**
 * Materialize a Mekugi-style `<name>.config.toml` profile onto a base Codex
 * `config.toml` so stock Codex can use the profile's provider and settings
 * without requiring a `[profiles.<name>]` section.
 */
export function materializeProfileConfig(
  baseToml: string | undefined,
  profileToml: string,
  extra?: Record<string, unknown>,
): string {
  const base = baseToml?.trim() ? Bun.TOML.parse(baseToml) as Record<string, unknown> : {};
  const profile = Bun.TOML.parse(profileToml) as Record<string, unknown>;
  let merged = mergeTomlTables(base, profile);
  if (extra) merged = mergeTomlTables(merged, extra);
  const rendered = Bun.TOML.stringify(merged);
  if (rendered === undefined) throw new Error("cannot serialize materialized profile configuration");
  return rendered;
}

export function profileEndpointInfo(baseUrl: string | undefined): ProfileEndpoint | undefined {
  if (!baseUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname;
  if (!host) return undefined;
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  return {
    host,
    port,
    protocol: parsed.protocol,
    endpoint: `${parsed.protocol}//${parsed.host}/`,
  };
}
