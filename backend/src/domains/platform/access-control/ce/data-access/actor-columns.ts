import { TableName } from "@app/db/schemas";
import { TGroupMemberKind, TPrincipalActorKind } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

export { MEMBERSHIP_ACTOR_COLUMNS } from "../models/membership";
export { PRIVILEGE_ACTOR_COLUMNS } from "../models/privilege";

// The group member table and its column for each kind of actor a group can hold.
export const GROUP_MEMBER_TABLES: Readonly<
  Record<
    TGroupMemberKind,
    { table: TableName.UserGroupMembership | TableName.IdentityGroupMembership; actorColumn: "userId" | "identityId" }
  >
> = {
  [ActorType.USER]: { table: TableName.UserGroupMembership, actorColumn: "userId" },
  [ActorType.IDENTITY]: { table: TableName.IdentityGroupMembership, actorColumn: "identityId" }
};

// The identity_metadata column that owns an actor's attributes.
export const ATTRIBUTE_OWNER_COLUMNS: Readonly<Record<TPrincipalActorKind, "userId" | "identityId">> = {
  [ActorType.USER]: "userId",
  [ActorType.IDENTITY]: "identityId"
};
