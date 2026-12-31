import { chunkArray } from "@app/lib/fn/array";

import {
  TGitHubOversizedFile,
  TGitHubRealtimeScanDetails
} from "../../models/providers/github/github-secret-scanning-types";
import { judgePullRequestScan } from "../../models/providers/github/pull-request-check";
import { TScannedLocation } from "../../models/scan-match";
import { GitRepositoryScanFindingDetailsSchema } from "../../models/secret-scanning-schemas";
import { COMMIT_MAX_LISTED_FILES, MISSING_PATCH_MAX_FILE_BYTES } from "./constants";

const MISSING_PATCH_MAX_FILE_MB = MISSING_PATCH_MAX_FILE_BYTES / 1024 / 1024;
const CHECK_RUN_MAX_LISTED_OVERSIZED_FILES = 10;
// GitHub rejects a check run update carrying more than 50 annotations; more are sent as further updates.
const CHECK_RUN_ANNOTATIONS_PER_REQUEST = 50;
const CHECK_RUN_MAX_ANNOTATIONS = 500;
const CHECK_RUN_MAX_SUMMARY_FINDINGS = 50;
// GitHub rejects a check run update whose summary is longer than this, which would leave the check running.
const CHECK_RUN_MAX_SUMMARY_LENGTH = 65_535;

type TCheckRunFinding = Pick<TScannedLocation, "id" | "status" | "rule" | "details">;

export type TCheckRunResult = {
  conclusion: "success" | "failure" | "neutral" | "cancelled" | "timed_out";
  title: string;
  summary: string;
  findings?: TCheckRunFinding[];
  oversizedFiles?: TGitHubOversizedFile[];
  offerSkipActions?: boolean;
};

const NOTHING_SCANNED: TGitHubRealtimeScanDetails = {
  scannedCommitCount: 0,
  totalCommitCount: 0,
  oversizedFiles: [],
  truncatedCommitShas: []
};

const FindingLocationSchema = GitRepositoryScanFindingDetailsSchema.pick({
  file: true,
  startLine: true,
  endLine: true,
  commit: true,
  description: true,
  link: true
});

const getFindingLocations = (findings: TCheckRunFinding[]) =>
  findings.flatMap((finding) => {
    const details = FindingLocationSchema.safeParse(finding.details);
    return details.success ? [{ rule: finding.rule, ...details.data }] : [];
  });

const toCheckRunAnnotations = (findings: TCheckRunFinding[]) =>
  getFindingLocations(findings).map(({ rule, file, startLine, endLine, commit, description }) => ({
    path: file,
    start_line: startLine,
    end_line: endLine,
    annotation_level: "failure" as const,
    title: `Secret detected: ${rule}`,
    message: `${description.replace(/\.+$/, "")}. Found in commit ${commit.slice(0, 7)}.`
  }));

const toOversizedFileAnnotations = (oversizedFiles: TGitHubOversizedFile[]) =>
  oversizedFiles.map(({ commitSha, filename }) => ({
    path: filename,
    start_line: 1,
    end_line: 1,
    annotation_level: "warning" as const,
    title: "File not scanned for secrets",
    message: `This file is larger than ${MISSING_PATCH_MAX_FILE_MB} MB and its change in commit ${commitSha.slice(0, 7)} is too large for GitHub to include, so Infisical didn't scan it. Check it for secrets before merging.`
  }));

const escapeMarkdownTableCell = (value: string) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

// GitHub splits table cells on "|" even inside a link, so it is encoded along with the characters that end a link.
const toMarkdownUrl = (url: string) =>
  url.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\|/g, "%7C");

const toStatusLabel = (status: string) =>
  status
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

