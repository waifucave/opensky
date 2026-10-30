import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const alias = new URL("./oai-sky.mjs", import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@oai/sky") {
    return { url: alias.href, shortCircuit: true };
  }
  const dirs = globalThis.__openskyModuleDirs ?? [];
  if (dirs.length && !specifier.startsWith(".") && !specifier.includes(":") && !specifier.startsWith("/")) {
    for (const dir of dirs) {
      const candidates = [
        path.join(dir, "node_modules", specifier, "package.json"),
        path.join(dir, `${specifier}.mjs`),
        path.join(dir, specifier, "index.mjs"),
      ];
      for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        if (candidate.endsWith("package.json")) {
          return nextResolve(specifier, { ...context, paths: [...(context.paths ?? []), path.join(dir, "node_modules")] });
        }
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}
