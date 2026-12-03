import { execFileSync } from "node:child_process";

export const runGit = (args: string[]) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 20
  }).trim();

export const hasGitRef = (ref: string) => {
  try {
    runGit(["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
};

export const isStableVersion = (tag: string) => /^v\d+\.\d+\.\d+$/.test(tag);

export const compareVersions = (a: string, b: string) => {
  const aParts = a.replace(/^v/, "").split(".").map(Number);
  const bParts = b.replace(/^v/, "").split(".").map(Number);

  for (let i = 0; i < 3; i += 1) {
    if (aParts[i] !== bParts[i]) {
      return aParts[i] - bParts[i];
    }
  }

  return 0;
};

export const getStableTags = () =>
  runGit(["tag", "--list", "v*"])
    .split("\n")
    .map((tag) => tag.trim())
    .filter(Boolean)
    .filter(isStableVersion)
    .sort(compareVersions);

const isAncestor = (ancestor: string, ref: string) => {
  try {
    runGit(["merge-base", "--is-ancestor", ancestor, ref]);
    return true;
  } catch {
    return false;
  }
};

// The newest stable tag below this one that already has upgrade impact data and is part of this
// tag's history. A release whose data was never generated is passed over, so the next release's
// range covers its changes too. A release on another line is passed over as well: a change
// backported to it leaves an identical fragment in both tags, which a diff between them would not
// report, and the note would be missing from this line.
export const getPreviousReleasedTag = (tag: string, releasedVersions: ReadonlySet<string>) => {
  const stableTags = getStableTags();
  const index = stableTags.indexOf(tag);

  return (
    stableTags
      .slice(0, Math.max(index, 0))
      .reverse()
      .find((candidate) => releasedVersions.has(candidate) && isAncestor(candidate, tag)) ?? null
  );
};

export const getTagDate = (tag: string) => runGit(["log", "-1", "--format=%cI", tag]);

const getChangedFiles = (from: string, to: string) =>
  // Without --no-renames git can pair a new fragment with one the last release deleted and call it
  // a rename, which hides the add.
  runGit(["diff", "--name-status", "--no-renames", from, to])
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([status, file]) => Boolean(status) && Boolean(file))
    .map(([status, file]) => ({ status, file }));

const getFilesWithStatus = (fromTag: string | null, toTag: string, wantedStatus: "A" | "M") =>
  fromTag
    ? getChangedFiles(fromTag, toTag)
        .filter(({ status }) => status === wantedStatus)
        .map(({ file }) => file)
    : [];

export const getAddedFiles = (fromTag: string | null, toTag: string) => getFilesWithStatus(fromTag, toTag, "A");

export const getModifiedFiles = (fromTag: string | null, toTag: string) => getFilesWithStatus(fromTag, toTag, "M");

export const getFileAtRef = (ref: string, file: string) => runGit(["show", `${ref}:${file}`]);

export const getFilesAtRef = (ref: string, dir: string) =>
  runGit(["ls-tree", "-r", "--name-only", "--full-tree", ref, dir]).split("\n").filter(Boolean);

// Whether the commit that last added the file on the checked-out branch is part of the ref's history.
export const isFileAddedWithin = (ref: string, file: string) => {
  const sha = runGit(["log", "-1", "--no-renames", "--diff-filter=A", "--format=%H", "--", `:(top)${file}`]);

  return Boolean(sha) && isAncestor(sha, ref);
};

export type AddingCommit = { sha: string; subject: string };

export const getAddingCommit = (fromTag: string, toTag: string, file: string): AddingCommit | null => {
  const lines = runGit([
    "log",
    // Stay on the release line so a merge-commit PR resolves to the merge (its subject has the PR
    // number), not the author's branch commit.
    "--first-parent",
    "--no-renames",
    "--diff-filter=A",
    "--pretty=format:%H%x09%s",
    `${fromTag}..${toTag}`,
    "--",
    // Paths are repo-root relative, but git reads pathspecs from the cwd.
    `:(top)${file}`
  ])
    .split("\n")
    .filter(Boolean);
  const oldest = lines[lines.length - 1];

  if (!oldest) {
    return null;
  }

  const [sha, ...subjectParts] = oldest.split("\t");
  return { sha, subject: subjectParts.join("\t") };
};
