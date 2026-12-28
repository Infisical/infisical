import { describe, expect, test } from "vitest";
import { z } from "zod";

import { CreateAcmeAccountBodySchema, CreateAcmeOrderBodySchema } from "@app/ee/services/pki-acme/pki-acme-schemas";
import { ApprovalPolicyBodySchema } from "@app/server/routes/v1/signer-routers/schemas";
import { ApproverType } from "@app/services/approval-policy/approval-policy-enums";
import { PkiApprovalPolicyStepsSchema } from "@app/services/approval-policy/pki-approvers/certificate-action-policy-schemas";
import {
  policyCustomExtensionSchema,
  policySubjectSchema
} from "@app/services/certificate-policy/certificate-policy-schemas";
import { PkiSyncCertificateIdsSchema } from "@app/services/pki-sync/pki-sync-schemas";

const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const many = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));

const identifier = (overrides: Partial<{ type: string; value: string }> = {}) => ({
  type: "dns",
  value: "example.com",
  ...overrides
});
const order = (identifiers: unknown[]) => ({ identifiers });
const account = (contact: string[]) => ({ contact });

const approver = (index: number) => ({ type: ApproverType.User, id: uuid(index) });
const pkiStep = (approverCount: number) => ({ requiredApprovals: 1, approvers: many(approverCount, approver) });
const signerStep = (overrides: Record<string, unknown> = {}) => ({
  stepNumber: 1,
  requiredApprovals: 1,
  ...overrides
});
const signerPolicy = (steps: unknown[]) => ({ steps, constraints: { maxSignings: 5 } });

const subjectRule = (values: string[]) => ({ type: "common_name", allowed: values });
const extensionRule = (values: string[]) => ({ oid: "1.2.3.4.5", allowed: values });
const values = (count: number) => many(count, (index) => `value-${index}`);

type TBoundCase = [name: string, schema: z.ZodTypeAny, input: unknown, passes: boolean];

const cases: TBoundCase[] = [
  ["ACME order with 100 identifiers", CreateAcmeOrderBodySchema, order(many(100, () => identifier())), true],
  ["ACME order with 101 identifiers", CreateAcmeOrderBodySchema, order(many(101, () => identifier())), false],
  [
    "ACME identifier value of 253 characters",
    CreateAcmeOrderBodySchema,
    order([identifier({ value: "a".repeat(253) })]),
    true
  ],
  [
    "ACME identifier value of 254 characters",
    CreateAcmeOrderBodySchema,
    order([identifier({ value: "a".repeat(254) })]),
    false
  ],
  [
    "ACME identifier type of 32 characters",
    CreateAcmeOrderBodySchema,
    order([identifier({ type: "t".repeat(32) })]),
    true
  ],
  [
    "ACME identifier type of 33 characters",
    CreateAcmeOrderBodySchema,
    order([identifier({ type: "t".repeat(33) })]),
    false
  ],
  [
    "ACME account with 10 contacts",
    CreateAcmeAccountBodySchema,
    account(many(10, (i) => `mailto:a${i}@example.com`)),
    true
  ],
  [
    "ACME account with 11 contacts",
    CreateAcmeAccountBodySchema,
    account(many(11, (i) => `mailto:a${i}@example.com`)),
    false
  ],
  ["ACME contact of 320 characters", CreateAcmeAccountBodySchema, account(["c".repeat(320)]), true],
  ["ACME contact of 321 characters", CreateAcmeAccountBodySchema, account(["c".repeat(321)]), false],
  ["policy subject rule with 100 values", policySubjectSchema, subjectRule(values(100)), true],
  ["policy subject rule with 101 values", policySubjectSchema, subjectRule(values(101)), false],
  ["policy custom extension rule with 100 values", policyCustomExtensionSchema, extensionRule(values(100)), true],
  ["policy custom extension rule with 101 values", policyCustomExtensionSchema, extensionRule(values(101)), false],
  ["PKI approval policy with 10 steps", PkiApprovalPolicyStepsSchema, many(10, () => pkiStep(1)), true],
  ["PKI approval policy with 11 steps", PkiApprovalPolicyStepsSchema, many(11, () => pkiStep(1)), false],
  ["PKI approval step with 100 approvers", PkiApprovalPolicyStepsSchema, [pkiStep(100)], true],
  ["PKI approval step with 101 approvers", PkiApprovalPolicyStepsSchema, [pkiStep(101)], false],
  ["signer approval policy with 10 steps", ApprovalPolicyBodySchema, signerPolicy(many(10, () => signerStep())), true],
  ["signer approval policy with 11 steps", ApprovalPolicyBodySchema, signerPolicy(many(11, () => signerStep())), false],
  [
    "signer approval step with 100 approver users",
    ApprovalPolicyBodySchema,
    signerPolicy([signerStep({ approverUserIds: many(100, uuid) })]),
    true
  ],
  [
    "signer approval step with 101 approver users",
    ApprovalPolicyBodySchema,
    signerPolicy([signerStep({ approverUserIds: many(101, uuid) })]),
    false
  ],
  [
    "signer approval step with 100 approver groups",
    ApprovalPolicyBodySchema,
    signerPolicy([signerStep({ approverGroupIds: many(100, uuid) })]),
    true
  ],
  [
    "signer approval step with 101 approver groups",
    ApprovalPolicyBodySchema,
    signerPolicy([signerStep({ approverGroupIds: many(101, uuid) })]),
    false
  ],
  ["PKI sync with 100 certificate ids", PkiSyncCertificateIdsSchema, many(100, uuid), true],
  ["PKI sync with 101 certificate ids", PkiSyncCertificateIdsSchema, many(101, uuid), false]
];

describe("PKI request input bounds", () => {
  test.each(cases)("%s", (_name, schema, input, passes) => {
    expect(schema.safeParse(input).success).toBe(passes);
  });
});
