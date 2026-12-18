import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = "frontend/src/";
const V4 = "frontend/src/pages/v4/";
const V4_DATA = "frontend/src/pages/v4/data/";
const HOOKS_API = "frontend/src/hooks/api/";
const V3_UI_DIRS = [
  "frontend/src/pages/",
  "frontend/src/components/",
  "frontend/src/views/",
  "frontend/src/layouts/"
];
const V4_INFRA = new Set([
  "frontend/src/helpers/v4AppFlag.ts",
  "frontend/src/helpers/v4Bridge.ts",
  "frontend/src/pages/v4/mode.ts",
  "frontend/src/pages/v4/resolveV4Href.ts",
  "frontend/src/pages/v4/shell/switch-to-classic.ts"
]);
const V4_INFRA_DIRS = ["frontend/src/pages/v4/redirects/"];
const SOURCE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];
const ROUTE_TREE = join(repoRoot, "frontend/src/routeTree.gen.ts");
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const ESCAPE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?No counterpart:(?:\*\*)?[ \t]*\S/im;

const IMPORT_FROM =
  /^[ \t]*import\s+(type\s+)?((?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*\s*as\s+[\w$]+)|[\w$]+)\s+from\s+["']([^"']+)["']/gm;
const IMPORT_BARE = /^[ \t]*import\s+["']([^"']+)["']/gm;
const EXPORT_FROM =
  /^[ \t]*export\s+(type\s+)?(\{[^}]*\}|\*(?:\s*as\s+[\w$]+)?)\s+from\s+["']([^"']+)["']/gm;
const IMPORT_DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

const changedFiles = () => {
  const list = arg("--files");
  if (list) return readFileSync(list, "utf8").split("\n");
  const base = arg("--base");
  if (!base) throw new Error("Pass --files <list> or --base <ref> [--head <ref>]");
  const head = arg("--head") ?? "HEAD";
  const mergeBase = execFileSync("git", ["merge-base", base, head], { cwd: repoRoot })
    .toString()
    .trim();
  return execFileSync("git", ["diff", "--name-only", "--no-renames", mergeBase, head], {
    cwd: repoRoot
  })
    .toString()
    .split("\n");
};

const prBody = () => {
  const file = arg("--body-file");
  return file ? readFileSync(file, "utf8") : (process.env.PR_BODY ?? "");
};

const abs = (path) => join(repoRoot, path);
const rel = (file) => relative(repoRoot, file);
const isSource = (file) => SOURCE_EXTS.some((ext) => file.endsWith(ext));
const isFile = (file) => existsSync(file) && statSync(file).isFile();

const walkDir = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walkDir(full);
    return isSource(entry.name) ? [full] : [];
  });

const resolveModule = (fromFile, specifier) => {
  let target;
  if (specifier.startsWith("@app/")) target = join(repoRoot, SRC, specifier.slice(5));
  else if (specifier.startsWith(".")) target = join(dirname(fromFile), specifier);
  else return undefined;
  const candidates = [
    target,
    ...SOURCE_EXTS.map((ext) => target + ext),
    ...SOURCE_EXTS.map((ext) => join(target, "index" + ext))
  ];
  return candidates.find(isFile);
};

const sourceCache = new Map();
const read = (file) => {
  if (!sourceCache.has(file))
    sourceCache.set(file, isSource(file) ? readFileSync(file, "utf8") : "");
  return sourceCache.get(file);
};

const importedNames = (clause) => {
  if (/^\*/.test(clause)) return ["*"];
  const names = [];
  const braces = clause.match(/\{([^}]*)\}/);
  const head = clause
    .replace(/\{[^}]*\}/, "")
    .replace(/,/g, " ")
    .trim();
  if (head && !head.startsWith("*")) names.push("default");
  if (/\*\s*as\s/.test(clause)) names.push("*");
  if (braces) {
    for (const part of braces[1].split(",")) {
      const item = part.trim();
      if (!item || item.startsWith("type ")) continue;
      names.push(item.split(/\s+as\s+/)[0].trim());
    }
  }
  return names.filter((name) => name === "*" || IDENTIFIER.test(name));
};

const importsOf = (file) => {
  const source = read(file);
  const found = [];
  for (const m of source.matchAll(IMPORT_FROM)) {
    if (m[1]) continue;
    const names = importedNames(m[2]);
    if (names.length) found.push({ specifier: m[3], names });
  }
  for (const m of source.matchAll(EXPORT_FROM)) {
    if (!m[1]) found.push({ specifier: m[3], names: ["*"] });
  }
  for (const m of source.matchAll(IMPORT_BARE)) found.push({ specifier: m[1], names: ["*"] });
  for (const m of source.matchAll(IMPORT_DYNAMIC)) found.push({ specifier: m[1], names: ["*"] });
  return found;
};