const getOversizedFilesNote = (oversizedFiles: TGitHubOversizedFile[]) => {
  if (!oversizedFiles.length) return "";

  const listed = oversizedFiles
    .slice(0, CHECK_RUN_MAX_LISTED_OVERSIZED_FILES)
    .map(({ commitSha, filename }) => `${commitSha.slice(0, 7)} ${filename.replace(/\r?\n/g, " ")}`);
  const unlistedCount = oversizedFiles.length - listed.length;

  return [
    `Infisical didn't scan ${oversizedFiles.length} file(s) larger than ${MISSING_PATCH_MAX_FILE_MB} MB whose changes are too large for GitHub to include. Check them for secrets before merging:`,
    `\`\`\`\n${listed.join("\n")}\n\`\`\``,
    unlistedCount ? `${unlistedCount} more file(s) were not scanned.` : ""
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const renderCompletedCheckRun = ({
  findings,
  details = NOTHING_SCANNED,
  findingsUrl
}: {
  findings: TCheckRunFinding[];
  details?: TGitHubRealtimeScanDetails;
  findingsUrl?: string;
}): TCheckRunResult => {
  const { totalCommitCount, skippedMergeCommitCount, oversizedFiles, truncatedCommitShas } = details;
  const { conclusion, failingFindings, secretCount, skippedSecretCount, coverage, isSkipOffered } =
    judgePullRequestScan({ findings, details });
  const outcome = { conclusion, offerSkipActions: isSkipOffered, oversizedFiles };

  const mergeCommitNote = skippedMergeCommitCount
    ? `Skipped ${skippedMergeCommitCount} merge commit(s), as this data source is set not to scan merge commits.`
    : "";
  const truncationNote = [
    coverage.hasUnlistedCommits
      ? `This pull request has ${totalCommitCount} commits, and GitHub lists only the first ${coverage.listedCommitCount}, so later commits were not scanned.`
      : "",
    truncatedCommitShas.length
      ? `${truncatedCommitShas.length} commit(s) change more than ${COMMIT_MAX_LISTED_FILES.toLocaleString("en-US")} files, more than GitHub lists. Infisical scanned the first ${COMMIT_MAX_LISTED_FILES.toLocaleString("en-US")} files of each: ${truncatedCommitShas.map((sha) => sha.slice(0, 7)).join(", ")}.`
      : "",
    getOversizedFilesNote(oversizedFiles)
  ]
    .filter(Boolean)
    .join("\n\n");
  const truncationAlert = coverage.isComplete
    ? ""
    : `> [!WARNING]\n${truncationNote
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n")}`;

  if (!failingFindings.length && skippedSecretCount) {
    return {
      ...outcome,
      title: `${skippedSecretCount} secret(s) skipped`,
      summary: [
        `Found ${skippedSecretCount} secret(s) in the commits of this pull request, all marked as false positives or ignored in Infisical.`,
        mergeCommitNote,
        truncationAlert
      ]
        .filter(Boolean)
        .join("\n\n")
    };
  }

  if (!failingFindings.length) {
    if (!coverage.isComplete) {
      return {
        ...outcome,
        title: oversizedFiles.length
          ? `No secrets found, ${oversizedFiles.length} file(s) not scanned`
          : "Scan incomplete",
        summary: ["No secrets found in the scanned commits.", mergeCommitNote, truncationAlert]
          .filter(Boolean)
          .join("\n\n")
      };
    }

    return {
      ...outcome,
      title: "No secrets found",
      summary: ["No secrets found in the commits of this pull request.", mergeCommitNote].filter(Boolean).join("\n\n")
    };
  }

  const intro = [
    `Found ${secretCount} secret(s) in the commits of this pull request. Rotate each secret, then remove it from the pull request's history.`,
    "If the findings are false positives or safe to ignore, use Skip: False positive or Skip: Ignore above to mark them in Infisical and re-run this check. To stop a value from being reported anywhere, add it to the allowlist in your Infisical secret scanning configuration.",
    skippedSecretCount
      ? `${skippedSecretCount} more secret(s) were marked as false positives or ignored in Infisical.`
      : "",
    mergeCommitNote,
    truncationAlert
  ]
    .filter(Boolean)
    .join("\n\n");

  const tableHeader = ["| Infisical ID | Status | Secret | Commit | File | |", "| --- | --- | --- | --- | --- | --- |"];
  const getShownNote = (shownCount: number) => `Showing ${shownCount} of ${failingFindings.length} findings.`;
  // Reserves room for the note at its longest, since the shown count never has more digits than the total.
  let remainingLength =
    CHECK_RUN_MAX_SUMMARY_LENGTH -
    [intro, tableHeader.join("\n"), getShownNote(failingFindings.length)].join("\n\n").length;

  const toRows = (withLinks: boolean) =>
    failingFindings.slice(0, CHECK_RUN_MAX_SUMMARY_FINDINGS).flatMap((finding) => {
      const location = FindingLocationSchema.safeParse(finding.details);
      if (!location.success) return [];

      const { file, startLine, commit, link } = location.data;
      const shortId = finding.id.slice(0, 8);

      const cells = [
        withLinks && findingsUrl ? `[${shortId}](${toMarkdownUrl(findingsUrl)})` : shortId,
        toStatusLabel(finding.status),
        escapeMarkdownTableCell(finding.rule),
        commit.slice(0, 7),
        escapeMarkdownTableCell(`${file}:${startLine}`),
        withLinks && link ? `[View secret](${toMarkdownUrl(link)})` : ""
      ];

      return [`\n| ${cells.join(" | ")} |`];
    });

  // Listing every finding matters more than the links, so all rows lose their links before any row is left out.
  const linkedRows = toRows(true);
  const candidateRows = linkedRows.join("").length <= remainingLength ? linkedRows : toRows(false);

  const rows: string[] = [];
  for (const row of candidateRows) {
    if (row.length > remainingLength) break;
    rows.push(row);
    remainingLength -= row.length;
  }

  const summary = [
    intro,
    tableHeader.join("\n") + rows.join(""),
    rows.length < failingFindings.length ? getShownNote(rows.length) : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    ...outcome,
    title: `${secretCount} secret(s) found`,
    summary,
    findings: failingFindings
  };
};

// A scan that could not finish fails the check rather than passing it, so an outage never lets a secret through.
export const renderFailedCheckRun = ({
  reason,
  isTimedOut
}: {
  reason: string;
  isTimedOut?: boolean;
}): TCheckRunResult => ({
  conclusion: isTimedOut ? "timed_out" : "failure",
  title: "Scan failed",
  summary: `Infisical could not scan this pull request: ${reason} Re-run this check to try again.`
});

export const SCAN_CANCELLED_CHECK_RUN_RESULT: TCheckRunResult = {
  conclusion: "cancelled",
  title: "Scan cancelled",
  summary:
    "This repository is no longer part of an Infisical secret scanning data source, so the pull request was not scanned."
};

export const renderAnnotationBatches = ({ findings = [], oversizedFiles = [] }: TCheckRunResult) => {
  const findingAnnotations = toCheckRunAnnotations(findings.slice(0, CHECK_RUN_MAX_ANNOTATIONS));

  return chunkArray(
    [
      ...findingAnnotations,
      ...toOversizedFileAnnotations(oversizedFiles.slice(0, CHECK_RUN_MAX_ANNOTATIONS - findingAnnotations.length))
    ],
    CHECK_RUN_ANNOTATIONS_PER_REQUEST
  );
};
