import RE2 from "re2";

import { toCommitScanMatch, TScanMatch, TSecretMatch } from "./scan-match";

export type TPatchCommit = {
  sha: string;
  authorName: string;
  authorEmail: string;
  date: string;
  message: string;
};

export const replaceNonChangesWithNewlines = (patch: string) => {
  return patch
    .split("\n")
    .map((line) => {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return line.substring(1);
      }

      return "";
    })
    .join("\n");
};

const HunkHeaderRegex = new RE2(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);

/**
 * Maps a line of `patch`, numbered from 1 as the scanner numbers the lines of `replaceNonChangesWithNewlines(patch)`,
 * to the line it is on in the new file. The patch must be scanned exactly as it is, with nothing added before it.
 */
export const convertPatchLineToFileLineNumber = (patch: string, patchLineNumber: number) => {
  const lines = patch.split("\n");
  let currentPatchLine = 0;
  let currentNewLine = 0;

  for (const line of lines) {
    currentPatchLine += 1;

    const hunkHeaderMatch = HunkHeaderRegex.match(line);
    if (hunkHeaderMatch) {
      currentNewLine = parseInt(hunkHeaderMatch[1], 10);
    } else {
      if (currentPatchLine === patchLineNumber) return currentNewLine;

      const isInNewFile = (line.startsWith("+") && !line.startsWith("+++")) || line.startsWith(" ");
      if (isInNewFile) currentNewLine += 1;
    }
  }

  return currentNewLine;
};

// Places a match in a commit's patch on the lines of the file the commit changed. `linkTo` is the provider's page for a
// line of that file.
export const toPatchScanMatch = ({
  match,
  patch,
  commit,
  filename,
  linkTo
}: {
  match: TSecretMatch;
  patch: string;
  commit: TPatchCommit;
  filename: string;
  linkTo: (startLine: number) => string;
}): TScanMatch => {
  const startLine = convertPatchLineToFileLineNumber(patch, match.StartLine);
  const endLine =
    match.StartLine === match.EndLine ? startLine : convertPatchLineToFileLineNumber(patch, match.EndLine);

  return toCommitScanMatch({
    ...match,
    StartLine: startLine,
    EndLine: endLine,
    File: filename,
    Commit: commit.sha,
    Author: commit.authorName,
    Email: commit.authorEmail,
    Message: commit.message,
    Date: commit.date,
    Attributes: { ...match.Attributes, url: linkTo(startLine) }
  });
};
