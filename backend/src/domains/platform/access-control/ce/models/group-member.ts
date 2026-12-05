import { randomUUID } from "node:crypto";

import { Actor, TActorRecord, TGroupMemberKind } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";

export type TGroupMemberRecord = {
  id: string;
  groupId: string;
  actor: TActorRecord<TGroupMemberKind>;
  isPending: boolean;
};

export type TNewGroupMember = {
  groupId: string;
  actor: Actor<TGroupMemberKind>;
  isPending: boolean;
};

// A user or identity in a group. A pending member is a user whose account is not accepted yet; the row grants access
// all the same (GrantStore reads group rows whatever the flag), it only tells the add path not to share legacy keys.
export class GroupMember {
  private constructor(
    readonly id: string,
    readonly groupId: string,
    private readonly memberActor: Actor<TGroupMemberKind>,
    readonly isPending: boolean
  ) {}

  static create({ groupId, actor, isPending }: TNewGroupMember): GroupMember {
    if (isPending && actor.type !== ActorType.USER) {
      throw new RuleViolationError({ message: "Only a user can be a pending group member" });
    }
    return new GroupMember(randomUUID(), groupId, actor, isPending);
  }

  static restore({ id, groupId, actor, isPending }: TGroupMemberRecord): GroupMember {
    return new GroupMember(id, groupId, Actor.restore(actor), isPending);
  }

  get actor(): Actor<TGroupMemberKind> {
    return this.memberActor;
  }

  toJSON(): TGroupMemberRecord {
    return { id: this.id, groupId: this.groupId, actor: this.memberActor.toJSON(), isPending: this.isPending };
  }
}
