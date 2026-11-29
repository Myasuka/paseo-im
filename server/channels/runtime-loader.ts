import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

export interface CandidateRootOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cwd?: string;
  argv1?: string;
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readPluginManifestId(directory: string): string | null {
  const manifest = readJsonRecord(join(directory, "paseo-plugin.json"));
  const id = manifest?.id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function configuredPluginPaths(homeDir: string): string[] {
  const config = readJsonRecord(join(homeDir, "config.json"));
  const plugins = config?.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return [];
  const entries = plugins as Record<string, unknown>;
  const paths: string[] = [];

  const direct = entries["paseo-im"];
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    const dir = (direct as Record<string, unknown>).path;
    if (typeof dir === "string" && dir.trim()) paths.push(dir.trim());
  }

  for (const entry of Object.values(entries)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const dir = (entry as Record<string, unknown>).path;
    if (typeof dir !== "string" || !dir.trim()) continue;
    const trimmed = dir.trim();
    if (readPluginManifestId(trimmed) === "paseo-im") paths.push(trimmed);
  }
  return paths;
}

/**
 * Collect candidate plugin root directories in priority order.
 * Paseo 0.17+ spawns plugin workers from `@getpaseo/server/.../plugin-process.js`
 * without changing cwd to the plugin directory, so we probe configured plugin paths
 * before `process.cwd()` and `process.argv[1]`.
 */
export function collectCandidateRoots(options: CandidateRootOptions = {}): string[] {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? (env.PASEO_HOME?.trim() || join(homedir(), ".paseo"));
  const cwd = options.cwd ?? process.cwd();
  const argv1 = options.argv1 ?? process.argv[1];

  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  add(env.PASEO_IM_ROOT);
  for (const dir of configuredPluginPaths(homeDir)) add(dir);
  add(cwd);
  if (argv1 && isAbsolute(argv1)) add(dirname(argv1));
  return ordered;
}

function resolvePackageEntry(name: string, roots: readonly string[]): string {
  for (const root of roots) {
    try {
      return createRequire(join(root, "package.json")).resolve(name);
    } catch {
      // Try next candidate root when this root lacks `node_modules/<name>`.
    }
  }
  throw new Error(
    `Cannot find module '${name}' from candidate plugin roots: ${roots.join(", ") || "(none)"}`,
  );
}

/**
 * Load a node_modules package at runtime instead of letting the daemon's
 * server bundler inline it. Needed for SDKs whose code references bare
 * `__dirname` or `import.meta`: the daemon executes the CJS bundle inside a
 * plain function scope, where neither is defined.
 */
export async function loadPackage<T = Record<string, unknown>>(
  name: string,
  options?: CandidateRootOptions,
): Promise<T> {
  const roots = collectCandidateRoots(options);
  const entry = resolvePackageEntry(name, roots);
  return (await import(pathToFileURL(entry).href)) as T;
}