const barrelCache = new Map();
const isBarrel = (file) => {
  if (!barrelCache.has(file)) {
    const body = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(EXPORT_FROM, "")
      .trim();
    barrelCache.set(
      file,
      /^index\.[cm]?[jt]sx?$/.test(basename(file)) && body.replace(/;/g, "").trim() === ""
    );
  }
  return barrelCache.get(file);
};

const declares = (file, name) =>
  IDENTIFIER.test(name) &&
  (new RegExp(
    String.raw`export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum|type|interface|namespace)\s+${name}\b`
  ).test(read(file)) ||
    new RegExp(String.raw`export\s*\{[^}]*\b${name}\b[^}]*\}(?!\s*from)`).test(read(file)));

const declaresTypeOnly = (file, name) =>
  IDENTIFIER.test(name) &&
  new RegExp(String.raw`export\s+(?:declare\s+)?(?:type|interface)\s+${name}\b`).test(read(file)) &&
  !new RegExp(
    String.raw`export\s+(?:declare\s+)?(?:const|let|var|function\*?|class|enum)\s+${name}\b`
  ).test(read(file));

const reexportTargets = (barrel, name) => {
  const targets = [];
  for (const m of read(barrel).matchAll(EXPORT_FROM)) {
    if (m[1]) continue;
    const target = resolveModule(barrel, m[3]);
    if (!target) continue;
    const clause = m[2];
    if (name === "*") {
      targets.push({ file: target, name: "*" });
    } else if (clause.startsWith("{")) {
      for (const part of clause.slice(1, -1).split(",")) {
        const [from, as] = part
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)
          .map((s) => s.trim());
        if ((as ?? from) === name) targets.push({ file: target, name: from });
      }
    } else if (/^\*\s*as\s+/.test(clause)) {
      if (clause.replace(/^\*\s*as\s+/, "").trim() === name)
        targets.push({ file: target, name: "*" });
    } else if (
      isBarrel(target) ? reexportTargets(target, name).length > 0 : declares(target, name)
    ) {
      targets.push({ file: target, name });
    }
  }
  return targets;
};

let reachable;
const reachableFromV4 = () => {
  if (reachable) return reachable;
  reachable = new Set();
  const barrelNames = new Map();
  const queue = [];
  const enqueue = (file, name) => {
    if (isBarrel(file)) {
      const seen = barrelNames.get(file) ?? new Set();
      if (seen.has(name) || seen.has("*")) return;
      seen.add(name);
      barrelNames.set(file, seen);
      reachable.add(file);
      for (const target of reexportTargets(file, name)) enqueue(target.file, target.name);
      return;
    }
    if (reachable.has(file) || (name !== "*" && name !== "default" && declaresTypeOnly(file, name)))
      return;
    reachable.add(file);
    queue.push(file);
  };
  const visit = (file) => {
    for (const { specifier, names } of importsOf(file)) {
      const target = resolveModule(file, specifier);
      if (!target || target === ROUTE_TREE) continue;
      for (const name of names) enqueue(target, name);
    }
  };
  for (const file of walkDir(abs(V4))) {
    reachable.add(file);
    visit(file);
  }
  while (queue.length > 0) visit(queue.pop());
  return reachable;
};

const hookModule = (path) => {
  const rest = path.slice(HOOKS_API.length);
  return rest.includes("/") ? rest.split("/")[0] : "";
};

