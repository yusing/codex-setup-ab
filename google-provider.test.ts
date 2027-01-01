import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { launchConfiguration } from "./launch";
import { runPair } from "./runner";
import { readState } from "./state";
import { buildReport } from "./report";
import { runnerFixture } from "./test-support/runner-fixture";
import { agyBinary, providerMounts, relayGeminiTurns } from "./google-provider";
import { SetupOutput } from "./web-output";

const { root, home, file, prepare, mekugiComparisonOptions, fakeOwnedDocker, brewPrefix } = await runnerFixture();

test("providers need explicit Mekugi model IDs and do not accept conflicting controls", () => {
  const launch = (settings: unknown) => launchConfiguration({ preset: "stock-mekugi", "arm-settings": JSON.stringify(settings) });
  const google = { provider: "gemini-web", model: "72" };
  expect(launch({ current: google }).prepare.armSettings?.current).toEqual(google);
  expect(() => launchConfiguration({ preset: "stock-mekugi", "max-total-tokens": "1000",
    "arm-settings": JSON.stringify({ current: google }) })).toThrow("max-total-tokens");
  expect(() => launchConfiguration({ preset: "stock-mekugi", "stuck-loop-limit": "3",
    "arm-settings": JSON.stringify({ current: { provider: "agy", model: "example-id" } }) })).toThrow("stuck-loop-limit");
  for (const input of [{ stock: google }, { current: { provider: "agy" } }, { current: { ...google, model: "arbitrary" } },
    { current: { ...google, profile: "work" } }, { current: { ...google, provider: "unknown" } },
    { current: { ...google, reasoning_effort: "high" } }, { current: { ...google, mekugi_flags: ["--debug"] } }]) {
    expect(() => launch(input)).toThrow();
  }
});

for (const provider of ["agy", "gemini-web"] as const) test(provider + " private mounts and per-arm provider lifecycle", async () => {
  const key = provider === "agy" ? "CODEX_AB_AGY_AUTH_FILE" : "GEMINI_COOKIE_FILE";
  const saved = process.env[key];
  const credential = join(root, provider + "-input");
  const cli = join(brewPrefix, "bin/agy");
  const model = provider === "agy" ? "example-id" : "72";
  try {
    process.env[key] = credential;
    await file(cli, "#!/bin/sh\nexit 1\n", 0o755);
    await file(join(home, "go/bin/gemini-web.ts"), "throw Error();");
    const runDir = await prepare({ ...mekugiComparisonOptions(), armSettings: { current: { provider, model } } });
    const state = await readState(runDir);
    expect(state.network_policy.closed_book).toBe(true);
    expect(state.network_policy.provider_hosts[provider]).toContain(provider === "agy" ? "cloudcode-pa.googleapis.com" : "gemini.google.com");
    expect(state.network_policy.allowed_hosts).not.toContain("gemini.google.com");
    await expect(providerMounts(provider, state)).rejects.toThrow("private");
    await file(credential, "private-fixture", 0o644);
    await chmod(credential, 0o644);
    await expect(providerMounts(provider, state)).rejects.toThrow("private");
    await chmod(credential, 0o600);
    const fake = await fakeOwnedDocker(0);
    const result = await runPair({ runDir, arm: "current", authFile: join(root, "unused"), dockerBin: fake.path });
    expect(result.status).toBe("complete");
    const log = await readFile(fake.log, "utf8");
    expect(log).toContain("source=" + credential + ",target=/run/credential,readonly");
    expect(log).toContain("client.mjs " + provider + " " + model);
    expect(log).toContain("-current-provider");
    expect(log).not.toContain("private-fixture");
    expect(log).not.toContain("/home/ubuntu/.codex/auth.json");
    expect(log).not.toContain("headless --yolo");
    expect(await Bun.file(join(runDir, result.arm_attempts!.current.codex_home, "auth.json")).exists()).toBe(false);
    await buildReport(runDir);
    const report = await Bun.file(join(runDir, "reports/report.json")).json();
    expect(report.arms.current.usage).toMatchObject({ complete: false, observation_validity: "unavailable", totals: { estimated_api_usd: null } });
    expect(report.arm_labels.current).toContain(provider === "agy" ? "AGY" : "Gemini Web");
    if (provider === "agy") {
      expect(state.runtime_tools.agy_sha256).toBe((await agyBinary()).hash);
      await file(cli, "#!/bin/sh\nexit 2\n", 0o755);
      await expect(providerMounts(provider, state)).rejects.toThrow("changed");
    }
  } finally { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; }
}, 15_000);

