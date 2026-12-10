import { readFileSync } from "node:fs";
import path from "node:path";
import { scanSource } from "./check-v4.ts";
const root = "/Users/dimitrisstaratzis/Dev/infisical-original/infisical/frontend";
for (const file of process.argv.slice(2)) {
  const start = Date.now();
  const findings = scanSource(file, readFileSync(path.join(root, file), "utf8"));
  console.log(file, `${Date.now() - start}ms`, findings.length);
}
