import type { Plugin } from "vite";

const v4Module = /\/src\/pages\/v4\/|\/node_modules\/@infisical\/cipher\//;
const v4RouteDefinition = /\/src\/pages\/v4\/(?:.+\/)?route\.tsx$/;

// main must not ship v4 before cutover: no v4 module may load with the entry or a v3 route.
export const v4BundleFence = (): Plugin => ({
  name: "v4-bundle-fence",
  apply: "build",
  generateBundle(_options, bundle) {
    const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
    const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
    const roots = chunks.filter(
      (chunk) =>
        chunk.isEntry || (chunk.isDynamicEntry && !v4Module.test(chunk.facadeModuleId ?? ""))
    );
    const violations = roots.flatMap((root) => {
      const seen = new Set<string>();
      const queue = [root.fileName];
      const found: string[] = [];
      while (queue.length) {
        const chunk = byFile.get(queue.shift()!);
        if (chunk && !seen.has(chunk.fileName)) {
          seen.add(chunk.fileName);
          found.push(
            ...Object.keys(chunk.modules).filter(
              (id) => v4Module.test(id) && !v4RouteDefinition.test(id)
            )
          );
          queue.push(...chunk.imports);
        }
      }
      return found.map((id) => `${root.facadeModuleId ?? root.fileName} loads ${id}`);
    });
    if (violations.length) {
      this.error(
        `v4 code reached main's bundle. Only v4 routes may load it:\n${[...new Set(violations)]
          .slice(0, 20)
          .join("\n")}`
      );
    }
  }
});

// Vite lists every chunk a lazy import needs, including the ones the importing chunk already
// loaded through its own static imports. With v4's routes in the route tree that put hundreds of
// file names in the entry, so each list keeps only the chunks the importer has not loaded yet,
// and main's code keeps no list for v4 chunks at all: a v4 page then loads its chunks through its
// own imports, one level at a time. Drop that second rule at cutover.
export const trimLoadedPreloads = () => {
  const loaded = new Map<string, Set<string>>();
  const v4Chunks = new Set<string>();
  const plugin: Plugin = {
    name: "trim-loaded-preloads",
    apply: "build",
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        loaded.clear();
        v4Chunks.clear();
        const imports = new Map(
          Object.values(bundle).flatMap((output) =>
            output.type === "chunk" ? [[output.fileName, output.imports] as const] : []
          )
        );
        Object.values(bundle).forEach((output) => {
          if (
            output.type === "chunk" &&
            (v4Module.test(output.facadeModuleId ?? "") ||
              Object.keys(output.modules).every((id) => v4Module.test(id)))
          ) {
            v4Chunks.add(output.fileName);
          }
        });
        imports.forEach((_imports, fileName) => {
          const seen = new Set<string>();
          const queue = [...(imports.get(fileName) ?? [])];
          while (queue.length) {
            const next = queue.shift()!;
            if (!seen.has(next)) {
              seen.add(next);
              queue.push(...(imports.get(next) ?? []));
            }
          }
          loaded.set(fileName, seen);
        });
      }
    }
  };
  const resolveDependencies = (filename: string, deps: string[], { hostId }: { hostId: string }) =>
    v4Chunks.has(filename) && !v4Chunks.has(hostId)
      ? []
      : deps.filter((dep) => !loaded.get(hostId)?.has(dep));
  return { plugin, resolveDependencies };
};
