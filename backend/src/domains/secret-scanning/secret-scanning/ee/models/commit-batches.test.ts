import { CommitBatchPlanner } from "./commit-batches";
import { TScanResumePoint } from "./scan";

const planBatches = (commits: string[], batchSize: number, resumePoint: TScanResumePoint | null = null) => {
  const planner = new CommitBatchPlanner(batchSize, resumePoint);
  commits.forEach((commit) => planner.addCommit(commit));
  return planner.plan();
};

const resumeAfter = ({ lastCommit, prefixDigest }: { lastCommit: string; prefixDigest: string }): TScanResumePoint => ({
  lastScannedCommit: lastCommit,
  lastScannedCommitDigest: prefixDigest
});

// The commits a batch reads out of `git log`, which lists newest first.
const commitsOf = (commits: string[], { skip, maxCount }: { skip: number; maxCount: number }) =>
  [...commits].reverse().slice(skip, skip + maxCount);

describe("CommitBatchPlanner.plan", () => {
  test("should cover every commit once when the last batch is short", () => {
    // Setup
    const commits = ["a", "b", "c", "d", "e"];

    // Action
    const { batches, totalCommits } = planBatches(commits, 2);

    // Assert
    expect(totalCommits).toBe(5);
    expect(batches.map((batch) => commitsOf(commits, batch))).toEqual([["b", "a"], ["d", "c"], ["e"]]);
    expect(batches.map(({ lastCommit }) => lastCommit)).toEqual(["b", "d", "e"]);
  });

  test("should keep the digests recorded by scans already running, and skip blank lines", () => {
    // Setup
    const [a, b, c] = ["a", "b", "c"].map((char) => char.repeat(40));

    // Action
    const { totalCommits, batches } = planBatches([`${a}  `, "", "   ", b, `\t${c}`], 2);

    // Assert
    expect(totalCommits).toBe(3);
    expect(batches).toEqual([
      {
        skip: 1,
        maxCount: 2,
        lastCommit: b,
        prefixDigest: "e2b0cbb905bf82cef8a0f8631833a87f311d2f70ab28c4387ee0e7f3a009bfda"
      },
      {
        skip: 0,
        maxCount: 1,
        lastCommit: c,
        prefixDigest: "038219af9763a296d77d3ae0306233c432a0ea046f1079e0259c080cec663bbf"
      }
    ]);
  });

  test("should have no batches when there are no commits", () => {
    expect(planBatches([], 2)).toMatchObject({ totalCommits: 0, batches: [], resumed: false });
  });

  test("should continue after the resume point when the history is unchanged", () => {
    // Setup
    const commits = ["a", "b", "c", "d"];
    const first = planBatches(commits, 2);
    expect(first.batches).toHaveLength(2);

    // Action
    const next = planBatches(commits, 2, resumeAfter(first.batches[0]));

    // Assert
    expect(next.batches).toEqual(first.batches.slice(1));
    expect(next.resumed).toBe(true);
    expect(next.restartReason).toBeUndefined();
  });

  test("should start over when a commit lands ahead of the resume point", () => {
    // Setup
    const [firstBatch] = planBatches(["a", "b", "c", "d"], 2).batches;

    // Action
    const next = planBatches(["a", "x", "y", "b", "c", "d"], 2, resumeAfter(firstBatch));

    // Assert
    expect(next.resumed).toBe(false);
    expect(next.batches.reduce((sum, { maxCount }) => sum + maxCount, 0)).toBe(6);
    expect(next.restartReason).toBe("history before the resume point changed");
  });

  test("should start over when the resume point is no longer in the repository", () => {
    // Action
    const next = planBatches(["a", "b"], 1, { lastScannedCommit: "gone", lastScannedCommitDigest: "digest" });

    // Assert
    expect(next.resumed).toBe(false);
    expect(next.batches).toHaveLength(2);
    expect(next.restartReason).toBe("resume point is no longer in the repository");
  });

  test("should start over when a resume point has no digest", () => {
    expect(planBatches(["a", "b"], 1, { lastScannedCommit: "a", lastScannedCommitDigest: "" }).resumed).toBe(false);
  });

  test("should land on the same boundaries when the batch size changed between runs", () => {
    // Setup
    const commits = ["a", "b", "c", "d", "e", "f"];
    const [first] = planBatches(commits, 2).batches;

    // Action
    const next = planBatches(commits, 3, resumeAfter(first));

    // Assert
    expect(next.resumed).toBe(true);
    expect(next.batches).toEqual(planBatches(commits, 3).batches);
  });
});
