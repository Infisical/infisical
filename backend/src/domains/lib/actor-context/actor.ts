import { ActorType } from "@app/lib/auth/actor-types";

// The kinds of actor that can hold access. Add a kind (a gateway, say) here when a membership or grant can name it.
export type TActorKind = ActorType.USER | ActorType.IDENTITY | "group";

export type TActorRecord = { type: TActorKind; id: string };

// Only users and identities hold roles themselves; a group's roles apply to its members.
export type TRoleHolder = { type: ActorType.USER | ActorType.IDENTITY; id: string };

// Who holds access: the shared reference every domain uses for an actor in memberships, grants and privileges.
export class Actor {
  private constructor(
    readonly type: TActorKind,
    readonly id: string
  ) {}

  static user(id: string): Actor {
    return new Actor(ActorType.USER, id);
  }

  static identity(id: string): Actor {
    return new Actor(ActorType.IDENTITY, id);
  }

  static group(id: string): Actor {
    return new Actor("group", id);
  }

  static restore({ type, id }: TActorRecord): Actor {
    return new Actor(type, id);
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

  equals(other: TActorRecord): boolean {
    return this.type === other.type && this.id === other.id;
  }

  toJSON(): TActorRecord {
    return { type: this.type, id: this.id };
  }
}
