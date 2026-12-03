import { BadRequestError } from "@app/lib/errors";
import {
  getLinearIssue,
  getLinearIssueHistory,
  LinearGraphqlError,
  listLinearStatuses,
  TLinearHistoryEntry,
  TLinearIssue,
  TLinearUser
} from "@app/services/app-connection/linear";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

import { TAutoApprovalContext } from "../auto-approval-types";
import { LINEAR_SUBMITTED_ISSUE_SUBJECT, LinearIssueConstraint } from "./linear-auto-approval-constants";
import { LINEAR_AUTO_APPROVAL_PROVIDER, parseLinearIssue, TLinearIssueFacts } from "./linear-auto-approval-provider";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/services/app-connection/linear", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/app-connection/linear")>()),
  getLinearIssue: vi.fn(),
  getLinearIssueHistory: vi.fn(),
  listLinearStatuses: vi.fn()
}));

const conn = { credentials: { apiKey: "lin_api_x", workspaceUrlKey: "acme" } } as Parameters<
  typeof parseLinearIssue
>[1];

const ctx: TAutoApprovalContext = { requester: { email: "dev@acme.com" } };

const facts = (overrides: Partial<TLinearIssueFacts> = {}): TLinearIssueFacts => ({
  issueId: "uuid-1",
  identifier: "ENG-123",
  status: "Approved",
  statusId: "state-approved",
  statusNames: { "state-approved": "Approved (ENG)", "state-done": "Done (ENG)" },
  teamKey: "ENG",
  labels: ["prod-access"],
  createdAt: null,
  assignee: null,
  statusSetter: null,
  ...overrides
});

const subject = LINEAR_AUTO_APPROVAL_PROVIDER.subjects[LINEAR_SUBMITTED_ISSUE_SUBJECT];
const { constraints } = subject;
const check = (
  constraint: LinearIssueConstraint,
  issue: TLinearIssueFacts,
  values: string[] = [],
  checkCtx: TAutoApprovalContext = ctx
) => constraints[constraint].test(issue, values, checkCtx);

