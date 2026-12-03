import crypto from "node:crypto";

import { z } from "zod";

import { EventDefinition, TEventInput } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { chunkArray } from "@app/lib/fn";

// Names and payloads are frozen: events already in the outbox and the org-access reconcile consumer read them.
export const GROUP_MEMBERSHIP_REMOVED_EVENT = "com.infisical.organization.group-membership.removed.v1";
export const GROUP_LINK_REMOVED_EVENT = "com.infisical.organization.group-link.removed.v1";
export const GROUP_REMOVED_EVENT = "com.infisical.organization.group.removed.v1";
export const ORG_MEMBERSHIP_REMOVED_EVENT = "com.infisical.organization.membership.removed.v1";

export const ORG_MEMBERSHIP_EVENTS = [
  GROUP_MEMBERSHIP_REMOVED_EVENT,
  GROUP_LINK_REMOVED_EVENT,
  GROUP_REMOVED_EVENT,
  ORG_MEMBERSHIP_REMOVED_EVENT
] as const;

export enum OrgAccessRemovalCause {
  RemovedFromGroup = "removed-from-group",
  GroupUnlinkedFromOrg = "group-unlinked-from-org",
  GroupDeleted = "group-deleted",
  RemovedFromOrg = "removed-from-org"
}

export const ORG_ACCESS_REMOVAL_CAUSE_BY_EVENT: Record<(typeof ORG_MEMBERSHIP_EVENTS)[number], OrgAccessRemovalCause> =
  {
    [GROUP_MEMBERSHIP_REMOVED_EVENT]: OrgAccessRemovalCause.RemovedFromGroup,
    [GROUP_LINK_REMOVED_EVENT]: OrgAccessRemovalCause.GroupUnlinkedFromOrg,
    [GROUP_REMOVED_EVENT]: OrgAccessRemovalCause.GroupDeleted,
    [ORG_MEMBERSHIP_REMOVED_EVENT]: OrgAccessRemovalCause.RemovedFromOrg
  };

// Keeps each event well under MAX_OUTBOX_PAYLOAD_BYTES (~4 KB of org ids, ~6 KB of members). A group can be
// linked into any number of sub-orgs, so both lists need a cap.
const ORGS_PER_EVENT = 100;
const MEMBERS_PER_EVENT = 100;

const ActorSchema = z.object({
  actorType: z.enum([ActorType.USER, ActorType.IDENTITY]),
  actorId: z.string().uuid()
});
export type TOrgMembershipActor = z.infer<typeof ActorSchema>;

// Group events snapshot orgs and members at removal time, since a later removal or the delete cascade can
// wipe those rows before the consumer runs. orgIds includes the group's own org.
const GroupScopePayloadSchema = z.object({
  groupId: z.string().uuid(),
  orgIds: z.array(z.string().uuid()).max(ORGS_PER_EVENT),
  members: z.array(ActorSchema).max(MEMBERS_PER_EVENT)
});
export const GroupMembershipRemovedPayloadSchema = GroupScopePayloadSchema;
export const GroupRemovedPayloadSchema = GroupScopePayloadSchema;
export const GroupLinkRemovedPayloadSchema = z.object({
  orgId: z.string().uuid(),
  groupId: z.string().uuid(),
  members: z.array(ActorSchema).max(MEMBERS_PER_EVENT)
});
export const OrgMembershipRemovedPayloadSchema = ActorSchema.extend({ orgId: z.string().uuid() });

export const OrgMembershipEventPayloadSchema = z.union([
  GroupScopePayloadSchema,
  GroupLinkRemovedPayloadSchema,
  OrgMembershipRemovedPayloadSchema
]);
export type TOrgMembershipEventPayload = z.infer<typeof OrgMembershipEventPayloadSchema>;

