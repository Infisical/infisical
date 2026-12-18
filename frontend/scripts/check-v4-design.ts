import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { compareToBaseline, type Counts } from "./check-v4";

type Diagnostic = {
  code: string;
  message: string;
  filename: string;
  labels: { span: { line: number } }[];
};

const root = path.resolve(import.meta.dirname, "..");
const baselinePath = path.join(root, "scripts/check-v4-design-baseline.json");

const lint = (): Diagnostic[] => {
  const args = ["oxlint", "--config", ".oxlintrc.v4.json", "--format", "json", "src/pages/v4"];
  let output: string;
  try {
    output = execFileSync("npx", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    });
  } catch (error) {
    const { stdout } = error as { stdout?: string };
    if (!stdout) throw error;
    output = stdout;
  }
  return (JSON.parse(output) as { diagnostics: Diagnostic[] }).diagnostics;
};

const sorted = (counts: Counts): Counts =>
  Object.fromEntries(
    Object.keys(counts)
      .sort()
      .map((rule) => [
        rule,
        Object.fromEntries(Object.entries(counts[rule]).sort(([a], [b]) => a.localeCompare(b)))
      ])
  );

const run = () => {
  const update = process.argv.includes("--update");
  const diagnostics = lint();
  const unknown = diagnostics.filter((diagnostic) => !diagnostic.code.startsWith("shadcn("));
  if (unknown.length) {
    unknown.forEach((diagnostic) => console.error(`${diagnostic.filename}  ${diagnostic.message}`));
    process.exitCode = 1;
    return;
  }
  const findings = diagnostics.map((diagnostic) => ({
    check: diagnostic.code.replace(/^shadcn\((.*)\)$/, "$1"),
    file: diagnostic.filename,
    line: diagnostic.labels[0]?.span.line ?? 1,
    text: diagnostic.message
  }));
  if (!existsSync(baselinePath)) {
    if (update) {
      writeFileSync(
        baselinePath,
        `${JSON.stringify(sorted(compareToBaseline(findings, {}).current), null, 2)}\n`
      );
      console.log(`Baseline recorded: ${findings.length} known finding(s).`);
      return;
    }
    console.error(
      `${path.relative(root, baselinePath)} is missing. Run with --update to record it.`
    );
    process.exitCode = 1;
    return;
  }
  const baseline: Counts = JSON.parse(readFileSync(baselinePath, "utf8"));
  const { current, grown, shrunk } = compareToBaseline(findings, baseline);

  if (grown.length) {
    grown.forEach((finding) =>
      console.error(`${finding.file}:${finding.line}  shadcn/${finding.check}\n  ${finding.text}`)
    );
    console.error(
      `\n${grown.length} finding(s) in files above their baseline count. Fix them; the baseline only shrinks.`
    );
    process.exitCode = 1;
    return;
  }
  if (update) {
    writeFileSync(baselinePath, `${JSON.stringify(sorted(current), null, 2)}\n`);
    console.log(`Baseline written: ${findings.length} known finding(s).`);
    return;
  }
  if (shrunk.length) {
    console.log(`Fixed since the baseline, run with --update to lock it in:\n${shrunk.join("\n")}`);
  }
  console.log(`v4 design lint passes: ${findings.length} known finding(s) in the baseline.`);
};

run();
