// Provider-only sidecar. No task filesystem, Docker socket or retained logs.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";

const [provider, runtime, model] = process.argv.slice(2);
const link = "/run/link";
const send = (stream, value) => stream.write(JSON.stringify(value) + "\n");

// One fresh native Gemini turn owns one catalog lookup followed by one
// long-lived stream. Devbox calls resume that stream, not new model requests.
let catalogStarted = false;
let accountId;
let streamStarted = false;
function gemini(socket) {
  const lines = createInterface({ input: socket });
  let child;
  socket.on("close", () => child?.kill());
  lines.on("line", line => {
    if (!child) {
      const request = JSON.parse(line);
      if (!catalogStarted && request.op === "catalog") {
        catalogStarted = true;
      } else if (request.op === "stream" && !streamStarted && accountId && request.accountId === accountId &&
          request.model === model && request.cursor === null) {
        streamStarted = true;
        server.close();
      } else {
        socket.end();
        lines.close();
        return;
      }
      child = spawn("bun", [runtime + "/gemini-web.ts"], { stdio: ["pipe", "pipe", "ignore"] });
      child.stdin.on("error", () => socket.end());
      createInterface({ input: child.stdout }).on("line", response => {
        // A malformed cookie store can cause the adapter to quote private input.
        const message = JSON.parse(response);
        if (request.op === "catalog") accountId = message.result?.gemini?.selectedId;
        if (!message.error) return send(socket, message);
        // Classify locally. Never relay the model label or provider error text.
        if (typeof message.error === "string" && message.error.startsWith("Gemini Web processSession stalled for ")) {
          return send(socket, { error: message.error.endsWith(" Reply history unavailable.")
            ? "Gemini Web stalled. Reply history unavailable."
            : "Gemini Web stalled without a verified completed reply." });
        }
        send(socket, { error: "Gemini Web adapter failed. Check account sync and Devbox connectivity." });
      });
      child.on("close", () => socket.end());
    }
    child.stdin.write(line + "\n");
  });
}

async function agy(socket) {
  const [line] = await once(createInterface({ input: socket }), "line");
  const { task } = JSON.parse(line);
  const ws = new WebSocket("ws://127.0.0.1:7778/api/acp", "mekugi.acp.v1");
  let stage = "connector startup";
  try {
    await once(ws, "open");
    let pending;
    let id = 0;
    function request(method, params) {
      stage = method;
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }));
      });
    }
    ws.onclose = () => pending?.reject();
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === "bridge/permission/request") pending?.reject();
      if (msg.method === "session/update") {
        const update = msg.params.update;
        // Never retain connector internals, auth handshakes or raw tool payloads.
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          send(socket, { method: msg.method, params: { sessionId: msg.params.sessionId,
            update: { sessionUpdate: update.sessionUpdate, content: { type: "text", text: update.content.text } } } });
        } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
          const { sessionUpdate, toolCallId, kind, status } = update;
          send(socket, { method: msg.method, params: { sessionId: msg.params.sessionId,
            update: { sessionUpdate, toolCallId, kind, status } } });
        }
      }
      if (msg.id === id) {
        if (msg.error) pending.reject();
        else pending.resolve(msg.result);
      }
    };
    await request("initialize", { token: readFileSync("/tmp/connector/token", "utf8").trim(),
      clientInfo: { name: "evaluation", version: "1" } });
    const agentId = "agy";
    const created = await request("session/new", { agentId, cwd: "/workspace", mcpServers: [] });
    const sessionId = created.sessionId;
    const option = created.configOptions?.find(o => o.category === "model" || o.id === "model");
    if (option?.currentValue !== model && created.models?.currentModelId !== model) {
      const selected = await request("session/set_config_option", { agentId, sessionId, configId: option?.id ?? "model", value: model });
      if (selected.configOptions?.find(o => o.id === (option?.id ?? "model"))?.currentValue !== model) throw Error();
    }
    const result = await request("session/prompt", { agentId, sessionId, prompt: [{ type: "text", text: task }] });
    if (result.stopReason !== "end_turn") throw Error();
    const usage = result._meta?.antigravity?.turnUsage ?? {};
    const observed = Object.fromEntries(["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "totalTokens", "costUsd"]
      .filter(key => Number.isFinite(usage[key]) && usage[key] >= 0).map(key => [key, usage[key]]));
    send(socket, { sessionId, model, stopReason: result.stopReason, turnUsage: observed });
  } catch {
    send(socket, { error: "AGY failed during " + stage + ". Check login, model ID and connectivity." });
  } finally {
    ws.close();
    socket.end();
  }
}

if (provider === "agy") {
  const home = process.env.HOME;
  const state = home + "/.gemini/antigravity-cli";
  mkdirSync(state, { recursive: true, mode: 0o700 });
  copyFileSync("/run/credential", state + "/antigravity-oauth-token-unified");
  // Without this empty marker AGY looks for its legacy credential instead.
  writeFileSync(state + "/antigravity-oauth-token-unified-session", "", { mode: 0o600 });
  writeFileSync(link + "/mcp", randomBytes(32).toString("hex"), { mode: 0o600 });
  const app = spawn(runtime + "/mekugi", ["connector", "--acp-agy", "--token-file", "/tmp/connector/token",
    "--acp-mcp-url", "http://executor:8766/mcp", "--acp-mcp-token-file", link + "/mcp"],
    { stdio: ["ignore", "ignore", "pipe"] });
  app.on("exit", () => process.exit(1));
  for await (const line of createInterface({ input: app.stderr })) {
    if (line.includes("Connector listening on")) break;
  }
}
const server = createServer(socket => {
  socket.on("error", () => socket.destroy());
  if (provider === "agy") {
    server.close();
    agy(socket).catch(() => socket.end());
  } else gemini(socket);
});
server.listen(link + "/worker", () => writeFileSync(link + "/ready", ""));