let hookModulesByDomain;
const v4DataDomains = () => {
  if (hookModulesByDomain) return hookModulesByDomain;
  hookModulesByDomain = new Map();
  const hooksRoot = abs(HOOKS_API);
  for (const file of walkDir(abs(V4_DATA))) {
    const inData = rel(file).slice(V4_DATA.length);
    if (!inData.includes("/")) continue;
    const domain = inData.split("/")[0];
    const modules = hookModulesByDomain.get(domain) ?? new Set();
    hookModulesByDomain.set(domain, modules);
    for (const { specifier, names } of importsOf(file)) {
      const target = resolveModule(file, specifier);
      if (!target || !target.startsWith(hooksRoot)) continue;
      const pending = names.map((name) => ({ file: target, name }));
      const seen = new Set();
      while (pending.length > 0) {
        const next = pending.pop();
        const key = `${next.file}#${next.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (isBarrel(next.file)) pending.push(...reexportTargets(next.file, next.name));
        else if (next.file.startsWith(hooksRoot)) modules.add(hookModule(rel(next.file)));
      }
    }
  }
  return hookModulesByDomain;
};

const domainsReading = (module) =>
  [...v4DataDomains()].filter(([, modules]) => modules.has(module)).map(([domain]) => domain);

const isIgnored = (path) =>
  !path.startsWith(SRC) ||
  V4_INFRA.has(path) ||
  V4_INFRA_DIRS.some((dir) => path.startsWith(dir)) ||
  /\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(path) ||
  /(^|\/)__(tests|mocks)__\//.test(path) ||
  /\.mdx?$/.test(path) ||
  path.endsWith("routeTree.gen.ts");

const changed = [
  ...new Set(
    changedFiles()
      .map((line) => line.trim())
      .filter(Boolean)
  )
];
const changedDomains = new Set(
  changed
    .filter((path) => path.startsWith(V4_DATA) && path.slice(V4_DATA.length).includes("/"))
    .map((path) => path.slice(V4_DATA.length).split("/")[0])
);

const groups = { v3: [], v4: [], data: [], uncoveredData: [], shared: [], ignored: [] };
for (const path of changed) {
  if (isIgnored(path)) groups.ignored.push(path);
  else if (path.startsWith(V4)) groups.v4.push(path);
  else if (path.startsWith(HOOKS_API)) {
    const module = hookModule(path);
    const domains = module === "" ? [...changedDomains] : domainsReading(module);
    if (domains.some((domain) => changedDomains.has(domain))) groups.data.push(path);
    else groups.uncoveredData.push({ path, domains });
  } else if (!isFile(abs(path))) {
    if (V3_UI_DIRS.some((dir) => path.startsWith(dir)) && isSource(path)) groups.v3.push(path);
    else groups.ignored.push(path);
  } else if (reachableFromV4().has(abs(path))) groups.shared.push(path);
  else if (V3_UI_DIRS.some((dir) => path.startsWith(dir))) groups.v3.push(path);
  else groups.ignored.push(path);
}

const v3Side = groups.v3.length + groups.uncoveredData.length + groups.data.length > 0;
const v4Side = groups.v4.length + groups.data.length > 0;
const hasEscape = ESCAPE.test(prBody());
const oneSided = v3Side !== v4Side;
const fails = (oneSided || groups.uncoveredData.length > 0) && !hasEscape;

const display = (path) => path.replace(/[^\w./@$()[\]+-]/g, "?");
const list = (paths) => paths.map((path) => `  - \`${display(path)}\``).join("\n");
const summary = [
  `v3 files: ${groups.v3.length}, v4 files: ${groups.v4.length}, data hooks with v4 wiring: ${groups.data.length}, data hooks without v4 wiring: ${groups.uncoveredData.length}, shared files: ${groups.shared.length}`
];
if (!fails && !oneSided) {
  summary.push(v3Side ? "Both v3 and v4 changed." : "No one-sided v3 or v4 change.");
} else if (hasEscape) {
  summary.push('The PR description explains the missing counterpart ("No counterpart:").');
} else {
  if (oneSided && v3Side) summary.push("This PR changes the v3 frontend only.");
  if (oneSided && v3Side && groups.v3.length)
    summary.push("v3 pages and components:", list(groups.v3));
  if (oneSided && v4Side) summary.push("This PR changes the v4 frontend only:", list(groups.v4));
  if (groups.uncoveredData.length) {
    summary.push(
      "Data hooks with no matching v4 data change. v4 pages read data through useV4Adapter, so also update the domain's contract, live and demo files under frontend/src/pages/v4/data/<domain>/:",
      groups.uncoveredData
        .map(
          ({ path, domains }) =>
            `  - \`${display(path)}\` (${domains.length ? `read by v4 data domains: ${domains.map(display).join(", ")}` : "no v4 data domain reads it yet"})`
        )
        .join("\n")
    );
  }
}
if (fails) {
  summary.push(
    'Make the matching change on the other side, or, when the change has no counterpart, add a line to the PR description that starts with "No counterpart:" and gives the reason on the same line (for example "No counterpart: the v4 route is still a NotPortedPage stub"). Editing the description re-runs this check.'
  );
}

const text = summary.join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
if (fails) {
  console.error(text);
  if (process.env.GITHUB_ACTIONS) {
    const files = [...groups.v3, ...groups.uncoveredData.map(({ path }) => path), ...groups.v4];
    console.log(`::error title=Missing v3/v4 parity::${files.map(display).join(", ")}`);
  }
  process.exit(1);
}
console.log(text);
