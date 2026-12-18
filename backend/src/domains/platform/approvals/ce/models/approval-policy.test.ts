import { RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicy, TCreateApprovalPolicyInput } from "./approval-policy";
import { ApproverIdentity } from "./approver-identity";
import { BypassReason } from "./bypass-reason";
import { ApproverType, EnforcementLevel } from "./enums";
import { PolicyStep } from "./policy-step";

const user = (id: string) => ({ type: ApproverType.User, id });
const group = (id: string) => ({ type: ApproverType.Group, id });

const createInput = (overrides: Partial<TCreateApprovalPolicyInput> = {}): TCreateApprovalPolicyInput => ({
  projectId: "project-1",
  organizationId: "org-1",
  type: "pam-access",
  name: "Prod access",
  conditions: [{ accountPaths: ["/prod"] }],
  constraints: { accessDuration: { min: "1m", max: "1h" } },
  steps: [{ name: null, requiredApprovals: 1, notifyApprovers: true, approvers: [user("alice")] }],
  scopeType: null,
  scopeId: null,
  ...overrides
});

describe("ApprovalPolicy", () => {
  describe("create", () => {
    test("should store conditions and constraints in their versioned envelope with defaults", () => {
      const record = ApprovalPolicy.create(createInput()).toJSON();

      expect(record.conditions).toEqual({ version: 1, conditions: [{ accountPaths: ["/prod"] }] });
      expect(record.constraints).toEqual({ version: 1, constraints: { accessDuration: { min: "1m", max: "1h" } } });
      expect(record.enforcementLevel).toBe(EnforcementLevel.Hard);
      expect(record.bypassForMachineIdentities).toBe(false);
      expect(record.bypassers).toEqual([]);
    });

    test("should refuse a step with no approvers", () => {
      expect(() =>
        ApprovalPolicy.create(
          createInput({ steps: [{ name: null, requiredApprovals: 1, notifyApprovers: false, approvers: [] }] })
        )
      ).toThrow("Step 1 has no approvers. Add at least one approver to the step.");
    });

    test("should refuse a step that needs more approvals than it has distinct approvers", () => {
      expect(() =>
        ApprovalPolicy.create(
          createInput({
            steps: [
              { name: null, requiredApprovals: 1, notifyApprovers: false, approvers: [user("a")] },
              { name: null, requiredApprovals: 3, notifyApprovers: false, approvers: [user("a"), user("a"), user("b")] }
            ]
          })
        )
      ).toThrow(
        "Step 2 requires 3 approvals but only has 2 approvers. Add approvers to the step or lower its required approvals."
      );
    });

    test("should save steps that can't complete when the caller skips the check", () => {
      const steps = [{ name: null, requiredApprovals: 2, notifyApprovers: false, approvers: [user("a"), user("a")] }];

      const created = ApprovalPolicy.create(createInput({ steps }), { skipCompletionCheck: true });
      created.changeSteps([{ ...steps[0], approvers: [] }], { skipCompletionCheck: true });

      expect(created.steps.map((step) => step.approvers)).toEqual([[]]);
    });

    test("should not count a step that names a group", () => {
      const policy = ApprovalPolicy.create(
        createInput({ steps: [{ name: null, requiredApprovals: 5, notifyApprovers: false, approvers: [group("g")] }] })
      );

      expect(policy.hasApprovers()).toBe(true);
    });
  });

  describe("resolveExpiry", () => {
    const now = new Date("2026-12-17T10:00:00Z");

    test("should add the requested duration to now", () => {
      const policy = ApprovalPolicy.create(createInput({ maxRequestTtl: "2h" }));

      expect(policy.resolveExpiry("1h", now)).toEqual(new Date("2026-12-17T11:00:00Z"));
    });

    test("should refuse a duration past the policy's maximum", () => {
      const policy = ApprovalPolicy.create(createInput({ maxRequestTtl: "1h" }));

      expect(() => policy.resolveExpiry("2h", now)).toThrow(RuleViolationError);
      expect(() => policy.resolveExpiry("2h", now)).toThrow("Expiration time exceeds the maximum allowed TTL of 1h");
    });

    test("should leave a request without a duration unbounded", () => {
      expect(ApprovalPolicy.create(createInput()).resolveExpiry(null, now)).toBeUndefined();
    });
  });

  describe("allowsBypassBy", () => {
    const member = ApproverIdentity.of("dave", ["oncall"]);

    test("should never allow a bypass under hard enforcement", () => {
      const policy = ApprovalPolicy.create(createInput({ bypassers: [user("dave")] }));

      expect(policy.allowsBypassBy(member)).toBe(false);
    });

    test("should allow anyone under soft enforcement with an empty bypass list", () => {
      const policy = ApprovalPolicy.create(createInput({ enforcementLevel: EnforcementLevel.Soft }));

      expect(policy.allowsBypassBy(member)).toBe(true);
    });

    test("should allow only named bypassers, groups included, when the list is set", () => {
      const policy = ApprovalPolicy.create(
        createInput({ enforcementLevel: EnforcementLevel.Soft, bypassers: [group("oncall")] })
      );

      expect(policy.allowsBypassBy(member)).toBe(true);
      expect(policy.allowsBypassBy(ApproverIdentity.of("erin", []))).toBe(false);
    });
  });

  describe("changes", () => {
    test("should re-check steps when they change", () => {
      const policy = ApprovalPolicy.create(createInput());

      expect(() =>
        policy.changeSteps([{ name: null, requiredApprovals: 2, notifyApprovers: false, approvers: [user("a")] }])
      ).toThrow(RuleViolationError);
    });

    test("should tell whether it changed since a read", () => {
      const policy = ApprovalPolicy.create(createInput());

      expect(policy.isUnchangedSince(new Date(policy.updatedAt))).toBe(true);
      expect(policy.isUnchangedSince(new Date(0))).toBe(false);
    });
  });
});

describe("PolicyStep.shortfall", () => {
  test("should report no shortfall when approvers can reach the requirement", () => {
    expect(PolicyStep.shortfall({ requiredApprovals: 2, approverCount: 2 })).toBeNull();
  });
});

describe("BypassReason", () => {
  test("should trim and require ten characters", () => {
    expect(BypassReason.parse("  production is down  ").value).toBe("production is down");
    expect(() => BypassReason.parse("   too short ")).toThrow(
      "A bypass reason of at least 10 characters is required to bypass approvals"
    );
  });
});