describe("parseLinearIssue", () => {
  test("accepts an issue ID in any case", () => {
    expect(parseLinearIssue("ENG-123", conn)).toBe("ENG-123");
    expect(parseLinearIssue("  eng-123 ", conn)).toBe("ENG-123");
    expect(parseLinearIssue("OPS2-9", conn)).toBe("OPS2-9");
  });

  test("reads the ID from links to the issue in the connection's workspace", () => {
    expect(parseLinearIssue("https://linear.app/acme/issue/ENG-123/rotate-the-db-key", conn)).toBe("ENG-123");
    expect(parseLinearIssue("https://linear.app/ACME/issue/eng-7", conn)).toBe("ENG-7");
    expect(parseLinearIssue("linear.app/acme/issue/ENG-8/title", conn)).toBe("ENG-8");
  });

  test("skips the workspace check for connections that didn't store one", () => {
    expect(parseLinearIssue("https://linear.app/other/issue/ENG-1", { credentials: { apiKey: "x" } } as never)).toBe(
      "ENG-1"
    );
  });

  test("rejects links to another workspace or site", () => {
    expect(() => parseLinearIssue("https://linear.app/evil/issue/ENG-123", conn)).toThrow(
      /Linear workspace evil, but this Linear connection is for acme/
    );
    expect(() => parseLinearIssue("https://evil.app/acme/issue/ENG-123", conn)).toThrow(/isn't on linear\.app/);
    expect(() => parseLinearIssue("http://linear.app/acme/issue/ENG-123", conn)).toThrow(/isn't on linear\.app/);
  });

  test("rejects values that are not an issue", () => {
    [
      "",
      "ENG",
      "ENG-0",
      "123",
      "https://linear.app/acme/project/ENG-123",
      "https://linear.app/acme/issue/",
      "https://linear.app/acme"
    ].forEach((value) => expect(() => parseLinearIssue(value, conn)).toThrow(BadRequestError));
  });

  test("builds the issue link from the connection's workspace", () => {
    expect(subject.input?.getUrl?.("ENG-123", conn as never)).toBe("https://linear.app/acme/issue/ENG-123");
  });
});

describe("Linear issue checks", () => {
  test("status matches the stored status IDs, so a renamed status doesn't match", () => {
    expect(check(LinearIssueConstraint.Status, facts(), ["state-approved", "state-done"]).pass).toBe(true);
    expect(
      check(LinearIssueConstraint.Status, facts({ status: "Approved", statusId: "state-review" }), [
        "state-approved",
        "state-done"
      ])
    ).toEqual({ pass: false, reason: "status isn't Approved (ENG) or Done (ENG)" });
    expect(check(LinearIssueConstraint.Status, facts({ statusId: null }), ["state-gone"]).reason).toBe(
      "status isn't state-gone"
    );
    expect(subject.constraints[LinearIssueConstraint.Status].describeValues?.(facts(), ["state-done"])).toEqual([
      "Done (ENG)"
    ]);
  });

  test("team matches any listed value, ignoring case", () => {
    expect(check(LinearIssueConstraint.Team, facts({ teamKey: "eng" }), ["ENG"]).pass).toBe(true);
    expect(check(LinearIssueConstraint.Team, facts({ teamKey: "OPS" }), ["ENG"]).reason).toBe("team isn't ENG");
  });

  test("the status setter check needs a status check in the same rule", () => {
    expect(subject.constraints[LinearIssueConstraint.StatusSetBy].requires).toEqual([
      expect.objectContaining({ constraint: LinearIssueConstraint.Status, name: "status" })
    ]);
  });

  test("label check passes when any label matches", () => {
    expect(check(LinearIssueConstraint.Label, facts({ labels: [] }), ["oncall"]).reason).toBe(
      "doesn't have label oncall"
    );
    expect(check(LinearIssueConstraint.Label, facts({ labels: ["Bug", "OnCall"] }), ["oncall"]).pass).toBe(true);
  });

  test("assignee check fails closed when it was not fetched", () => {
    expect(check(LinearIssueConstraint.AssignedToRequester, facts()).pass).toBe(false);
  });

  test("status setter check passes only for a listed person, ignoring case", () => {
    const setBy = (email: string | null, reason: string | null = null) => facts({ statusSetter: { email, reason } });
    expect(check(LinearIssueConstraint.StatusSetBy, setBy("lead@acme.com"), ["Lead@acme.com"]).pass).toBe(true);
    expect(check(LinearIssueConstraint.StatusSetBy, setBy("dev2@acme.com"), ["lead@acme.com", "cto@acme.com"])).toEqual(
      { pass: false, reason: "status wasn't set by lead@acme.com or cto@acme.com" }
    );
    expect(check(LinearIssueConstraint.StatusSetBy, setBy(null, "ENG-123 was reassigned"), ["x@acme.com"]).reason).toBe(
      "ENG-123 was reassigned"
    );
    expect(check(LinearIssueConstraint.StatusSetBy, facts(), ["x@acme.com"]).pass).toBe(false);
  });
});

describe("Linear issue creation time checks", () => {
  const changeCtx: TAutoApprovalContext = { ...ctx, changeRequestedAt: new Date("2026-01-01T10:00:00.000Z") };
  const createdAt = (created: string | null) => facts({ createdAt: created });

  test("created after the change passes only for an issue created later", () => {
    expect(
      check(LinearIssueConstraint.CreatedAfterChange, createdAt("2026-01-01T10:30:00.000+0000"), [], changeCtx)
    ).toEqual({ pass: true });
    expect(
      check(LinearIssueConstraint.CreatedAfterChange, createdAt("2026-01-01T09:00:00.000+0000"), [], changeCtx)
    ).toEqual({
      pass: false,
      reason:
        "ENG-123 was created before the secret change (issue created 2026-01-01 09:00 UTC, change requested 2026-01-01 10:00 UTC)"
    });
  });

  test("created before the change passes only for an issue created earlier", () => {
    expect(
      check(LinearIssueConstraint.CreatedBeforeChange, createdAt("2026-01-01T11:00:00.000+0100"), [], changeCtx).pass
    ).toBe(false);
    expect(
      check(LinearIssueConstraint.CreatedBeforeChange, createdAt("2026-01-01T10:30:00.000+0100"), [], changeCtx)
    ).toEqual({ pass: true });
    expect(
      check(LinearIssueConstraint.CreatedBeforeChange, createdAt("2026-01-01T12:00:00.000+0000"), [], changeCtx).reason
    ).toBe(
      "ENG-123 was created after the secret change (issue created 2026-01-01 12:00 UTC, change requested 2026-01-01 10:00 UTC)"
    );
  });

  test("an issue created at the same moment as the change passes neither check", () => {
    const sameTime = createdAt("2026-01-01T10:00:00.000+0000");
    expect(check(LinearIssueConstraint.CreatedAfterChange, sameTime, [], changeCtx).pass).toBe(false);
    expect(check(LinearIssueConstraint.CreatedBeforeChange, sameTime, [], changeCtx).reason).toBe(
      "ENG-123 was created at the same time as the secret change (issue created 2026-01-01 10:00 UTC, change requested 2026-01-01 10:00 UTC)"
    );
  });

  test("fails closed when either time is missing or unreadable", () => {
    [LinearIssueConstraint.CreatedAfterChange, LinearIssueConstraint.CreatedBeforeChange].forEach((constraint) => {
      expect(check(constraint, createdAt(null), [], changeCtx)).toEqual({
        pass: false,
        reason: "Linear didn't say when ENG-123 was created"
      });
      expect(check(constraint, createdAt("not a date"), [], changeCtx).reason).toBe(
        "Linear didn't say when ENG-123 was created"
      );
      expect(check(constraint, createdAt("2026-01-01T09:00:00.000+0000"))).toEqual({
        pass: false,
        reason: "Couldn't tell when the secret change was requested"
      });
    });
  });

  test("are offered only to secret change policies", () => {
    expect(constraints[LinearIssueConstraint.CreatedAfterChange].policyTypes).toEqual([
      ApprovalPolicyType.SecretChange
    ]);
    expect(constraints[LinearIssueConstraint.CreatedBeforeChange].policyTypes).toEqual([
      ApprovalPolicyType.SecretChange
    ]);
  });
});

describe("resolving a Linear issue", () => {
  const issue = (assignee: TLinearUser | null = null): TLinearIssue => ({
    id: "uuid-1",
    identifier: "ENG-123",
    state: { id: "approved", name: "Approved", type: "started" },
    team: { key: "ENG", name: "Engineering" },
    labels: { nodes: [{ name: "prod-access" }] },
    createdAt: "2026-01-01T09:00:00.000Z",
    assignee
  });

  const resolveIssue = (constraintIds: string[]) =>
    subject.resolve(
      conn as never,
      "ENG-123",
      ctx,
      Object.fromEntries(constraintIds.map((constraintId) => [constraintId, []])),
      {} as Parameters<typeof subject.resolve>[4]
    ) as Promise<TLinearIssueFacts>;

  beforeEach(() => {
    vi.mocked(getLinearIssue).mockReset().mockResolvedValue(issue());
    vi.mocked(getLinearIssueHistory).mockReset();
    vi.mocked(listLinearStatuses).mockReset();
  });

  test("keeps the facts the checks read", async () => {
    expect(await resolveIssue([LinearIssueConstraint.Team])).toEqual({
      issueId: "uuid-1",
      identifier: "ENG-123",
      status: "Approved",
      statusId: "approved",
      statusNames: {},
      teamKey: "ENG",
      labels: ["prod-access"],
      createdAt: "2026-01-01T09:00:00.000Z",
      assignee: null,
      statusSetter: null
    });
    expect(getLinearIssueHistory).not.toHaveBeenCalled();
    expect(listLinearStatuses).not.toHaveBeenCalled();
  });

  test("reads the names of the statuses the rules pick", async () => {
    vi.mocked(listLinearStatuses).mockResolvedValue([
      { id: "state-approved", name: "Approved", team: { key: "ENG" } },
      { id: "state-done", name: "Done", team: null }
    ]);
    const resolved = (await subject.resolve(
      conn as never,
      "ENG-123",
      ctx,
      { [LinearIssueConstraint.Status]: ["state-approved", "state-done"] },
      {} as Parameters<typeof subject.resolve>[4]
    )) as TLinearIssueFacts;
    expect(resolved.statusNames).toEqual({
      "state-approved": "Approved (ENG)",
      "state-done": "Done"
    });
    expect(listLinearStatuses).toHaveBeenCalledWith(conn, { ids: ["state-approved", "state-done"] }, undefined);

    vi.mocked(listLinearStatuses).mockRejectedValue(new Error("boom"));
    const fallback = (await subject.resolve(
      conn as never,
      "ENG-123",
      ctx,
      { [LinearIssueConstraint.Status]: ["state-approved"] },
      {} as Parameters<typeof subject.resolve>[4]
    )) as TLinearIssueFacts;
    expect(fallback.statusNames).toEqual({});
  });

  test("matches the assignee only by a visible email address", async () => {
    const assigneeOf = async (assignee: TLinearUser | null) => {
      vi.mocked(getLinearIssue).mockResolvedValue(issue(assignee));
      return (await resolveIssue([LinearIssueConstraint.AssignedToRequester])).assignee;
    };

    expect(await assigneeOf({ email: "DEV@acme.com" })).toEqual({ matchesRequester: true, reason: null });
    expect((await assigneeOf({ email: null }))?.reason).toBe(
      "Linear doesn't share the email address of ENG-123's assignee"
    );
    expect((await assigneeOf({ email: "ops@acme.com" }))?.reason).toBe("ENG-123 isn't assigned to the requester");
    expect((await assigneeOf(null))?.reason).toBe("ENG-123 isn't assigned to anyone");
  });

  test("explains issues that can't be read", async () => {
    vi.mocked(getLinearIssue).mockRejectedValue(new LinearGraphqlError({ message: "Entity not found: Issue" }));
    await expect(resolveIssue([])).rejects.toThrow(
      "Linear issue ENG-123 doesn't exist, or the Linear connection can't see it"
    );

    vi.mocked(getLinearIssue).mockRejectedValue(
      new LinearGraphqlError({ message: "Could not find referenced Issue.", extensions: { code: "INPUT_ERROR" } })
    );
    await expect(resolveIssue([])).rejects.toThrow(
      "Linear issue ENG-123 doesn't exist, or the Linear connection can't see it"
    );

    vi.mocked(getLinearIssue).mockRejectedValue(
      new LinearGraphqlError({ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } })
    );
    await expect(resolveIssue([])).rejects.toThrow(
      "Couldn't read Linear issue ENG-123: Linear rejected the connection's API key"
    );

    vi.mocked(getLinearIssue).mockRejectedValue(
      new LinearGraphqlError({ message: "stack trace", extensions: { code: "INTERNAL_SERVER_ERROR" } })
    );
    await expect(resolveIssue([])).rejects.toThrow(
      "Couldn't read Linear issue ENG-123: Linear returned an error (INTERNAL_SERVER_ERROR)"
    );
  });

  test("rejects issues in the trash or archived", async () => {
    vi.mocked(getLinearIssue).mockResolvedValue({ ...issue(), trashed: true });
    await expect(resolveIssue([])).rejects.toThrow("Linear issue ENG-123 is in the trash");

    vi.mocked(getLinearIssue).mockResolvedValue({ ...issue(), archivedAt: "2026-11-01T00:00:00Z" });
    await expect(resolveIssue([])).rejects.toThrow("Linear issue ENG-123 is archived");
  });

  test("identifies an issue by Linear's id, which survives a move to another team", async () => {
    vi.mocked(getLinearIssue).mockResolvedValue({ ...issue(), identifier: "OPS-9" });
    expect(subject.getStableId?.(await resolveIssue([]))).toBe("uuid-1");
  });

  describe("who set the status", () => {
    const lead = { id: "u-lead", email: "Lead@acme.com" };
    const dev = { id: "u-dev", email: "dev@acme.com" };
    const moved = (actor: TLinearUser | null, at: number, extra: Partial<TLinearHistoryEntry> = {}) => ({
      id: `h${at}`,
      createdAt: `2026-01-0${at}T00:00:00Z`,
      actor,
      fromStateId: "todo",
      toStateId: "approved",
      ...extra
    });
    const reassigned = (at: number) => ({
      id: `h${at}`,
      createdAt: `2026-01-0${at}T00:00:00Z`,
      actor: dev,
      fromAssigneeId: "u-other",
      toAssigneeId: "u-dev"
    });
    const setterOf = async (entries: TLinearHistoryEntry[], complete = true, creator: TLinearUser | null = null) => {
      vi.mocked(getLinearIssue).mockResolvedValue({ ...issue(), creator });
      vi.mocked(getLinearIssueHistory).mockResolvedValue({ entries, complete });
      return (await resolveIssue([LinearIssueConstraint.StatusSetBy])).statusSetter;
    };

    test("reads the person behind the latest status change", async () => {
      expect(await setterOf([moved(lead, 3), moved(dev, 1)])).toEqual({ email: "lead@acme.com", reason: null });
      expect(getLinearIssueHistory).toHaveBeenCalledWith(conn, "uuid-1", undefined);
    });

    test("ignores entries that don't change the status", async () => {
      expect(
        await setterOf([{ id: "c", actor: dev, fromStateId: "approved", toStateId: "approved" }, moved(lead, 2)])
      ).toEqual({ email: "lead@acme.com", reason: null });
    });

    test("refuses a status the requester set", async () => {
      expect((await setterOf([moved(dev, 2), moved(lead, 1)]))?.reason).toBe(
        "ENG-123's status was set by the requester"
      );
    });

    test("refuses a status an automation set", async () => {
      expect((await setterOf([moved(null, 2, { botActor: { name: "GitHub" } })]))?.reason).toBe(
        "ENG-123's status was set by GitHub, not a person"
      );
    });

    test("refuses an issue reassigned after its status was set", async () => {
      expect((await setterOf([reassigned(3), moved(lead, 2)]))?.reason).toBe(
        "ENG-123 was reassigned after its status was set"
      );
      expect(await setterOf([moved(lead, 3), reassigned(2)])).toEqual({ email: "lead@acme.com", reason: null });
    });

    test("refuses an issue with no recorded status change, even one a listed person created", async () => {
      expect((await setterOf([], true, lead))?.reason).toBe("Linear has no record of anyone changing ENG-123's status");
      expect((await setterOf([reassigned(2)], false, lead))?.reason).toBe(
        "Couldn't find who set the status of ENG-123 in its recent history"
      );
    });

    test("refuses edits by others after the status was set, but not the setter's own", async () => {
      const edited = (actor: TLinearUser, at: number, extra: Partial<TLinearHistoryEntry>) => ({
        id: `e${at}`,
        createdAt: `2026-01-0${at}T00:00:00Z`,
        actor,
        ...extra
      });
      expect(
        (
          await setterOf([
            edited(dev, 4, { updatedDescription: true }),
            edited(dev, 3, { addedLabelIds: ["l1"] }),
            moved(lead, 2)
          ])
        )?.reason
      ).toBe("Someone other than whoever set ENG-123's status changed its description, labels afterward");
      expect((await setterOf([edited(dev, 3, { fromTitle: "a", toTitle: "b" }), moved(lead, 2)]))?.reason).toContain(
        "changed its title afterward"
      );
      expect(
        (await setterOf([edited(dev, 3, { fromTeamId: "t1", toTeamId: "t2" }), moved(lead, 2)]))?.reason
      ).toContain("changed its team afterward");
      expect(await setterOf([edited(lead, 3, { updatedDescription: true }), moved(lead, 2)])).toEqual({
        email: "lead@acme.com",
        reason: null
      });
      expect(await setterOf([moved(lead, 3), edited(dev, 2, { updatedDescription: true })])).toEqual({
        email: "lead@acme.com",
        reason: null
      });
    });

    test("refuses description edits by others grouped into an entry credited to the setter", async () => {
      expect(
        (
          await setterOf([
            moved(lead, 2, { updatedDescription: true, descriptionUpdatedBy: [{ id: "u-lead" }, { id: "u-dev" }] })
          ])
        )?.reason
      ).toContain("changed its description afterward");
      expect(
        (
          await setterOf([
            {
              id: "e3",
              createdAt: "2026-01-03T00:00:00Z",
              actor: lead,
              updatedDescription: true,
              descriptionUpdatedBy: [{ id: "u-dev" }]
            },
            moved(lead, 2)
          ])
        )?.reason
      ).toContain("changed its description afterward");
      expect(
        await setterOf([moved(lead, 2, { updatedDescription: true, descriptionUpdatedBy: [{ id: "u-lead" }] })])
      ).toEqual({ email: "lead@acme.com", reason: null });
    });

    test("refuses a status change that doesn't match the status the checks read", async () => {
      expect((await setterOf([moved(lead, 3, { fromStateId: "approved", toStateId: "rejected" })]))?.reason).toBe(
        "ENG-123's status changed while Infisical was checking it. Submit the request again."
      );
    });

    test("refuses a setter whose email Linear hides", async () => {
      expect((await setterOf([moved({ id: "u" }, 2)]))?.reason).toBe(
        "Linear doesn't share the email address of whoever set ENG-123's status"
      );
    });

    test("fails closed when the history can't be read", async () => {
      vi.mocked(getLinearIssueHistory).mockRejectedValue(
        new LinearGraphqlError({ message: "x", extensions: { code: "RATELIMITED" } })
      );
      expect((await resolveIssue([LinearIssueConstraint.StatusSetBy])).statusSetter?.reason).toBe(
        "Couldn't read the history of ENG-123: Linear is rate limiting the connection's API key"
      );
    });
  });
});
