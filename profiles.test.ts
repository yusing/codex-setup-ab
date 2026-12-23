import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { armRuntime } from "./arm-settings";
import { buildNetworkPolicy } from "./egress-proxy";
import { launchConfiguration } from "./launch";
import { listCodexProfiles, materializeProfileConfig, profileEndpointInfo, resolveCodexProfile } from "./profiles";
import { runtimeHomeMounts } from "./runtime-home";
import { serveWorkbench } from "./web-server";
import type { RunState } from "./types";

test("listCodexProfiles mirrors Mekugi profile/list sorting, defaults, and metadata without leaking secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-ab-profiles-"));
  try {
    await writeFile(join(dir, "config.toml"), 'model = "gpt-6.3-astra"\n');
    await writeFile(join(dir, "kiro.config.toml"), [
      'model_provider = "kiro"',
      'model = "claude-opus-5-5"',
      'model_reasoning_effort = "high"',
      "[model_providers.kiro]",
      'name = "kiro"',
      'base_url = "https://aiclient2api.example/v1"',
      'experimental_bearer_token = "super-secret-token"',
    ].join("\n"));
    await writeFile(join(dir, "rightcode.config.toml"), [
      'model_provider = "rightcode"',
      'model = "gpt-6.2-astra"',
      "[model_providers.rightcode]",
      'base_url = "https://api.rightcode.example/v1"',
    ].join("\n"));
    await writeFile(join(dir, "rightcode-ds.config.toml"), [
      'model_provider = "rightcode"',
      'model = "deepseek-v4.1-flash"',
      "[model_providers.rightcode]",
      'base_url = "http://100.65.62.74:8007/v1"',
    ].join("\n"));
    await writeFile(join(dir, "broken.config.toml"), "model_provider = [invalid");
    await writeFile(join(dir, "bad name.config.toml"), 'model_provider = "ignored"\n');

    const profiles = await listCodexProfiles(dir);
    expect(profiles).toEqual([
      { id: null, providerId: "openai", model: "gpt-6.3-astra", isDefault: true },
      { id: "kiro", providerId: "kiro", baseUrl: "https://aiclient2api.example/v1", model: "claude-opus-5-5", reasoningEffort: "high", isDefault: false },
      { id: "rightcode", providerId: "rightcode", baseUrl: "https://api.rightcode.example/v1", model: "gpt-6.2-astra", isDefault: false },
      { id: "rightcode-ds", providerId: "rightcode", baseUrl: "http://100.65.62.74:8007/v1", model: "deepseek-v4.1-flash", isDefault: false },
    ]);
    expect(JSON.stringify(profiles)).not.toContain("super-secret-token");

    const resolved = await resolveCodexProfile(dir, "rightcode-ds");
    expect(resolved.path).toBe(join(dir, "rightcode-ds.config.toml"));
    expect(profileEndpointInfo(resolved.summary.baseUrl)).toEqual({
      host: "100.65.62.74",
      port: 8007,
      protocol: "http:",
      endpoint: "http://100.65.62.74:8007/",
    });

    await expect(resolveCodexProfile(dir, "../escape")).rejects.toThrow("Invalid profile name");
    await expect(resolveCodexProfile(dir, "missing")).rejects.toThrow("unavailable");
    await expect(resolveCodexProfile(dir, "broken")).rejects.toThrow("invalid TOML");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile settings allow custom profile models while preserving strict validation without a profile", async () => {
  const topLevel = launchConfiguration({ "codex-profile": "kiro", model: "claude-opus-5-5" });
  expect(topLevel.prepare.codexProfile).toBe("kiro");
  expect(topLevel.prepare.model).toBe("claude-opus-5-5");

  const perArm = launchConfiguration({
    preset: "same-setup",
    "arm-settings": JSON.stringify({
      stock: { profile: "kiro", model: "claude-opus-5-5" },
      current: { profile: "rightcode-ds", model: "deepseek-v4.1-flash" },
    }),
  });
  const state = {
    execution: { model: perArm.prepare.model, reasoning_effort: perArm.prepare.reasoningEffort, service_tier: "default" },
    resource_limits: { cpus: "2", memory: "4g" },
    timeout_seconds: 1800,
    arm_settings: perArm.prepare.armSettings,
  } as RunState;
  expect(armRuntime(state, "stock").execution.profile).toBe("kiro");
  expect(armRuntime(state, "stock").execution.model).toBe("claude-opus-5-5");
  expect(armRuntime(state, "current").execution.profile).toBe("rightcode-ds");

  expect(() => launchConfiguration({ model: "claude-opus-5-5" })).toThrow("Model must be");
  expect(() => launchConfiguration({ "codex-profile": "../bad" })).toThrow("Codex profile name");
  expect(() => launchConfiguration({
    preset: "same-setup",
    "arm-settings": JSON.stringify({ stock: { model: "claude-opus-5-5" } }),
  })).toThrow("Unsupported model");
});