// A project or resource membership removed. Nothing consumes it yet; products clean up on it as they move.
export const ScopedMembershipRemovedEvent = EventDefinition.define({
  domain: "access-control",
  entity: "membership",
  action: "removed",
  version: 1,
  data: z.object({
    membershipId: z.string().uuid(),
    scope: z.string(),
    orgId: z.string().uuid(),
    projectId: z.string(),
    resourceType: z.string().nullable(),
    resourceId: z.string().nullable(),
    actorType: z.enum([ActorType.USER, ActorType.IDENTITY, "group"]),
    actorId: z.string().uuid()
  })
});

// Users and identities that joined a group. Not frozen yet, but it is in the outbox once emitted: change it only
// additively. Pending users are left out: nothing they hold depends on the add (legacy keys go to accepted users only).
export const GroupMembershipAddedEvent = EventDefinition.define({
  domain: "access-control",
  entity: "group-membership",
  action: "added",
  version: 1,
  data: z.object({
    groupId: z.string().uuid(),
    orgId: z.string().uuid(),
    members: z.array(ActorSchema).max(MEMBERS_PER_EVENT)
  })
});

export const toOrgMembershipActors = ({
  userIds = [],
  identityIds = []
}: {
  userIds?: string[];
  identityIds?: string[];
}): TOrgMembershipActor[] => [
  ...[...new Set(userIds)].map((actorId) => ({ actorType: ActorType.USER as const, actorId })),
  ...[...new Set(identityIds)].map((actorId) => ({ actorType: ActorType.IDENTITY as const, actorId }))
];

const toEvents = (type: string, payloads: Record<string, unknown>[]): TEventInput[] =>
  payloads.map((data) => ({ id: crypto.randomUUID(), type, data }));

// An empty list is still one page, so the event still goes out.
const page = <T>(items: T[], size: number): T[][] => (items.length ? chunkArray(items, size) : [[]]);

// One event per (org page, member page) so every member gets rechecked in every org.
const pageGroupScope = (orgIds: string[], members: TOrgMembershipActor[]) =>
  page([...new Set(orgIds)], ORGS_PER_EVENT).flatMap((orgPage) =>
    page(members, MEMBERS_PER_EVENT).map((memberPage) => ({ orgIds: orgPage, members: memberPage }))
  );

export const buildGroupMembershipRemovedEvents = ({
  groupId,
  orgIds,
  actors
}: {
  groupId: string;
  orgIds: string[];
  actors: TOrgMembershipActor[];
}): TEventInput[] =>
  actors.length
    ? toEvents(
        GROUP_MEMBERSHIP_REMOVED_EVENT,
        pageGroupScope(orgIds, actors).map((scope) => ({ groupId, ...scope }))
      )
    : [];

export const buildGroupLinkRemovedEvents = ({
  orgId,
  groupId,
  members
}: {
  orgId: string;
  groupId: string;
  members: TOrgMembershipActor[];
}): TEventInput[] =>
  toEvents(
    GROUP_LINK_REMOVED_EVENT,
    page(members, MEMBERS_PER_EVENT).map((memberPage) => ({ orgId, groupId, members: memberPage }))
  );

export const buildGroupRemovedEvents = ({
  groupId,
  orgIds,
  members
}: {
  groupId: string;
  orgIds: string[];
  members: TOrgMembershipActor[];
}): TEventInput[] =>
  toEvents(
    GROUP_REMOVED_EVENT,
    pageGroupScope(orgIds, members).map((scope) => ({ groupId, ...scope }))
  );

export const buildOrgMembershipRemovedEvents = ({
  orgId,
  actors
}: {
  orgId: string;
  actors: TOrgMembershipActor[];
}): TEventInput[] =>
  toEvents(
    ORG_MEMBERSHIP_REMOVED_EVENT,
    actors.map((actor) => ({ orgId, ...actor }))
  );

export const buildGroupMembershipAddedEvents = ({
  groupId,
  orgId,
  actors
}: {
  groupId: string;
  orgId: string;
  actors: TOrgMembershipActor[];
}): TEventInput[] =>
  actors.length
    ? chunkArray(actors, MEMBERS_PER_EVENT).map((members) =>
        GroupMembershipAddedEvent.build({ groupId, orgId, members })
      )
    : [];
