import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collectFragmentRelease, removeReleasedFragmentFiles } from "./fragments.js";

const FRAGMENT = "upgrade-impact/changes/backported.yaml";
const FRAGMENT_YAML = "category: config\nimpactLevel: medium\ntitle: Backported\ndescription: D\naction: A\n";

// main: v1.0.0 -> fragment (#10) -> v1.1.0. The 1.0 line takes the same fragment as a backport
// (#11) and tags v1.0.1 first, so v1.0.1 is the newest release below v1.1.0 without being in its
// history.
describe("a fragment backported to an older release line", () => {
  const originalCwd = process.cwd();
  let repo: string;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: repo });

  const commitFragment = async (subject: string) => {
    await fs.mkdir(path.dirname(path.join(repo, FRAGMENT)), { recursive: true });
    await fs.writeFile(path.join(repo, FRAGMENT), FRAGMENT_YAML);
    git("add", "-A");
    git("commit", "--quiet", "-m", subject);
  };

  beforeAll(async () => {
    repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "upgrade-impact-backport-")));
    git("init", "--quiet", "--initial-branch", "main");
    await fs.mkdir(path.join(repo, "upgrade-impact"), { recursive: true });
    await fs.writeFile(path.join(repo, "upgrade-impact/README.md"), "tooling\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "initial");
    git("tag", "v1.0.0");

    await commitFragment("feat: change (#10)");

    git("checkout", "--quiet", "-b", "release-1.0", "v1.0.0");
    await commitFragment("feat: change, backported (#11)");
    git("tag", "v1.0.1");

    git("checkout", "--quiet", "main");
    git("commit", "--quiet", "--allow-empty", "-m", "feat: more (#12)");
    git("tag", "v1.1.0");

    process.chdir(path.join(repo, "upgrade-impact"));
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("is collected by the patch release on that line", () => {
    const release = collectFragmentRelease("v1.0.1", new Set(["v1.0.0"]));

    expect(release.previousTag).toBe("v1.0.0");
    expect(release.fragments.map(({ file, evidence }) => [file, evidence.ref])).toEqual([[FRAGMENT, "#11"]]);
  });

  it("is still collected by the next release on main, which does not contain that patch release", () => {
    const release = collectFragmentRelease("v1.1.0", new Set(["v1.0.0", "v1.0.1"]));

    expect(release.previousTag).toBe("v1.0.0");
    expect(release.fragments.map(({ file, evidence }) => [file, evidence.ref])).toEqual([[FRAGMENT, "#10"]]);
  });

  it("is deleted from main by main's release, not by the patch release", async () => {
    expect(await removeReleasedFragmentFiles(repo, "v1.0.1", "v1.0.0")).toEqual([]);
    expect(await removeReleasedFragmentFiles(repo, "v1.1.0", "v1.0.0")).toEqual([FRAGMENT]);
  });
});
