import { crypto } from "@app/lib/crypto";

import { TScanResumePoint } from "./scan";

export type TCommitBatch = {
  /** Commits to skip in `git log`'s newest-first order before this batch begins. */
  skip: number;
  maxCount: number;
  /** The batch's newest commit, recorded as the scan's resume point once the batch completes. */
  lastCommit: string;
  /** Digest of every commit up to and including `lastCommit`, recorded beside it. */
  prefixDigest: string;
};

export type TCommitBatchPlan = {
  totalCommits: number;
  batches: TCommitBatch[];
  resumed: boolean;
  // Set when there was a resume point and it can't be used, so the whole history is scanned again.
  restartReason?: string;
};

type TBatchBoundary = { index: number; commit: string; prefixDigest: string };

/**
 * Splits a repository's history into batches, fed one commit at a time so the list is never held in memory.
 *
 * Batches are aligned on absolute position in the oldest-first ordering rather than on wherever the
 * previous run stopped, so a resumed scan lands on the same boundaries as an uninterrupted one even
 * if the batch size changed between runs. Overlap that alignment causes is harmless: a location
 * already saved is left as it is, so rescanning a commit changes nothing.
 */
export class CommitBatchPlanner {
  private readonly boundaries: TBatchBoundary[] = [];

  // Hashes every commit so far, so the same history always gives the same digest. If the history A -> B -> C becomes
  // A -> B -> D -> C, the digest at C no longer matches, which means there is an unscanned commit before it.
  private readonly prefix = crypto.nativeCrypto.createHash("sha256");

  private totalCommits = 0;

  private newestCommit = "";

  private resumeIndex = -1;

  private resumePrefixDigest = "";

  constructor(
    private readonly batchSize: number,
    private readonly resumePoint: TScanResumePoint | null
  ) {}

  // Oldest first, as `git rev-list` prints them: the output can hold blank lines.
  addCommit(line: string) {
    const commit = line.trim();
    if (!commit) return;

    const index = this.totalCommits;
    this.totalCommits += 1;
    this.newestCommit = commit;
    this.prefix.update(commit);

    if (commit === this.resumePoint?.lastScannedCommit) {
      this.resumeIndex = index;
      this.resumePrefixDigest = this.prefixDigest();
    }
    if ((index + 1) % this.batchSize === 0) {
      this.boundaries.push({ index, commit, prefixDigest: this.prefixDigest() });
    }
  }

  plan(): TCommitBatchPlan {
    const boundaries = this.closedBoundaries();

    const prefixChanged =
      this.resumeIndex >= 0 && this.resumePrefixDigest !== this.resumePoint?.lastScannedCommitDigest;
    const resumableIndex = prefixChanged ? -1 : this.resumeIndex;

    const batches = boundaries
      .map(({ index, commit, prefixDigest }, position) => ({
        index,
        batch: {
          skip: this.totalCommits - 1 - index,
          maxCount: index - position * this.batchSize + 1,
          lastCommit: commit,
          prefixDigest
        }
      }))
      .filter(({ index }) => index > resumableIndex)
      .map(({ batch }) => batch);

    return {
      totalCommits: this.totalCommits,
      batches,
      resumed: resumableIndex >= 0,
      restartReason: this.restartReason({ resumableIndex, prefixChanged })
    };
  }

  // Two ways a resume point stops meaning anything: a rewritten history (force push, or a rebase
  // landing between runs) takes the commit out of the repository entirely, or a newly reachable ref
  // puts commits ahead of it that this scan has never looked at. Either way the repository is
  // re-walked from the start rather than resumed past commits nobody scanned.
  private restartReason({ resumableIndex, prefixChanged }: { resumableIndex: number; prefixChanged: boolean }) {
    if (!this.resumePoint || resumableIndex >= 0) return undefined;
    return prefixChanged ? "history before the resume point changed" : "resume point is no longer in the repository";
  }

  // The last batch ends at the newest commit, wherever it falls.
  private closedBoundaries(): TBatchBoundary[] {
    const lastIndex = this.totalCommits - 1;
    if (!this.totalCommits || this.boundaries[this.boundaries.length - 1]?.index === lastIndex) return this.boundaries;
    return [...this.boundaries, { index: lastIndex, commit: this.newestCommit, prefixDigest: this.prefixDigest() }];
  }

  private prefixDigest(): string {
    return this.prefix.copy().digest("hex");
  }
}
