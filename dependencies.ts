import { cp, copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256Json } from "./util";
import { exec, checked } from "./process";
import type { RunState } from "./types";
import {
  MEKUGI_RUNTIME_DIRECTORY, MEKUGI_RUNTIME_LIB_DIRECTORY,
  verifyMekugiRuntime, verifyMekugiRuntimeLibraries,
} from "./mekugi-runtime";

export const TASK_PATH = "/opt/task-deps/python/bin:/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/go/bin:/usr/sbin:/sbin";

// Outside HOME and /workspace: private bind mounts must not hide image caches.
export const DEPENDENCY_ENV = [
  "GOCACHE=/opt/task-deps/go-build",
  "GOMODCACHE=/go/pkg/mod",
  "BUN_INSTALL_CACHE_DIR=/opt/task-deps/bun",
];

export function dependencyKey(state: RunState, baseImage: string): string {
  return dependencyRecipeIdentity(state, baseImage).key;
}

function dependencyRecipeIdentity(state: RunState, baseImage: string) {
  const inputs = {
    baseImage, tree: state.source.base_tree, commit: state.source.base_commit,
    submodules: state.submodules?.map(({ path, sha }) => ({ path, sha })),
    preparation: state.criteria?.contract.preparation,
    ...(state.runtime_tools.mekugi_in_image ? { mekugi: state.runtime_tools.mekugi_sha256, mekugi_exec: state.runtime_tools.mekugi_exec_sha256 } : {}),
    mekugi_runtime: state.runtime_tools.mekugi_runtime?.map(({ name, sha256 }) => ({ name, sha256 })),
    ...(state.runtime_tools.mekugi_runtime_libs?.length
      ? { mekugi_runtime_libs: state.runtime_tools.mekugi_runtime_libs.map(({ name, sha256 }) => ({ name, sha256 })) } : {}),
    uid: state.operator.uid, gid: state.operator.gid,
  };
  const previousKey = sha256Json({ version: 6, ...inputs });
  // A retained image must keep its recorded recipe and image ID.
  const installNativeLibraries = Boolean(state.runtime_tools.mekugi_runtime)
    && state.dependency_image?.key !== previousKey;
  const key = installNativeLibraries ? sha256Json({ version: 7, ...inputs }) : previousKey;
  return { key, installNativeLibraries };
}

