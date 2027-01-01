#!/usr/local/bin/node
// No credentials in this container. Native Gemini invokes this file again as
// its duplex stdio adapter. AGY uses the same socket for a single ACP turn.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const [provider, model, limit] = process.argv.slice(2);
const socketPath = "/run/link/worker";
const server = "/usr/local/libexec/mekugi/mekugi-app-server";
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");

async function gemini(task) {
  const app = spawn(server, ["--listen=stdio://"], {
    env: { ...process.env, MEKUGI_GEMINI_WEB_RUNNER: process.argv[1] },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  const send = message => app.stdin.write(JSON.stringify(message) + "\n");
  let threadId;
  let turnId;
  let completed;
  async function read() {
    const line = await lines.next();
    if (line.done) throw Error("Gemini Web: native app-server exited before completion");
    const msg = JSON.parse(line.value);
    if (msg.method && msg.id !== undefined) {
      // A non-interactive evaluation cannot answer questions or grant access.
      throw Error("Gemini Web: interactive server request: " + msg.method);
    }
    if (msg.method && msg.params?.threadId === threadId && threadId) {
      emit(msg);
      if (msg.method === "turn/completed") completed = msg.params.turn;
    }
    return msg;
  }
  async function request(id, method, params) {
    send({ id, method, params });
    for (;;) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw Error("Gemini Web " + method + ": " + msg.error.message);
      return msg.result;
    }
  }
  try {
    await request(1, "initialize", { clientInfo: { name: "evaluation", version: "1" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    const started = await request(2, "thread/start", {
      cwd: process.cwd(), modelProvider: "gemini-web", model,
      approvalPolicy: "never", sandbox: "danger-full-access",
      config: { bypass_hook_trust: true, gemini_web: { workspace_context: true },
        ...(limit ? { model_auto_compact_token_limit: Number(limit) } : {}) },
    });
    if (started.modelProvider !== provider || started.model !== model || !started.thread?.id) {
      throw Error("Gemini Web: unexpected thread identity");
    }
    threadId = started.thread.id;
    const result = await request(3, "turn/start", {
      threadId, input: [{ type: "text", text: task, text_elements: [] }],
    });
    turnId = result.turn.id;
    while (!completed) await read();
    if (completed.id !== turnId || completed.status !== "completed") throw Error("Gemini Web turn failed");
  } finally {
    app.stdin.end();
  }
}

async function agy(task) {
  const mcp = spawn(server, ["--code-mode-mcp", "--code-mode-mcp-listen", "0.0.0.0:8766",
    "--code-mode-mcp-workdir", process.cwd(), "--code-mode-mcp-max-yield-ms", "300000"], {
    env: { ...process.env, MEKUGI_CODE_MODE_MCP_TOKEN: readFileSync("/run/link/mcp", "utf8") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const ready = await createInterface({ input: mcp.stdout })[Symbol.asyncIterator]().next();
    if (!ready.value || !JSON.parse(ready.value).url) throw Error("AGY Code Mode MCP failed to start");
    const socket = connect(socketPath);
    socket.write(JSON.stringify({ task }) + "\n");
    let done = false;
    for await (const line of createInterface({ input: socket })) {
      const event = JSON.parse(line);
      if (event.error) throw Error(event.error);
      emit(event);
      if (event.stopReason === "end_turn") done = true;
    }
    if (!done) throw Error("AGY session ended without completion");
  } finally {
    mcp.stdin.end();
  }
}

try {
  if (!provider) {
    const socket = connect(socketPath);
    process.stdin.pipe(socket).pipe(process.stdout);
    await once(socket, "close");
    process.stdin.unpipe(socket);
    process.stdin.pause();
  } else {
    const task = readFileSync(0, "utf8");
    if (provider === "agy") await agy(task);
    else await gemini(task);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
