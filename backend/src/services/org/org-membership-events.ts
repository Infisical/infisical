import { Knex } from "knex";

import {
  buildGroupLinkRemovedEvents,
  buildGroupMembershipRemovedEvents,
  buildGroupRemovedEvents,
  buildOrgMembershipRemovedEvents,
  TOrgMembershipActor
} from "@app/domains/platform/access-control/ce/module";
import { TEventEmitter } from "@app/lib/knex/event-emitter";

// The definitions live in Access Control. These helpers keep legacy emitters (SCIM, group sync, org exit) on the
// shared outbox until they move into a domain and emit with eventEmitterService.within(tx).
export {
  GROUP_LINK_REMOVED_EVENT,
  GROUP_MEMBERSHIP_REMOVED_EVENT,
  GROUP_REMOVED_EVENT,
  GroupLinkRemovedPayloadSchema,
  GroupMembershipRemovedPayloadSchema,
  GroupRemovedPayloadSchema,
  ORG_ACCESS_REMOVAL_CAUSE_BY_EVENT,
  ORG_MEMBERSHIP_EVENTS,
  ORG_MEMBERSHIP_REMOVED_EVENT,
  OrgAccessRemovalCause,
  OrgMembershipEventPayloadSchema,
  OrgMembershipRemovedPayloadSchema,
  toOrgMembershipActors
} from "@app/domains/platform/access-control/ce/module";
export type { TOrgMembershipActor, TOrgMembershipEventPayload } from "@app/domains/platform/access-control/ce/module";

export const emitGroupMembershipRemoved = async (
  eventEmitter: TEventEmitter,
  input: { groupId: string; orgIds: string[]; actors: TOrgMembershipActor[] },
  tx?: Knex
) => {
  const events = buildGroupMembershipRemovedEvents(input);
  if (!events.length) return;
  await eventEmitter.emit(events, tx);
};

export const emitGroupLinkRemoved = (
  eventEmitter: TEventEmitter,
  input: { orgId: string; groupId: string; members: TOrgMembershipActor[] },
  tx?: Knex
) => eventEmitter.emit(buildGroupLinkRemovedEvents(input), tx);

export const emitGroupRemoved = (
  eventEmitter: TEventEmitter,
  input: { groupId: string; orgIds: string[]; members: TOrgMembershipActor[] },
  tx?: Knex
) => eventEmitter.emit(buildGroupRemovedEvents(input), tx);

// The group exit sweeper also emits this for an actor who may still be in the org, so consumers re-check access.
export const emitOrgMembershipRemoved = (
  eventEmitter: TEventEmitter,
  input: { orgId: string; actors: TOrgMembershipActor[] },
  tx?: Knex
) => eventEmitter.emit(buildOrgMembershipRemovedEvents(input), tx);