test("custom AGY versus Gemini Web runs both candidates without Codex auth", async () => {
  const saved = { CODEX_AB_AGY_AUTH_FILE: process.env.CODEX_AB_AGY_AUTH_FILE, GEMINI_COOKIE_FILE: process.env.GEMINI_COOKIE_FILE };
  try {
    await file(join(brewPrefix, "bin/agy"), "#!/bin/sh\nexit 1\n", 0o755);
    await file(join(home, "go/bin/gemini-web.ts"), "throw Error();");
    for (const key of Object.keys(saved)) {
      process.env[key] = join(root, key);
      await file(join(root, key), "private-fixture", 0o600);
    }
    const runDir = await prepare({ ...mekugiComparisonOptions(), comparison: "custom", autoCompactLimit: undefined,
      arms: [{ launcher: "mekugi", setup_commit: "stock" }, { launcher: "mekugi", setup_commit: "stock" }],
      armSettings: { stock: { provider: "agy", model: "example-id" }, current: { provider: "gemini-web", model: "72" } } });
    const fake = await fakeOwnedDocker(0);
    const result = await runPair({ runDir, authFile: join(root, "absent"), dockerBin: fake.path });
    expect(result.status).toBe("complete");
    const log = await readFile(fake.log, "utf8");
    expect(log).toContain("client.mjs agy example-id");
    expect(log).toContain("client.mjs gemini-web 72");
    expect(log).not.toContain("/home/ubuntu/.codex/auth.json");
    await buildReport(runDir);
    const report = await Bun.file(join(runDir, "reports/report.json")).json();
    expect(report.arm_labels.stock).toContain("AGY");
    expect(report.arm_labels.current).toContain("Gemini Web");
    for (const arm of ["stock", "current"]) expect(report.evidence_dimensions[arm].cost_ranking_eligible).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}, 15_000);

test("ACP message chunks stream safely in the workbench", () => {
  const output = new SetupOutput();
  const chunk = (text: string) => JSON.stringify({ method: "session/update",
    params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  output.append(chunk("**Inspecting "));
  expect(output.preview(chunk("tests** <script>"))).toContain("<strong>Inspecting tests</strong> &lt;script&gt;");
  output.append(chunk("code**"));
  expect(output.html()).toContain("<strong>Inspecting code</strong>");
});

test("Devbox turn relay connects only native sockets and removes links on teardown", async () => {
  const uid = process.getuid!();
  const root = await mkdtemp("/tmp/relay-test-");
  const ticket = () => crypto.randomUUID().replaceAll("-", "");
  const id = ticket(), alias = ticket(), host = `/tmp/mekugi-turn-${uid}`;
  const local = join(root, "turns");
  const socket = createServer(connection => connection.end("fixture"));
  let failed = false;
  const relay = await relayGeminiTurns(root, uid, () => { failed = true; });
  try {
    await symlink("not-a-socket", join(local, alias));
    socket.listen(join(local, id));
    await once(socket, "listening");
    for (let n = 0; n < 100 && !await lstat(join(host, id)).catch(() => false); n++) await Bun.sleep(5);
    expect(await lstat(join(host, alias)).catch(() => null)).toBeNull();
    const [data] = await once(createConnection(join(host, id)), "data");
    expect(String(data)).toBe("fixture");
    expect(failed).toBe(false);
  } finally {
    relay.stop();
    socket.close();
    await rm(root, { recursive: true, force: true });
  }
  expect(await lstat(join(host, id)).catch(() => null)).toBeNull();
});
