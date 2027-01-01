import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runOwnedContainer, withOwnedNetwork } from "./container";
import { agyBinary, startGoogleProvider } from "./google-provider";
import { MEKUGI_RUNTIME_DIRECTORY, MEKUGI_RUNTIME_FILES } from "./mekugi-runtime";
import type { RunState } from "./types";

const image = process.env.CODEX_AB_LIVE_IMAGE;
const runtime = process.env.CODEX_AB_LIVE_MEKUGI_RUNTIME;
const docker = process.env.CODEX_AB_DOCKER_BIN ?? "docker";
const live = process.env.CODEX_AB_LIVE_DOCKER === "1" && image && runtime ? test : test.skip;

// Replace only the two transports. Real Mekugi owns ACP initialization,
// Code Mode, thread configuration, completion and rollout persistence.
const agy = `#!/usr/local/bin/node
const fs = require("node:fs");
const dir = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const config = JSON.parse(fs.readFileSync(dir + "/config/mcp_config.json"));
const mcp = config.mcpServers["mekugi-code-mode"];
const auth = dir + "/antigravity-cli/antigravity-oauth-token-unified";
if (!fs.existsSync(auth + "-session") || fs.readFileSync(auth, "utf8") !== "private-fixture") process.exit(1);
fs.writeFileSync(auth, "updated");
const options = value => [{ id: "model", category: "model", currentValue: value }];
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  switch (method) {
    case "initialize": result = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } },
      authMethods: [{ id: "oauth-personal", name: "OAuth" }] }; break;
    case "session/new": result = { sessionId: "fixture", configOptions: options("other") }; break;
    case "session/set_config_option": result = { configOptions: options(params.value) }; break;
    case "session/prompt": {
      if (params.prompt.some(block => block.text?.includes("adapter-failure"))) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "private-fixture" } }));
        break;
      }
      const response = await fetch(mcp.url, { method: "POST", headers: { ...mcp.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
      if (!response.ok || !(await response.text()).includes("exec")) process.exit(2);
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fixture",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP answered" } } } }));
      result = { stopReason: "end_turn", _meta: { antigravity: { turnUsage: { inputTokens: 7 } } } };
      break;
    }
  }
  console.log(JSON.stringify({ id, jsonrpc: "2.0", result }));
});`;

const gemini = `
import { once } from "node:events";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
const [line] = await once(createInterface({ input: process.stdin }), "line");
const request = JSON.parse(line);
const send = result => console.log(JSON.stringify({ result }));
if (readFileSync(process.env.GEMINI_COOKIE_FILE, "utf8") !== "private-fixture") process.exit(1);
if (request.op === "catalog") {
  send({ gemini: { selectedId: "test", accounts: [{ id: "test", email: "fixture@example.invalid" }] },
    models: [{ displayName: "Fixture", description: "fixture", mode: 72, isDefault: true }] });
} else if (request.op === "stream") {
  if (JSON.stringify(request.input).includes("adapter-stall")) {
    console.log(JSON.stringify({ error: "Gemini Web processSession stalled for private-fixture (no response after 240s). Reply history unavailable." }));
    process.exit(0);
  }
  if (JSON.stringify(request.input).includes("adapter-failure")) {
    console.log(JSON.stringify({ error: "private-fixture" }));
    process.exit(0);
  }
  send({ type: "ready" });
  send({ type: "cursor", cursor: '{"cid":"fixture"}' });
  send({ type: "text", text: "Gemini answered" });
  send({ type: "done" });
}
process.exit(0);`;

for (const provider of ["agy", "gemini-web"] as const) for (const failure of ["", "adapter-failure", ...(provider === "gemini-web" ? ["adapter-stall"] : [])]) {
  live(provider + " isolated offline native " + (failure || "integration"), async () => {
    const root = await mkdtemp("/var/tmp/provider-test-");
    const auth = join(root, "fixture");
    const env = { PATH: process.env.PATH, CODEX_AB_AGY_AUTH_FILE: process.env.CODEX_AB_AGY_AUTH_FILE, GEMINI_COOKIE_FILE: process.env.GEMINI_COOKIE_FILE };
    try {
      await writeFile(auth, "private-fixture", { mode: 0o600 });
      await writeFile(join(root, "agy"), agy, { mode: 0o700 });
      await writeFile(join(root, "gemini-web.ts"), gemini);
      Object.assign(process.env, { PATH: root + ":" + env.PATH, CODEX_AB_AGY_AUTH_FILE: auth, GEMINI_COOKIE_FILE: auth });
      const name = "eval-" + crypto.randomUUID();
      const uid = process.getuid!(), gid = process.getgid!();
      const binary = await agyBinary();
      expect(binary.binary).toBe(join(root, "agy"));
      const state = { operator: { uid, gid }, runtime_tools: { agy_sha256: binary.hash },
        execution: { model: provider === "agy" ? "fixture" : "72" } } as RunState;
      await withOwnedNetwork(docker, name, undefined, async network => {
        const limits = ["--pids-limit", "256", ...MEKUGI_RUNTIME_FILES.flatMap(name => ["-v", join(runtime!, name) + ":" + MEKUGI_RUNTIME_DIRECTORY + "/" + name + ":ro"])];
        const google = await startGoogleProvider({ state, provider, network, name, docker, image: image!,
          limits: [...limits, "-v", join(root, "gemini-web.ts") + ":" + MEKUGI_RUNTIME_DIRECTORY + "/gemini-web.ts:ro"],
          controller: new AbortController(), proxy: [] });
        try {
          const worker = join(google.mounts[1]!.split(":")[0]!, "worker");
          if (provider === "gemini-web") {
            const unauthorized = createConnection(worker);
            unauthorized.write(JSON.stringify({ op: "sync", params: { clear: true } }) + "\n");
            unauthorized.resume();
            await once(unauthorized, "end");
            expect(unauthorized.bytesRead).toBe(0);
          }
          const result = await runOwnedContainer({ docker, name, stdin: failure || "Offline integration fixture", timeoutMs: 10_000,
            createArgs: ["-i", "--network", network, ...limits, ...google.mounts, "--workdir", "/workspace",
              "--tmpfs", `/home/ubuntu:mode=0700,uid=${uid},gid=${gid}`, "--tmpfs", "/runtime-state:mode=1777",
              image!, "sh", "-ec", 'test ! -e /run/credential; mkdir -p "$CODEX_HOME"; exec "$@"', "candidate", ...google.command] });
          expect(result.stderr + result.stdout).not.toContain("private-fixture");
          expect(result.timedOut).toBe(false);
          expect(result.exitCode, result.stderr + result.stdout.slice(-400)).toBe(failure ? 1 : 0);
          if (failure === "adapter-stall") {
            expect(result.stdout).toContain("Gemini Web stalled. Reply history unavailable.");
          }
          if (!failure) {
            expect(result.stdout).toContain(provider === "agy" ? "ACP answered" : "Gemini answered");
            expect(result.stdout).toContain(provider === "agy" ? '"inputTokens":7' : '"turn/completed"');
          }
          const replay = createConnection(worker);
          const [error] = await once(replay, "error");
          expect(["ENOENT", "ECONNREFUSED"]).toContain(error.code);
        } finally { await google.stop(); }
      }, { internal: true });
      expect(await readFile(auth, "utf8")).toBe("private-fixture");
    } finally {
      for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await rm(root, { recursive: true, force: true });
    }
  }, 25_000);
}