test("buildNetworkPolicy and runtimeHomeMounts wire custom profile ports and read-only profile mounts", async () => {
  const policy = buildNetworkPolicy({
    extraAllowedHosts: ["100.65.62.74"],
    extraHttpPorts: [8007],
  });
  expect(policy.closed_book).toBe(true);
  if (policy.closed_book) {
    expect(policy.allowed_hosts).toContain("100.65.62.74");
    expect(policy.allowed_http_ports).toEqual([80, 443, 8007]);
    expect(policy.allowed_connect_ports).toBeUndefined();
  }

  const home = await mkdtemp(join(tmpdir(), "codex-ab-mounts-"));
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    const mounts = await runtimeHomeMounts(home, "kiro");
    expect(mounts).toContain(`${join(home, ".codex/kiro.config.toml")}:/home/ubuntu/.codex/kiro.config.toml:ro`);
    const stockMounts = await runtimeHomeMounts(home, "kiro", { mountConfig: true });
    expect(stockMounts).toContain(`${join(home, ".codex/config.toml")}:/home/ubuntu/.codex/config.toml:ro`);
    expect(stockMounts.some(item => item.includes("kiro.config.toml"))).toBe(false);
    const plainMounts = await runtimeHomeMounts(home);
    expect(plainMounts.some(item => item.includes(".config.toml"))).toBe(false);

    const materialized = materializeProfileConfig(
      'model = "gpt-6-astra"\nfeatures.plugins = false\n\n[projects."/workspace"]\ntrust_level = "trusted"\n',
      'model_provider = "gemini-web"\nmodel = "gemini-4-neon-task"\n\n[model_providers.gemini-web]\nbase_url = "http://100.65.62.74:8007/v1"\n',
      { sqlite_home: "/runtime-state/codex", log_dir: "/runtime-state/codex/log" },
    );
    const parsed = Bun.TOML.parse(materialized) as Record<string, any>;
    expect(parsed.model_provider).toBe("gemini-web");
    expect(parsed.features.plugins).toBe(false);
    expect(parsed.projects["/workspace"].trust_level).toBe("trusted");
    expect(parsed.model_providers["gemini-web"].base_url).toBe("http://100.65.62.74:8007/v1");
    expect(parsed.sqlite_home).toBe("/runtime-state/codex");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("workbench exposes profiles API and formats duplicate provider labels like Mekugi WebUI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-ab-web-profiles-"));
  const workbench = serveWorkbench(0);
  try {
    const origin = workbench.server.url.origin;
    const configResponse = await fetch(origin + "/api/config");
    expect(configResponse.status).toBe(200);
    const config = await configResponse.json() as { token: string; profiles: unknown[] };
    expect(Array.isArray(config.profiles)).toBe(true);
    expect(config.profiles.length).toBeGreaterThan(0);

    await writeFile(join(dir, "auth.json"), "{}");
    await writeFile(join(dir, "rightcode.config.toml"), 'model_provider = "rightcode"\nmodel = "gpt-6.2-astra"\n');
    await writeFile(join(dir, "rightcode-ds.config.toml"), 'model_provider = "rightcode"\nmodel = "deepseek-v4.1-flash"\n');
    await writeFile(join(dir, "kiro.config.toml"), 'model_provider = "kiro"\nmodel = "claude-opus-5-5"\n');

    const profilesResponse = await fetch(origin + "/api/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-codex-ab-token": config.token },
      body: JSON.stringify({ authFile: join(dir, "auth.json") }),
    });
    expect(profilesResponse.status).toBe(200);
    const { profiles } = await profilesResponse.json() as { profiles: Array<{ id: string | null; providerId: string }> };

    const source = (await (await fetch(origin + "/app.js")).text()).replace(/\ninit\(\);\s*$/, "");
    const choices = runInNewContext(source + "\nprofileChoices(profiles)", { profiles });
    expect(choices).toEqual([
      ["", "openai"],
      ["kiro", "kiro"],
      ["rightcode", "rightcode (rightcode)"],
      ["rightcode-ds", "rightcode (rightcode-ds)"],
    ]);
  } finally {
    await workbench.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
