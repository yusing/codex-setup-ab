import { chmod, copyFile, mkdir, open, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { exec } from "./process";
import { sha256 } from "./state";

// Keep the fork's companions together, separate from the stock Codex tool host.
export const MEKUGI_RUNTIME_DIRECTORY = "/usr/local/libexec/mekugi";
export const MEKUGI_RUNTIME_LIB_DIRECTORY = `${MEKUGI_RUNTIME_DIRECTORY}/lib`;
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
export interface MekugiRuntimeLibrary {
  name: string;
  source: string;
  sha256: string;
}

// Core C, loader, and compiler runtimes must come from the container's own libc.
const CORE_SHARED_LIBRARY_PREFIXES = [
  "linux-vdso.so.", "ld-linux", "libc.so.", "libm.so.", "libpthread.so.",
  "libdl.so.", "librt.so.", "libresolv.so.", "libutil.so.", "libnsl.so.",
  "libnss_", "libgcc_s.so.", "libstdc++.so.",
] as const;

async function isElfBinary(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await handle.read(magic, 0, 4, 0);
    return bytesRead === 4 && magic[0] === 0x7f && magic[1] === 0x45 && magic[2] === 0x4c && magic[3] === 0x46;
  } finally {
    await handle.close();
  }
}

function isSafeLibraryName(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !/[\/\\]/.test(name);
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

/** Snapshot non-core ELF shared libraries resolved for the pinned Mekugi binaries. */
export async function snapshotMekugiRuntimeLibraries(
  runDir: string, launcher: string, nativeDirectory = dirname(launcher), legacyExec?: string,
): Promise<MekugiRuntimeLibrary[]> {
  const inventory = (legacyExec ? LEGACY_RUNTIME_FILES : CANDIDATE_RUNTIME_FILES)
    .filter(name => name !== "mekugi-models.json");
  const discovered = new Map<string, string>();
  for (const name of inventory) {
    const hostPath = name === "mekugi" ? launcher : name === "mekugi-exec" ? legacyExec! : join(nativeDirectory, name);
    try {
      if (!(await stat(hostPath)).isFile() || !await isElfBinary(hostPath)) continue;
    } catch {
      continue;
    }
    let inspected;
    try {
      inspected = await exec(["ldd", hostPath]);
    } catch {
      continue;
    }
    if (inspected.exitCode !== 0) continue;
    for (const line of inspected.stdout.split(/\r?\n/)) {
      const match = line.match(/^\s*([^\s/]+)\s+=>\s+(\/\S+)\s+\(0x[0-9a-f]+\)/);
      if (!match) continue;
      const [, soname, resolved] = match;
      if (!soname || !resolved || !isSafeLibraryName(soname)) continue;
      if (CORE_SHARED_LIBRARY_PREFIXES.some(prefix => soname.startsWith(prefix))) continue;
      if (!discovered.has(soname)) discovered.set(soname, resolved);
    }
  }
  if (!discovered.size) return [];
  await mkdir(join(runDir, "snapshots/runtime/lib"), { recursive: true });
  const libraries: MekugiRuntimeLibrary[] = [];
  for (const [name, resolved] of [...discovered.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const hash = await sha256(resolved);
    const source = `snapshots/runtime/lib/${name}`;
    await copyFile(resolved, join(runDir, source));
    await chmod(join(runDir, source), 0o644);
    if (await sha256(join(runDir, source)) !== hash) {
      throw new Error(`Mekugi runtime library changed during preparation: ${name}`);
    }
    libraries.push({ name, source, sha256: hash });
  }
  return libraries;
}

export async function verifyMekugiRuntimeLibraries(runDir: string, libraries: MekugiRuntimeLibrary[]): Promise<void> {
  const seen = new Set<string>();
  for (const lib of libraries) {
    if (!isSafeLibraryName(lib.name) || seen.has(lib.name)
        || lib.source !== `snapshots/runtime/lib/${lib.name}` || !/^[a-f0-9]{64}$/.test(lib.sha256)
        || await sha256(resolve(runDir, lib.source)) !== lib.sha256) {
      throw new Error(`snapshotted Mekugi runtime library changed: ${lib.name}`);
    }
    seen.add(lib.name);
  }
}
