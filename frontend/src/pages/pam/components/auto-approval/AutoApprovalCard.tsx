import { Dispatch, SetStateAction } from "react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@app/components/v3";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/hooks/api/approvalPolicies";

import { AutoApprovalBuilder } from "./AutoApprovalBuilder";
import { TAutoApprovalDraft, TRequesterCheckOptions } from "./autoApprovalDraft";

type Props = {
  policyType: ApprovalPolicyType;
  scope: ApprovalPolicyScope;
  scopeId: string;
  draft: TAutoApprovalDraft;
  onChange: Dispatch<SetStateAction<TAutoApprovalDraft>>;
  showErrors: boolean;
  hasApprovers: boolean;
  requesterOptions: TRequesterCheckOptions;
};

export const AutoApprovalCard = ({
  policyType,
  scope,
  scopeId,
  draft,
  onChange,
  showErrors,
  hasApprovers,
  requesterOptions
}: Props) => (
  <Card>
    <CardHeader className="border-b">
      <CardTitle className="text-base">Auto-Approval</CardTitle>
      <CardDescription>
        Requests that pass a rule are approved automatically if the account&apos;s template allows
        auto-approval. Other requests wait for the approvers below.
      </CardDescription>
    </CardHeader>
    <CardContent>
      <AutoApprovalBuilder
        source={{ kind: "approval-policy", policyType, scope, scopeId }}
        draft={draft}
        onChange={onChange}
        showErrors={showErrors}
        requesterOptions={requesterOptions}
        fieldsDescription="Optional fields on the access request form, such as a Jira ticket. Rules check what requesters enter."
        emptyRulesText="No rules added. Every request waits for the approvers below."
        noApproversWarning={
          hasApprovers
            ? undefined
            : "This folder has no approvers. Access requests that don't pass an auto-approval rule are rejected immediately."
        }
      />
    </CardContent>
  </Card>
);
