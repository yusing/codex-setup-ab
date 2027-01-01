import { linkSync, lstatSync, unlinkSync, watch } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { startOwnedSidecar, type OwnedSidecar } from "./container";
import { MEKUGI_RUNTIME_DIRECTORY } from "./mekugi-runtime";
import { sha256 } from "./state";
import type { ArmSettings, GoogleProvider, RunState } from "./types";
import client from "./support/mekugi/provider-client.mjs" with { type: "text" };
import worker from "./support/mekugi/provider-worker.mjs" with { type: "text" };

export const GOOGLE_HOSTS = {
  agy: ["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "oauth2.googleapis.com",
    "aicode.googleapis.com", "aicode-webchannel.googleapis.com", "antigravity.google.com"],
  "gemini-web": ["gemini.google.com", "geminiweb-pa.clients6.google.com", "accounts.google.com", "push.clients6.google.com"],
};

export function googleProviders(settings?: Record<string, ArmSettings>): GoogleProvider[] {
  return [...new Set(Object.values(settings ?? {}).flatMap(arm => arm.provider ? [arm.provider] : []))];
}

export async function agyBinary() {
  const path = Bun.which("agy", { PATH: process.env.PATH });
  if (!path) throw new Error("Install agy on PATH before selecting Antigravity");
  const binary = await realpath(path);
  return { binary, hash: await sha256(binary) };
}

async function credential(provider: GoogleProvider, uid: number) {
  const path = provider === "agy"
    ? resolve(process.env.CODEX_AB_AGY_AUTH_FILE || join(homedir(), ".gemini/antigravity-cli/antigravity-oauth-token-unified"))
    : resolve(process.env.GEMINI_COOKIE_FILE?.trim() ||
      join(process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local/state"), "mekugi/gemini/cookies.json"));
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || stat.size === 0 || stat.uid !== uid || stat.mode & 0o077 || /[:,\n\r]/.test(path)) {
    const action = provider === "agy" ? "Run agy login" : "Sync Gemini Web accounts with Mekugi Devbox connected";
    throw new Error(`${action}; expected a private, non-empty credential file (mode 0600) owned by the operator`);
  }
  return path;
}

export async function providerMounts(provider: GoogleProvider, state: RunState) {
  const path = await credential(provider, state.operator.uid);
  const args = ["--mount", `type=bind,source=${path},target=/run/credential,readonly`];
  if (provider === "agy") {
    const { binary, hash } = await agyBinary();
    if (hash !== state.runtime_tools.agy_sha256) throw new Error("AGY binary changed; prepare a new run");
    args.push("--mount", `type=bind,source=${binary},target=/usr/local/bin/agy,readonly`);
  } else {
    args.push("-e", "GEMINI_COOKIE_FILE=/run/credential");
    for (const key of ["GEMINI_DEVBOX_MCP_ID", "GEMINI_DEVBOX_MCP_NAME"]) {
      if (process.env[key]) args.push("-e", key);
    }
  }
  return args;
}

// Mekugi's host turn bridge dials /tmp/mekugi-turn-UID/TICKET. Publish only
// new native sockets, not the host directory (which holds unrelated turns).
// Stage each link out of the candidate's reach before checking its type.
export async function relayGeminiTurns(root: string, uid: number, onError: () => void) {
  const target = `/tmp/mekugi-turn-${uid}`;
  const source = join(root, "turns");
  await mkdir(source, { mode: 0o700 });
  await mkdir(target, { mode: 0o700, recursive: true });
  const info = await lstat(target);
  if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077) throw new Error("Insecure Mekugi turn bridge directory");
  const published = new Map<string, number>();
  function remove(path: string) {
    const ino = published.get(path);
    if (ino !== undefined && lstatSync(path, { throwIfNoEntry: false })?.ino === ino) unlinkSync(path);
    published.delete(path);
  }
  const watcher = watch(source, (_, name) => {
    if (!name || !/^[0-9a-f]{32}$/.test(name)) return;
    const socket = join(source, name);
    const stage = join(root, name);
    const dest = join(target, name);
    try {
      if (!lstatSync(socket, { throwIfNoEntry: false })) return remove(dest);
      if (published.has(dest)) return;
      try { linkSync(socket, stage); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      try {
        const pinned = lstatSync(stage);
        if (!pinned.isSocket() || pinned.uid !== uid) return;
        linkSync(stage, dest);
        published.set(dest, pinned.ino);
      } finally { unlinkSync(stage); }
    } catch { onError(); }
  });
  watcher.on("error", onError);
  return {
    mount: ["-v", `${source}:${target}`],
    stop() {
      watcher.close();
      for (const path of published.keys()) remove(path);
    },
  };
}

export async function startGoogleProvider(options: {
  state: RunState; provider: GoogleProvider; docker: string; name: string; network: string;
  limits: string[]; proxy: string[]; image: string; controller: AbortController;
}) {
  const { state, provider, docker, name, network, limits, image, controller } = options;
  const { uid, gid } = state.operator;
  const mounts = await providerMounts(provider, state);
  const root = await mkdtemp("/tmp/eval-provider-");
  const link = join(root, "link");
  let sidecar: OwnedSidecar | undefined;
  let relay: Awaited<ReturnType<typeof relayGeminiTurns>> | undefined;
  let failed = false;
  async function stop() {
    try { await sidecar?.stop(); }
    finally {
      try { relay?.stop(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
    if (failed) throw new Error("Failed to publish a Gemini Web turn to the host bridge");
  }
  try {
    await mkdir(link, { mode: 0o700 });
    await writeFile(join(link, "client.mjs"), client, { mode: 0o700 });
    await writeFile(join(root, "worker.mjs"), worker, { mode: 0o600 });
    if (provider === "gemini-web") {
      relay = await relayGeminiTurns(root, uid, () => { failed = true; controller.abort(); });
    }
    const limit = state.auto_compact_limit;
    const local = "localhost,127.0.0.1,::1,executor";
    sidecar = await startOwnedSidecar({ docker, name: name + "-provider", signal: controller.signal,
      readyFile: join(link, "ready"),
      createArgs: [...limits, "--network", network, ...options.proxy,
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--log-driver", "none",
        "--tmpfs", "/tmp:mode=1777", "--tmpfs", `/home/ubuntu:mode=0700,uid=${uid},gid=${gid}`,
        // Do not resolve executables from the image's task-installed dependencies.
        "-e", "PATH=/usr/local/bin:/usr/bin:/bin", "--workdir", "/workspace", ...mounts,
        ...(provider === "agy" ? ["-e", "NO_PROXY=" + local, "-e", "no_proxy=" + local,
          ...(limit ? ["-e", "AGY_CLI_AUTO_COMPACT_OVERRIDE=" + limit] : [])] : []),
        "-v", `${link}:/run/link`, "-v", `${root}/worker.mjs:/run/worker.mjs:ro`,
        image, "node", "/run/worker.mjs", provider, MEKUGI_RUNTIME_DIRECTORY, state.execution.model],
    });
    return { stop, mounts: ["-v", `${link}:/run/link:ro`, ...(relay?.mount ?? ["--network-alias", "executor"])],
      command: ["/usr/local/bin/node", "/run/link/client.mjs", provider, state.execution.model, String(limit ?? "")] };
  } catch (error) {
    await stop();
    throw error;
  }
}
