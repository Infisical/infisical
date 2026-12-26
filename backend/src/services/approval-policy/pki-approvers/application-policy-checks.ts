import { Knex } from "knex";

import { ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  ApprovalPolicyScope,
  ApproverType,
  optOut,
  TActionOutcome,
  TApprovalPolicyView,
  TApprovalRequestView,
  TApprovalScope,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { approverKey, TApproverEntry } from "../approval-policy-fns";
import {
  ApproverAccessFallback,
  approverAccessFilterFactory,
  resourceMembershipScope,
  TApproverAccessFilterDep
} from "../approver-access-filter";
import { PKI_APPROVER_RULES, resolveApprovingPeople, TPkiApprovingPeopleDeps } from "./application-approver-checks";
import { buildCertificateActionNotification } from "./certificate-action-notification";
import {
  buildCertificateApprovalPlanGate,
  buildPkiApprovalPolicyCap,
  CERTIFICATE_ACTIONS,
  findPeopleWhoCanApprove,
  isCertificateActionRequestUndecidable,
  TCertificateActionPolicyType
} from "./certificate-action-policy-fns";
import { buildPkiReviewTelemetryEvent } from "./pki-decision-notification";

export type TApplicationApproverChecksDep = TPkiApprovingPeopleDeps &
  TApproverAccessFilterDep & {
    orgDAL: Pick<TOrgDALFactory, "primaryNode">;
    groupDAL: Pick<TGroupDALFactory, "find">;
    licenseService: Pick<TLicenseService, "getPlan">;
  };

type TApplicationProfilePolicy = {
  isActive?: boolean | null;
  conditions: { conditions: { profileNames: string[] }[] };
  steps: { approvers: TApproverEntry[] }[];
};

type TApplicationProfileInputs = { profileName: string; applicationId: string };

export type TMatchedApplicationPolicy<P extends TApplicationProfilePolicy> = Omit<P, "steps"> & {
  steps: (P["steps"][number] & { approverCount: number })[];
};

// A request keeps the approvers it was raised with, so once too few can still approve, only replacing it unblocks the
// action. One application at a time so we don't burst the primary's small pool. `db` is the primary, or the tx of a
// caller holding the requests' locks (so we don't grab a second connection while the first waits).
const findUndecidableCertificateActionRequestIds = async (
  deps: TPkiApprovingPeopleDeps,
  policyType: TCertificateActionPolicyType,
  requests: TApprovalRequestView[],
  db: Knex
) => {
  const byApplication = new Map<string, TApprovalRequestView[]>();
  requests.forEach((request) => {
    if (!request.scopeId) return;
    byApplication.set(request.scopeId, [...(byApplication.get(request.scopeId) ?? []), request]);
  });

  const undecidable = new Set<string>();
  for (const [applicationId, entries] of byApplication) {
    const approvers = new Map(
      entries.flatMap(({ steps }) => steps.flatMap((step) => step.approvers.map((a) => [approverKey(a), a])))
    );
    // eslint-disable-next-line no-await-in-loop
    const people = await resolveApprovingPeople(
      deps,
      PKI_APPROVER_RULES[policyType],
      { projectId: entries[0].projectId, applicationId },
      [...approvers.values()],
      db
    );
    entries.forEach((request) => {
      if (isCertificateActionRequestUndecidable(request, people)) {
        undecidable.add(request.id);
      }
    });
  }
  return undecidable;
};

export type TCertificateActionRequestChecks = {
  findUndecidableRequestIds(
    policyType: TCertificateActionPolicyType,
    requests: TApprovalRequestView[],
    db: Knex
  ): Promise<Set<string>>;
};

export const certificateActionRequestChecksFactory = (
  deps: TPkiApprovingPeopleDeps
): TCertificateActionRequestChecks => ({
  findUndecidableRequestIds: (policyType, requests, db) =>
    findUndecidableCertificateActionRequestIds(deps, policyType, requests, db)
});

export const certificateActionApprovalType = (
  deps: TApplicationApproverChecksDep,
  policyType: TCertificateActionPolicyType,
  { applicationScope, runAfterCommit }: { applicationScope: TApprovalScope } & Pick<TActionOutcome, "runAfterCommit">
): TApprovalType => {
  const { membershipDAL, userDAL, groupDAL, orgDAL, licenseService } = deps;
  const approverRule = PKI_APPROVER_RULES[policyType];

  return {
    type: policyType,
    // Requests of every Application can be listed at the project, but a policy belongs to one Application.
    scopes: [ApprovalPolicyScope.Project, applicationScope],

    policy: {
      requiredScope: ApprovalPolicyScope.PkiApplication,
      // A missing policy sends the caller down the direct path, so a replica that hasn't seen a new policy would skip
      // approval. The primary has every policy the moment it's saved. Steps come back holding only the approvers who
      // can approve now, so the request's saved approvers are live ones, and each step carries how many people can
      // approve it, so the caller refuses a step that could never pass.
      match: async (reads, projectId, rawInputs) => {
        const inputs = rawInputs as TApplicationProfileInputs;
        const policies = await reads.listPolicies(
          { type: policyType, projectId, scopeType: ApprovalPolicyScope.PkiApplication, scopeId: inputs.applicationId },
          { readFrom: ReadFrom.Primary }
        );

        const policy = policies.find(
          (p) =>
            p.isActive &&
            (p.conditions.conditions as TApplicationProfilePolicy["conditions"]["conditions"]).some((c) =>
              c.profileNames.includes(inputs.profileName)
            )
        );
        if (!policy) return null;

        const people = await resolveApprovingPeople(
          deps,
          approverRule,
          { projectId, applicationId: inputs.applicationId },
          policy.steps.flatMap((step) => step.approvers),
          orgDAL.primaryNode()
        );
        const matched: TApprovalPolicyView = {
          ...policy,
          steps: policy.steps.map((step) => ({
            ...step,
            approvers: step.approvers.filter((approver) => people.has(approverKey(approver))),
            approverCount: findPeopleWhoCanApprove(step.approvers, people).size
          }))
        };
        return matched;
      },
      validate: () => ({ valid: true }),
      assertPlanAllows: buildCertificateApprovalPlanGate(licenseService),
      assertWithinLimit: buildPkiApprovalPolicyCap({ licenseService, orgDAL })
    },

    approvers: {
      filterActiveApprovers: approverAccessFilterFactory(deps, (target) =>
        target.scopeId
          ? {
              scope: resourceMembershipScope(target, ResourceType.CertificateApplication, target.scopeId),
              isApprovingRole: approverRule.isApprovingApplicationRole
            }
          : ApproverAccessFallback.Nobody
      ),
      refusals: {
        noAccess:
          "You can't review this request because you no longer have a role in its Application that can approve requests.",
        groupLostAccess:
          "You can't review this request because the group that names you as an approver no longer has a role in its Application that can approve requests."
      },
      selfApproval: "allow",
      describeIneligible: async ({ projectId, scopeId, ineligible }) => {
        const userIds = ineligible.filter((entry) => entry.type === ApproverType.User).map((entry) => entry.id);
        const groupIds = ineligible.filter((entry) => entry.type === ApproverType.Group).map((entry) => entry.id);
        // Approver IDs come from the caller, so only those with a membership in this Application (in any role) are
        // looked up and named; any other ID is returned as sent, or the refusal would name another organization's users
        // and groups. Names follow the approver picker's order (name, username, email).
        const applicationMemberships = await membershipDAL.find(
          {
            scope: RESOURCE_SCOPE,
            scopeProjectId: projectId,
            scopeResourceType: ResourceType.CertificateApplication,
            scopeResourceId: scopeId
          },
          { tx: orgDAL.primaryNode() }
        );
        const memberUserIds = userIds.filter((id) => applicationMemberships.some((m) => m.actorUserId === id));
        const memberGroupIds = groupIds.filter((id) => applicationMemberships.some((m) => m.actorGroupId === id));
        const [users, groups] = await Promise.all([
          memberUserIds.length ? userDAL.find({ $in: { id: memberUserIds } }) : [],
          memberGroupIds.length ? groupDAL.find({ $in: { id: memberGroupIds } }) : []
        ]);
        const userLabels = new Map(
          users.map((user) => [
            user.id,
            [user.firstName, user.lastName].filter((part) => part?.trim()).join(" ") || user.username || user.email
          ])
        );
        const groupLabels = new Map(groups.map((group) => [group.id, group.name]));
        const parts = [
          ...(userIds.length ? [`users ${userIds.map((id) => userLabels.get(id) || id).join(", ")}`] : []),
          ...(groupIds.length ? [`groups ${groupIds.map((id) => groupLabels.get(id) || id).join(", ")}`] : [])
        ];
        return `${CERTIFICATE_ACTIONS[policyType].label} approvers need an Admin or Operator role in the Application, so they can approve requests. These approvers are Auditors or aren't in the Application: ${parts.join("; ")}.`;
      }
    },

    decision: {
      assertRequestValid: optOut("The certificate service checks the certificate again when the approved action runs"),
      findBlockedRequestIds: (requests) =>
        findUndecidableCertificateActionRequestIds(deps, policyType, requests, orgDAL.primaryNode())
    },

    outcome: { kind: "action", runAfterCommit },

    messages: {
      notification: buildCertificateActionNotification(policyType),
      telemetry: buildPkiReviewTelemetryEvent
    }
  };
};