export async function ensureDependencyImage(docker: string, runDir: string, state: RunState, signal: AbortSignal): Promise<void> {
  if (!state.criteria || !state.image_id) throw new Error("dependency image requires verified base image and preparation contract");
  if (state.runtime_tools.mekugi_in_image && (!state.runtime_tools.mekugi_source || !/^[a-f0-9]{64}$/.test(state.runtime_tools.mekugi_sha256 ?? ""))) throw new Error("dependency image requires a pinned Mekugi executable");
  const runtime = state.runtime_tools.mekugi_runtime;
  if (runtime) await verifyMekugiRuntime(runDir, runtime);
  const runtimeLibs = state.runtime_tools.mekugi_runtime_libs;
  if (runtimeLibs?.length) await verifyMekugiRuntimeLibraries(runDir, runtimeLibs);
  const base = state.dependency_image?.base_image ?? state.image_id;
  if (base !== state.image_id) throw new Error("dependency base image changed");
  const { key, installNativeLibraries } = dependencyRecipeIdentity(state, base);
  if (state.dependency_image && state.dependency_image.key !== key) throw new Error("dependency image inputs changed");
  const tag = `codex-ab-deps:${key}`;
  const buildBase = `codex-ab-base:${base.replace("sha256:", "")}`;
  const recipe = [
    `FROM ${buildBase} AS dependencies`, "USER root",
    "RUN mkdir -p /opt/task-deps/go-build /opt/task-deps/bun /go/pkg/mod",
    `RUN chown -R ${state.operator.uid}:${state.operator.gid} /opt/task-deps /go/pkg/mod`,
    `COPY --chown=${state.operator.uid}:${state.operator.gid} baseline /workspace`,
    "COPY prepare.sh /prepare.sh",
    `USER ${state.operator.uid}:${state.operator.gid}`, "WORKDIR /workspace",
    `ENV ${DEPENDENCY_ENV.join(" ")}`, "RUN sh /prepare.sh",
    `FROM ${buildBase}`, "USER root",
    ...(installNativeLibraries ? [
      // The pinned Bubblewrap and app-server can be dynamically linked.
      "RUN apt-get update"
        + " && apt-get install -y --no-install-recommends libcap2 libbz2-1.0"
        + " && rm -rf /var/lib/apt/lists/*",
    ] : []),
    ...(runtime ? [
      ...runtime.flatMap(file => [
        `COPY --chmod=${file.name === "mekugi-models.json" ? "644" : "755"} ${file.name} ${MEKUGI_RUNTIME_DIRECTORY}/${file.name}`,
        `RUN echo '${file.sha256}  ${MEKUGI_RUNTIME_DIRECTORY}/${file.name}' | sha256sum --check --strict`,
      ]),
      `RUN ln -s ${MEKUGI_RUNTIME_DIRECTORY}/mekugi /usr/local/bin/mekugi`
        + (runtime.some(file => file.name === "mekugi-exec")
          ? ` && ln -s ${MEKUGI_RUNTIME_DIRECTORY}/mekugi-exec /usr/local/bin/mekugi-exec` : ""),
      ...(runtimeLibs?.length ? [
        ...runtimeLibs.flatMap(lib => [
          `COPY --chmod=644 runtime-libs/${lib.name} ${MEKUGI_RUNTIME_LIB_DIRECTORY}/${lib.name}`,
          `RUN echo '${lib.sha256}  ${MEKUGI_RUNTIME_LIB_DIRECTORY}/${lib.name}' | sha256sum --check --strict`,
        ]),
        `RUN chmod 755 ${MEKUGI_RUNTIME_LIB_DIRECTORY} && printf '%s\\n' '${MEKUGI_RUNTIME_LIB_DIRECTORY}' > /etc/ld.so.conf.d/zz-mekugi.conf && ldconfig`,
      ] : []),
    ] : state.runtime_tools.mekugi_in_image ? [
      "COPY --chmod=755 mekugi /usr/local/bin/mekugi",
      `RUN echo '${state.runtime_tools.mekugi_sha256}  /usr/local/bin/mekugi' | sha256sum --check --strict`,
    ] : []),
    ...(!runtime && state.runtime_tools.mekugi_exec_source ? [
      "COPY --chmod=755 mekugi-exec /usr/local/bin/mekugi-exec",
      `RUN echo '${state.runtime_tools.mekugi_exec_sha256}  /usr/local/bin/mekugi-exec' | sha256sum --check --strict`,
    ] : []),
    "RUN if [ -d /benchmark-agent-issue-reports ]; then rmdir /benchmark-agent-issue-reports; fi && mkdir -p /agent-issue-reports",
    `USER ${state.operator.uid}:${state.operator.gid}`, "COPY --from=dependencies /opt/task-deps /opt/task-deps",
    "COPY --from=dependencies /go/pkg/mod /go/pkg/mod", `ENV ${DEPENDENCY_ENV.join(" ")}`, "",
    "USER root",
    `ENV PATH="${TASK_PATH}"`,
    `RUN printf '%s\\n' 'export PATH="/opt/task-deps/python/bin:$PATH\${HOMEBREW_PREFIX:+:$HOMEBREW_PREFIX/bin:$HOMEBREW_PREFIX/sbin}"' > /etc/profile.d/task-tools.sh`,
    `USER ${state.operator.uid}:${state.operator.gid}`,
  ].join("\n");

  await writeFile(join(runDir, "artifacts/dependencies.Dockerfile"), recipe);
  await writeFile(join(runDir, "artifacts/dependencies.prepare.sh"), `set -eu\n${state.criteria.contract.preparation}\ngit diff --exit-code HEAD --\n`);
  const reference = state.dependency_image?.image_id ?? tag;
  const inspect = () => exec([docker, "image", "inspect", "--format", "{{.Id}}", reference], { signal });
  let image = await inspect();
  if (image.exitCode !== 0) {
    if (state.dependency_image || !/no such (image|object)/i.test(image.stderr)) {
      throw new Error(`cannot inspect dependency image ${reference}: ${image.stderr.trim()}`);
    }
    process.stderr.write(`[run] building shared dependency image ${tag}; build logs: ${join(runDir, "artifacts/dependencies.stderr")}\n`);
    await checked([docker, "tag", base, buildBase], { signal });
    const context = await mkdtemp(join("/var/tmp", "codex-ab-deps-"));
    try {
      await cp(resolve(runDir, state.arms.stock.repository), join(context, "baseline"), { recursive: true, verbatimSymlinks: true });
      if (runtime) {
        for (const file of runtime) await copyFile(resolve(runDir, file.source), join(context, file.name));
        if (runtimeLibs?.length) {
          await mkdir(join(context, "runtime-libs"), { recursive: true });
          for (const lib of runtimeLibs) await copyFile(resolve(runDir, lib.source), join(context, "runtime-libs", lib.name));
        }
      } else {
        if (state.runtime_tools.mekugi_in_image) await copyFile(resolve(runDir, state.runtime_tools.mekugi_source!), join(context, "mekugi"));
        if (state.runtime_tools.mekugi_exec_source) await copyFile(resolve(runDir, state.runtime_tools.mekugi_exec_source), join(context, "mekugi-exec"));
      }
      await copyFile(join(runDir, "artifacts/dependencies.prepare.sh"), join(context, "prepare.sh"));
      await copyFile(join(runDir, "artifacts/dependencies.Dockerfile"), join(context, "Dockerfile"));
      const built = await exec([docker, "build", "--tag", tag, context], {
        signal, timeoutMs: 20 * 60 * 1000,
        stdoutFile: join(runDir, "artifacts/dependencies.stdout"), stderrFile: join(runDir, "artifacts/dependencies.stderr"),
      });
      if (built.exitCode !== 0 || built.canceled || built.timedOut) throw new Error("dependency image build failed; see artifacts/dependencies.stderr");
    } finally {
      await rm(context, { recursive: true, force: true });
    }
    image = await inspect();
  }
  const id = image.stdout.trim();
  if (image.exitCode !== 0 || !/^sha256:[0-9a-f]{64}$/.test(id) || signal.aborted) throw new Error("dependency image was not resolved safely");
  if (state.dependency_image && state.dependency_image.image_id !== id) throw new Error("dependency image changed");
  state.dependency_image = { key, base_image: base, image_id: id };
  process.stderr.write(`[run] using shared dependency image ${id}\n`);
}

export function dependencyImage(state: RunState): string {
  return state.dependency_image?.image_id ?? state.image_id ?? state.image;
}

/** Record only ignored, generated dependency directories before agent execution. */
export async function generatedDependencyDirectories(repository: string): Promise<string[]> {
  const result = await checked(["git", "-C", repository, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  return result.stdout.split("\0").filter(path => path === "node_modules/" || path.endsWith("/node_modules/"));
}

/** Reclaim generated catalog downloads only after the owning container is absent. */
export async function discardDownloadedCatalog(home: string, template?: string): Promise<void> {
  const relative = ".codex/cache/remote_plugin_catalog";
  try {
    // Auth, sessions, databases, logs and executable plugin contents stay retained.
    // A selected setup may own this path, in which case its bytes stay too.
    if (template && await lstat(join(template, relative)).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    })) return;
    let current = home;
    for (const part of ["", ...relative.split("/")]) {
      current = join(current, part);
      if (!(await lstat(current)).isDirectory()) return;
    }
    await rm(current, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`[cache] downloaded plugin catalog retained: ${String(error)}\n`);
    }
  }
}
