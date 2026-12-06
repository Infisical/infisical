import { Knex } from "knex";
import { z } from "zod";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  EventResultStatus,
  runEventsSerially,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { chunkArray } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import {
  GROUP_MEMBERSHIP_REMOVED_EVENT,
  GroupMembershipRemovedPayloadSchema,
  ORG_MEMBERSHIP_REMOVED_EVENT,
  OrgMembershipRemovedPayloadSchema,
  TOrgMembershipActor
} from "@app/services/org/org-membership-events";

export const ACTORS_PER_CLEANUP_TX = 10;
const CLEANUP_STATEMENT_TIMEOUT_MS = 30_000;

// A member leaving a group, and the sweeper's re-emit for an actor with leftovers in an org's projects. The sweeper
// sends the org removal because the group event needs a group, and the org-access reconcile does nothing with it
// while the actor still reaches the org.
const GROUP_EXIT_EVENTS = new Set<string>([GROUP_MEMBERSHIP_REMOVED_EVENT, ORG_MEMBERSHIP_REMOVED_EVENT]);

const GroupExitPayloadSchema = z.union([GroupMembershipRemovedPayloadSchema, OrgMembershipRemovedPayloadSchema]);
type TGroupExitPayload = z.infer<typeof GroupExitPayloadSchema>;

export type TGroupExitActors = { userIds: string[]; identityIds: string[] };

const toScope = (event: TEvent): { orgIds: string[]; actors: TOrgMembershipActor[] } => {
  if (event.type === GROUP_MEMBERSHIP_REMOVED_EVENT) {
    const { orgIds, members } = GroupMembershipRemovedPayloadSchema.parse(event.data);
    return { orgIds, actors: members };
  }
  const { orgId, ...actor } = OrgMembershipRemovedPayloadSchema.parse(event.data);
  return { orgIds: [orgId], actors: [actor] };
};

const splitActors = (actors: TOrgMembershipActor[]): TGroupExitActors => ({
  userIds: actors.filter((actor) => actor.actorType === ActorType.USER).map((actor) => actor.actorId),
  identityIds: actors.filter((actor) => actor.actorType === ActorType.IDENTITY).map((actor) => actor.actorId)
});

export type TOrgAccessLockDeps = {
  orgDAL: Pick<TOrgDALFactory, "findById" | "transaction" | "primaryNode">;
  membershipService: Pick<TMembershipService, "within">;
};

// Runs work in a short transaction that first takes the actors' org-access locks, the ones every group or project add
// takes, so a re-add commits before the work's live check or waits for it. The org is read on the primary: one the
// replica hasn't seen would otherwise mark the event delivered with nothing done.
export const withOrgAccessLocks = async <T>(
  { orgDAL, membershipService }: TOrgAccessLockDeps,
  { orgId, actorIds }: { orgId: string; actorIds: string[] },
  work: (tx: Knex) => Promise<T>
): Promise<T | undefined> => {
  const org = await orgDAL.findById(orgId, orgDAL.primaryNode());
  if (!org) return undefined;
  return orgDAL.transaction(async (tx) => {
    await tx.raw(`SET LOCAL statement_timeout = ${CLEANUP_STATEMENT_TIMEOUT_MS}`);
    await membershipService
      .within(sealKnexTransaction(tx))
      .lockOrgAccess({ rootOrgId: org.rootOrgId ?? orgId, actorIds });
    return work(tx);
  });
};

// One cleanup a group exit leaves to a consumer. Each re-checks live state before deleting, so a replay, the sweeper's
// re-emit, or a member re-added before it runs finds nothing to do. Small actor batches per org, each its own call,
// since what they hold isn't bounded.
export const groupExitConsumerFactory = ({
  name,
  cleanupOrg
}: {
  name: string;
  cleanupOrg: (orgId: string, actors: TGroupExitActors) => Promise<void>;
}): TEventConsumer<TGroupExitPayload> => {
  const handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    let scope: ReturnType<typeof toScope>;
    try {
      scope = toScope(event);
    } catch (error) {
      return {
        id: event.id,
        status: EventResultStatus.Failed,
        error: `Unreadable group exit event: ${error instanceof Error ? error.message : "Unknown error"}`
      };
    }

    const errors: string[] = [];
    for (const orgId of scope.orgIds) {
      for (const actors of chunkArray(scope.actors, ACTORS_PER_CLEANUP_TX)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await cleanupOrg(orgId, splitActors(actors));
        } catch (error) {
          logger.error(error, `${name}: failed [orgId=${orgId}] [eventId=${event.id}]`);
          errors.push(`org ${orgId}: ${error instanceof Error ? error.message : "Unknown error"}`);
        }
      }
    }

    if (errors.length) return { id: event.id, status: EventResultStatus.Retry, error: errors.join("; ") };
    return { id: event.id, status: EventResultStatus.Delivered };
  };

  return {
    name,
    dataSchema: GroupExitPayloadSchema,
    subscribesTo: (eventType) => GROUP_EXIT_EVENTS.has(eventType),
    handle: (events) => runEventsSerially(events, handleEvent)
  };
};
