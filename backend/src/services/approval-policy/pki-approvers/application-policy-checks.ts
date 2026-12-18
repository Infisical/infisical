import { Knex } from "knex";

import { ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  ApprovalAuditAction,
  ApprovalPolicyScope,
  ApproverType,
  TApprovalPolicyView,
  TApprovalRequestView,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { approverKey, TApproverEntry } from "../approval-policy-fns";
import {
  findLiveApproverEntries,
  holdsApprovingMembership,
  PKI_APPROVER_RULES,
  resolveApprovingPeople,
  TPkiApprovingPeopleDeps
} from "./application-approver-checks";
import {
  buildCertificateApprovalPlanGate,
  buildPkiApprovalPolicyCap,
  CERTIFICATE_ACTIONS,
  findPeopleWhoCanApprove,
  isCertificateActionRequestUndecidable,
  TCertificateActionPolicyType
} from "./certificate-action-policy-fns";

export type TApplicationApproverChecksDep = TPkiApprovingPeopleDeps & {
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

type TApplicationApproverChecks = Required<
  Pick<
    TApprovalType,
    | "scopeType"
    | "matchPolicy"
    | "findUndecidableRequestIds"
    | "canAccess"
    | "validateConstraints"
    | "isLiveApprover"
    | "assertCanReview"
    | "verifyPolicyActors"
    | "filterActiveApprovers"
    | "buildTelemetryEvent"
    | "beforeCreatePolicy"
    | "assertWithinPolicyLimit"
  >
>;

// A request keeps the approvers it was raised with, so once too few of them can still approve, nothing short of
// replacing it lets the action go ahead. Applications are resolved one at a time, so a list spanning many doesn't
// take a burst of connections from the primary's small pool. `db` is the primary, or the transaction of a caller
// that holds the requests' locks, so the read doesn't take a second connection while the first waits on it.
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

export const applicationApproverChecksFactory = (
  deps: TApplicationApproverChecksDep,
  policyType: TCertificateActionPolicyType
) => {
  const { membershipDAL, userDAL, groupDAL, orgDAL, licenseService } = deps;
  const approverRule = PKI_APPROVER_RULES[policyType];

  const checks: TApplicationApproverChecks = {
    scopeType: ApprovalPolicyScope.PkiApplication,

    // A missing policy sends the caller down the direct path, so a replica that hasn't seen a new policy would skip
    // approval. The primary has every policy the moment it's saved. Steps come back holding only the approvers who
    // can approve now, so the request's saved approvers are live ones, and each step carries how many people can
    // approve it, so the caller refuses a step that could never pass.
    matchPolicy: async (reads, projectId, rawInputs) => {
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

    findUndecidableRequestIds: (requests) =>
      findUndecidableCertificateActionRequestIds(deps, policyType, requests, orgDAL.primaryNode()),

    // An approved request acts on the certificate rather than leaving a standing grant behind.
    canAccess: async () => null,

    validateConstraints: () => ({ valid: true }),

    // Listing and opening a request decide what a former approver can still see, so they read the primary like the
    // decision does.
    isLiveApprover: async ({ projectId, scopeId, actor, userGroupIds }) =>
      holdsApprovingMembership(
        deps,
        approverRule,
        { projectId, applicationId: scopeId },
        { userId: actor.id, userGroupIds },
        orgDAL.primaryNode()
      ),

    // A replica that hasn't seen a member's removal or demotion would still let them decide, so the decision reads the
    // primary.
    assertCanReview: async ({ request, actor, userGroupIds, stepApprovers }) => {
      const { projectId, scopeId } = request;
      if (!scopeId) {
        throw new ForbiddenRequestError({
          message: "You can't review this request because it isn't attached to an Application."
        });
      }
      const primaryDb = orgDAL.primaryNode();
      const liveEntries = await findLiveApproverEntries(
        deps,
        approverRule,
        { projectId, applicationId: scopeId },
        stepApprovers,
        primaryDb
      );
      const namesActor = (approver: TApproverEntry) =>
        approver.type === ApproverType.User ? approver.id === actor.id : userGroupIds.has(approver.id);
      if (liveEntries.some(namesActor)) return;

      // A user entry is live whenever its user holds an approving role, so an actor who still holds one was named
      // only through groups that lost theirs.
      const stillHoldsRole = await holdsApprovingMembership(
        deps,
        approverRule,
        { projectId, applicationId: scopeId },
        { userId: actor.id, userGroupIds },
        primaryDb
      );
      throw new ForbiddenRequestError({
        message: stillHoldsRole
          ? "You can't review this request because the group that names you as an approver no longer has a role in its Application that can approve requests."
          : "You can't review this request because you no longer have a role in its Application that can approve requests."
      });
    },

    verifyPolicyActors: async ({ projectId, scopeId, approvers }) => {
      if (!scopeId || approvers.length === 0) return;
      const liveKeys = new Set(
        (
          await findLiveApproverEntries(
            deps,
            approverRule,
            { projectId, applicationId: scopeId },
            approvers,
            orgDAL.primaryNode()
          )
        ).map(approverKey)
      );
      const unable = approvers.filter((entry) => !liveKeys.has(approverKey(entry)));
      if (unable.length === 0) return;

      const userIds = unable.filter((entry) => entry.type === ApproverType.User).map((entry) => entry.id);
      const groupIds = unable.filter((entry) => entry.type === ApproverType.Group).map((entry) => entry.id);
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
      throw new BadRequestError({
        message: `${CERTIFICATE_ACTIONS[policyType].label} approvers need an Admin or Operator role in the Application, so they can approve requests. These approvers are Auditors or aren't in the Application: ${parts.join("; ")}.`
      });
    },

    // The request's approver snapshot outlives a member's removal or demotion, so only approvers who can still
    // approve are told.
    filterActiveApprovers: async (request, approvers) => {
      if (!request.scopeId) return [];
      return findLiveApproverEntries(
        deps,
        approverRule,
        { projectId: request.projectId, applicationId: request.scopeId },
        approvers,
        orgDAL.primaryNode()
      );
    },

    buildTelemetryEvent: async ({ action, request, decision }) =>
      action === ApprovalAuditAction.RequestReviewed
        ? {
            event: PostHogEventTypes.PkiApprovalRequestReviewed,
            organizationId: request.organizationId,
            properties: { decision: decision ?? "", orgId: request.organizationId, projectId: request.projectId }
          }
        : null,

    beforeCreatePolicy: buildCertificateApprovalPlanGate(licenseService),
    assertWithinPolicyLimit: buildPkiApprovalPolicyCap({ licenseService, orgDAL })
  };
  return checks;
};
