import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = "frontend/src/";
const V4 = "frontend/src/pages/v4/";
const PAGES = "frontend/src/pages/";
const COMPONENTS = "frontend/src/components/";
const V3_UI_DIRS = ["frontend/src/views/", "frontend/src/layouts/"];
const SHARED_DIRS = ["frontend/src/hooks/", "frontend/src/lib/", "frontend/src/helpers/"];
const V4_INFRA = new Set([
  "frontend/src/helpers/v4AppFlag.ts",
  "frontend/src/helpers/v4Bridge.ts",
  "frontend/src/pages/v4/mode.ts",
  "frontend/src/pages/v4/resolveV4Href.ts",
  "frontend/src/pages/v4/shell/switch-to-classic.ts"
]);
const V4_INFRA_DIRS = ["frontend/src/pages/v4/data/", "frontend/src/pages/v4/redirects/"];
const ESCAPE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?No counterpart:(?:\*\*)?[ \t]*\S/im;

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

const isIgnored = (path) =>
  !path.startsWith(SRC) ||
  V4_INFRA.has(path) ||
  V4_INFRA_DIRS.some((dir) => path.startsWith(dir)) ||
  /\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(path) ||
  /(^|\/)__(tests|mocks)__\//.test(path) ||
  /\.mdx?$/.test(path) ||
  path.endsWith("routeTree.gen.ts");

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [full] : [];
  });

const SOURCE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];
const IMPORT_STATEMENT =
  /(?:^|\n)[ \t]*(?:import|export)(\s+type\b)?[^;]*?\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g;
const BARREL_LINE = /^\s*(?:export\s[^;]*\bfrom\s+["'][^"']+["'];?|\/\/.*)?\s*$/;

const isBarrel = (file) =>
  /^index\.[cm]?[jt]sx?$/.test(basename(file)) &&
  readFileSync(file, "utf8")
    .split(/;\s*\n|\n(?=\s*export\b)/)
    .every((statement) => BARREL_LINE.test(statement.replace(/\n/g, " ")));

const resolveModule = (fromFile, specifier) => {
  let target;
  if (specifier.startsWith("@app/components/"))
    target = join(repoRoot, COMPONENTS, specifier.slice(16));
  else if (specifier.startsWith(".")) target = join(dirname(fromFile), specifier);
  else return undefined;
  const candidates = [
    target,
    ...SOURCE_EXTS.map((ext) => target + ext),
    ...SOURCE_EXTS.map((ext) => join(target, "index" + ext))
  ];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
};

let sharedComponents;
const componentsUsedByV4 = () => {
  if (sharedComponents) return sharedComponents;
  sharedComponents = new Set();
  const componentsRoot = join(repoRoot, COMPONENTS);
  const queue = [];
  const visit = (fromFile, fromV4) => {
    for (const match of readFileSync(fromFile, "utf8").matchAll(IMPORT_STATEMENT)) {
      if (match[1]) continue;
      const resolved = resolveModule(fromFile, match[2] ?? match[3]);
      if (!resolved || !resolved.startsWith(componentsRoot) || sharedComponents.has(resolved))
        continue;
      sharedComponents.add(resolved);
      if (fromV4 || !isBarrel(resolved)) queue.push(resolved);
    }
  };
  for (const file of walk(join(repoRoot, V4))) visit(file, true);
  while (queue.length > 0) visit(queue.pop(), false);
  return sharedComponents;
};

const isComponentUsedByV4 = (path) => componentsUsedByV4().has(join(repoRoot, path));

const classify = (path) => {
  if (isIgnored(path)) return "ignored";
  if (path.startsWith(V4)) return "v4";
  if (SHARED_DIRS.some((dir) => path.startsWith(dir))) return "shared";
  if (path.startsWith(COMPONENTS)) return isComponentUsedByV4(path) ? "shared" : "v3";
  if (path.startsWith(PAGES) || V3_UI_DIRS.some((dir) => path.startsWith(dir))) return "v3";
  return "ignored";
};

const groups = { v3: [], v4: [], shared: [], ignored: [] };
for (const path of new Set(
  changedFiles()
    .map((line) => line.trim())
    .filter(Boolean)
)) {
  groups[classify(path)].push(path);
}

const hasEscape = ESCAPE.test(prBody());
const oneSided = groups.v3.length === 0 ? "v4" : groups.v4.length === 0 ? "v3" : undefined;
const touched = groups.v3.length + groups.v4.length > 0;
const fails = touched && oneSided && groups.shared.length === 0 && !hasEscape;

const list = (paths) => paths.map((path) => `  - ${path}`).join("\n");
const summary = [
  `v3 files: ${groups.v3.length}, v4 files: ${groups.v4.length}, shared files: ${groups.shared.length}`
];
if (fails) {
  const other =
    oneSided === "v3"
      ? "v4 (frontend/src/pages/v4/)"
      : "v3 (frontend/src/pages/ outside v4, or components only v3 uses)";
  summary.push(
    `This PR changes the ${oneSided} frontend only:`,
    list(groups[oneSided]),
    `Make the matching change in ${other}, or, when the change has no counterpart, add a line to the PR description that starts with "No counterpart:" and says why (for example "No counterpart: v4 has no audit log export yet"). Editing the description re-runs this check.`
  );
} else if (!touched) {
  summary.push("No v3 or v4 page or component changed.");
} else if (!oneSided) {
  summary.push("Both v3 and v4 changed.");
} else if (groups.shared.length > 0) {
  summary.push(`Only ${oneSided} changed, but shared code changed too:`, list(groups.shared));
} else {
  summary.push(
    `Only ${oneSided} changed, and the PR description explains why ("No counterpart:").`
  );
}

const text = summary.join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
if (fails) {
  console.error(text);
  if (process.env.GITHUB_ACTIONS)
    console.log(`::error title=Missing v3/v4 parity::${groups[oneSided].join(", ")}`);
  process.exit(1);
}
console.log(text);
