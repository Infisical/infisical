import { ActorType } from "@app/lib/auth/actor-types";

export type TActorRefType = ActorType.USER | ActorType.IDENTITY | "group";

export type TActorRefRecord = { type: TActorRefType; id: string };

// Who a membership is for. A group's membership applies to every member of the group.
export class ActorRef {
  private constructor(
    readonly type: TActorRefType,
    readonly id: string
  ) {}

  static user(id: string): ActorRef {
    return new ActorRef(ActorType.USER, id);
  }

  static identity(id: string): ActorRef {
    return new ActorRef(ActorType.IDENTITY, id);
  }

  static group(id: string): ActorRef {
    return new ActorRef("group", id);
  }

  static restore({ type, id }: TActorRefRecord): ActorRef {
    return new ActorRef(type, id);
  }

  // How messages name the actor kind ("User must have at least one permanent role").
  get label(): "User" | "Identity" | "Group" {
    if (this.type === ActorType.USER) return "User";
    if (this.type === ActorType.IDENTITY) return "Identity";
    return "Group";
  }

  get isGroup(): boolean {
    return this.type === "group";
  }

  // The membership column that holds this kind of actor.
  static columnOf(type: TActorRefType): "actorUserId" | "actorIdentityId" | "actorGroupId" {
    if (type === ActorType.USER) return "actorUserId";
    if (type === ActorType.IDENTITY) return "actorIdentityId";
    return "actorGroupId";
  }

  get column(): "actorUserId" | "actorIdentityId" | "actorGroupId" {
    return ActorRef.columnOf(this.type);
  }

  equals(other: ActorRef): boolean {
    return this.type === other.type && this.id === other.id;
  }

  toJSON(): TActorRefRecord {
    return { type: this.type, id: this.id };
  }
}
