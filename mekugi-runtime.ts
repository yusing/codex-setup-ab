import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "./state";

// Keep the fork's companions together, separate from the stock Codex tool host.
export const MEKUGI_RUNTIME_DIRECTORY = "/usr/local/libexec/mekugi";
export const MEKUGI_RUNTIME_FILES = [
  "mekugi", "mekugi-app-server", "codex-code-mode-host", "mekugi-models.json",
] as const;
const OPTIONAL_RUNTIME_FILES = ["bwrap"] as const;
const CANDIDATE_RUNTIME_FILES = [
  "mekugi", "mekugi-app-server", "codex-code-mode-host", "bwrap", "mekugi-models.json",
] as const;
const LEGACY_RUNTIME_FILES = ["mekugi", "mekugi-exec", ...CANDIDATE_RUNTIME_FILES.slice(1)] as const;
export interface MekugiRuntimeFile {
  name: typeof LEGACY_RUNTIME_FILES[number] | "gemini-web.ts";
  source: string;
  sha256: string;
}

/** Freeze installed artifacts only. Native runtime compilation is never implicit. */
export async function snapshotMekugiRuntime(
  runDir: string, launcher: string, nativeDirectory = dirname(launcher), legacyExec?: string, geminiWeb = false,
): Promise<MekugiRuntimeFile[]> {
  const files: MekugiRuntimeFile[] = [];
  await mkdir(join(runDir, "snapshots/runtime"), { recursive: true });
  const inventory = legacyExec ? LEGACY_RUNTIME_FILES : CANDIDATE_RUNTIME_FILES;
  for (const name of [...inventory, ...(geminiWeb ? ["gemini-web.ts" as const] : [])]) {
    const path = name === "mekugi" ? launcher : name === "mekugi-exec" ? legacyExec! : join(nativeDirectory, name);
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if ((OPTIONAL_RUNTIME_FILES as readonly string[]).includes(name) && (error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const executable = name !== "mekugi-models.json" && name !== "gemini-web.ts";
    if (!info.isFile() || (executable && (info.mode & 0o111) === 0)) {
      throw new Error(`Mekugi runtime artifact is not ${executable ? "executable" : "a file"}: ${path}`);
    }
    const hash = await sha256(path);
    const source = `snapshots/runtime/${name}`;
    await copyFile(path, join(runDir, source));
    await chmod(join(runDir, source), executable ? 0o755 : 0o644);
    if (await sha256(join(runDir, source)) !== hash) throw new Error(`Mekugi runtime artifact changed during preparation: ${name}`);
    files.push({ name, source, sha256: hash });
  }
  return files;
}

export async function verifyMekugiRuntime(runDir: string, files: MekugiRuntimeFile[]): Promise<void> {
  const required: readonly string[] = [
    ...MEKUGI_RUNTIME_FILES,
    ...(files.some(file => file.name === "gemini-web.ts") ? ["gemini-web.ts"] : []),
    ...(files.some(file => file.name === "mekugi-exec") ? ["mekugi-exec"] : []),
    ...(files.some(file => file.name === "bwrap") ? ["bwrap"] : []),
  ];
  if (files.length !== required.length || required.some(name => files.filter(file => file.name === name).length !== 1)) {
    throw new Error("Mekugi runtime inventory is incomplete");
  }
  for (const file of files) {
    if (file.source !== `snapshots/runtime/${file.name}` || !/^[a-f0-9]{64}$/.test(file.sha256)
        || await sha256(resolve(runDir, file.source)) !== file.sha256) {
      throw new Error(`snapshotted Mekugi runtime changed: ${file.name}`);
    }
  }
}
