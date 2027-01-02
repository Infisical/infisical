import { IacRunStatus } from "@app/domains/domains";

import { aggregateCommitStatus, planCommentMarker, renderPlanComment, TIacReportedRun } from "./iac-github-report";

const run = (overrides: Partial<TIacReportedRun> = {}): TIacReportedRun => ({
  stackName: "network",
  status: IacRunStatus.PlannedAndFinished,
  changes: { add: 1, change: 0, destroy: 0 },
  runUrl: "https://app.example.com/runs/1",
  plannedResources: { resources: [{ address: "aws_vpc.main", actions: ["create"] }], omitted: 0, needsApply: true },
  ...overrides
});

describe("aggregateCommitStatus", () => {
  test("stays pending until every stack has ended", () => {
    const status = aggregateCommitStatus([run(), run({ status: IacRunStatus.Planning, changes: null })]);
    expect(status).toEqual({ state: "pending", description: "1 of 2 stacks finished" });
  });

  test("fails when any stack failed", () => {
    const status = aggregateCommitStatus([run(), run({ status: IacRunStatus.Errored, changes: null })]);
    expect(status).toEqual({ state: "failure", description: "1 of 2 stacks failed" });
  });

  test("sums the changes of every stack", () => {
    const status = aggregateCommitStatus([run(), run({ changes: { add: 2, change: 3, destroy: 4 } })]);
    expect(status).toEqual({ state: "success", description: "2 stacks: 3 to add, 3 to change, 4 to destroy" });
  });

  test("describes a single stack by its own run", () => {
    expect(aggregateCommitStatus([run()])).toEqual({
      state: "success",
      description: "Plan finished: 1 to add, 0 to change, 0 to destroy"
    });
  });
});

describe("renderPlanComment", () => {
  const render = (runs: TIacReportedRun[]) => renderPlanComment({ projectId: "p1", commitSha: "a".repeat(40), runs });

  test("starts with the project's marker", () => {
    expect(render([run()]).startsWith(planCommentMarker("p1"))).toBe(true);
  });

  test("lists each resource by the action planned for it", () => {
    const body = render([
      run({
        plannedResources: {
          resources: [
            { address: "aws_vpc.main", actions: ["create"] },
            { address: "aws_db_instance.main", actions: ["delete", "create"] },
            { address: "aws_s3_bucket.logs", actions: ["update"] },
            { address: "aws_iam_role.old", actions: ["delete"] }
          ],
          omitted: 0,
          needsApply: true
        }
      })
    ]);
    expect(body).toContain(
      "+ aws_vpc.main\n-/+ aws_db_instance.main (replace)\n! aws_s3_bucket.logs\n- aws_iam_role.old"
    );
  });

  test("offers to plan again only once a run has ended", () => {
    expect(render([run()])).toContain("[Plan again](https://app.example.com/runs/1?planAgain=true)");
    expect(render([run({ status: IacRunStatus.Planning, changes: null, plannedResources: null })])).not.toContain(
      "Plan again"
    );
  });

  test("counts the resources it leaves out", () => {
    const resources = Array.from({ length: 60 }, (_, index) => ({
      address: `null_resource.r${index}`,
      actions: ["create"]
    }));
    const body = render([run({ plannedResources: { resources, omitted: 5, needsApply: true } })]);
    expect(body).toContain("65 resources");
    expect(body).toContain("and 15 more");
    expect(body).not.toContain("null_resource.r50");
  });

  test("keeps an address from breaking out of its code block", () => {
    const body = render([
      run({
        plannedResources: {
          resources: [{ address: "a```\n# injected", actions: ["create"] }],
          omitted: 0,
          needsApply: true
        }
      })
    ]);
    expect(body).toContain("+ a    # injected");
  });

  test("leaves resource lists out rather than exceed GitHub's comment limit", () => {
    const resources = Array.from({ length: 50 }, (_, index) => ({
      address: `null_resource.${"x".repeat(200)}${index}`,
      actions: ["create"]
    }));
    const runs = Array.from({ length: 20 }, (_, index) =>
      run({ stackName: `stack-${index}`, plannedResources: { resources, omitted: 0, needsApply: true } })
    );
    const body = render(runs);
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("| `stack-19` |");
  });

  test("leaves stacks out rather than exceed GitHub's comment limit", () => {
    const runs = Array.from({ length: 400 }, (_, index) =>
      run({
        stackName: `stack-${String(index).padStart(3, "0")}`,
        runUrl: `https://app.example.com/${"r".repeat(150)}`
      })
    );
    const body = render(runs);
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("| `stack-000` |");
    expect(body).toMatch(/and \d+ more stacks in Infisical/);
  });

  test("says nothing was planned when no stack ran the commit", () => {
    const body = render([]);
    expect(body.startsWith(planCommentMarker("p1"))).toBe(true);
    expect(body).toContain("nothing was planned");
    expect(body).not.toContain("| Stack |");
  });

  test("says a plan has no changes only when nothing is left to apply", () => {
    const zero = { add: 0, change: 0, destroy: 0 };
    const moved = { resources: [{ address: "aws_vpc.main", actions: ["no-op"] }], omitted: 0, needsApply: true };
    const empty = { resources: [], omitted: 0, needsApply: false };

    expect(render([run({ changes: zero, plannedResources: empty })])).toContain("No changes");
    expect(render([run({ changes: zero, plannedResources: moved })])).not.toContain("No changes");
  });
});
