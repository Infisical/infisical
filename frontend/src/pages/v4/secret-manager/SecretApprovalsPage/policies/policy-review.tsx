import type { ReactNode } from "react";

import { EnforcementLevel, PolicyType } from "@app/hooks/api/policies/enums";

import { NoExpiry } from "../../../components/no-expiry";
import { ReviewSection } from "../../OverviewPage/secrets/flows/secret-rotation/fields";
import type { TApprovalPolicyFormSchema } from "./policy-form.schema";
import { POLICY_TYPE_LABELS } from "./policy.utils";

type Row = [string, ReactNode];

const names = (entries: { id?: string; username?: string; name?: string }[]) =>
  entries.map((entry) => entry.name ?? entry.username ?? entry.id).join(", ");

const onOff = (on?: boolean) => (on ? "On" : "Off");

const approverRows = (values: TApprovalPolicyFormSchema): Row[] => {
  if (values.policyType === PolicyType.ChangePolicy)
    return [
      ["Approvers", names([...values.userApprovers, ...values.groupApprovers])],
      ["Min. approvals", values.approvals]
    ];
  if (values.isDelegated) return [["Approval workflow", "External approval system"]];
  return (values.sequenceApprovers ?? []).map((step, index) => [
    `Step ${index + 1}`,
    `${names([...step.user, ...step.group])} (min. ${step.approvals})`
  ]);
};

const settingRows = (values: TApprovalPolicyFormSchema, isAutoApprovalOn: boolean): Row[] => {
  const isChange = values.policyType === PolicyType.ChangePolicy;
  const isSoft = values.enforcementLevel === EnforcementLevel.Soft;
  const rows: Row[] = [];
  if (!isChange)
    rows.push(
      ["Max time period", values.maxTimePeriod || <NoExpiry />],
      ["Request expiration", values.requestExpirationTime || <NoExpiry />]
    );
  if (!isChange && values.isDelegated) return rows;
  rows.push(["Self approvals", onOff(values.allowedSelfApprovals)]);
  if (isChange)
    rows.push(
      ["Require approval for imported secrets", onOff(values.enforceOnSecretImports)],
      ["Bypass approval for machine identities", onOff(values.bypassForMachineIdentities)]
    );
  rows.push(["Bypass approvals", onOff(isSoft)]);
  if (isSoft)
    rows.push([
      "Bypassers",
      names([...values.userBypassers, ...values.groupBypassers]) || "Not selected"
    ]);
  if (isChange) rows.push(["Auto-approval", onOff(isAutoApprovalOn)]);
  return rows;
};

export const PolicyReview = ({
  values,
  isAutoApprovalOn
}: {
  values: TApprovalPolicyFormSchema;
  isAutoApprovalOn: boolean;
}) => (
  <>
    <ReviewSection
      label="Scope"
      items={[
        ["Policy type", POLICY_TYPE_LABELS[values.policyType]],
        ["Name", values.name],
        ["Environments", values.environments.map((env) => env.name).join(", ")],
        ["Secret path", values.secretPath]
      ]}
    />
    <ReviewSection label="Approvers" items={approverRows(values)} />
    <ReviewSection label="Settings" items={settingRows(values, isAutoApprovalOn)} />
  </>
);
