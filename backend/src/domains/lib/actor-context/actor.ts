import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { effectiveActorForProject, TPrincipal } from "@app/lib/auth/principal";

// Every kind of actor that can hold access. A new kind (a gateway, a relay) is added here, then to each capability list
// below that applies to it; see src/domains/AGENTS.md for the rest of the steps.
export type TActorKind = ActorType.USER | ActorType.IDENTITY | "group";

// Actors that call the API themselves and are permission-checked as themselves. A group never calls.
export type TPrincipalActorKind = ActorType.USER | ActorType.IDENTITY;

// Actors an additional privilege can name (additional_privileges has a column per kind).
export type TPrivilegeHolderKind = ActorType.USER | ActorType.IDENTITY;

// Actors that can be put in a group.
export type TGroupMemberKind = ActorType.USER | ActorType.IDENTITY;

export type TActorRecord<K extends TActorKind = TActorKind> = { type: K; id: string };

const LABELS: Record<TActorKind, "User" | "Identity" | "Group"> = {
  [ActorType.USER]: "User",
  [ActorType.IDENTITY]: "Identity",
  group: "Group"
};

const PRINCIPAL_ACTOR_KINDS: ReadonlySet<TActorKind> = new Set<TPrincipalActorKind>([
  ActorType.USER,
  ActorType.IDENTITY
]);

// Who holds access: the one reference every domain uses for an actor in memberships, grants and privileges. Cache
// records hold its toJSON(), never an instance.
export class Actor<K extends TActorKind = TActorKind> {
  private constructor(
    readonly type: K,
    readonly id: string
  ) {}

  static user(id: string): Actor<ActorType.USER> {
    return new Actor(ActorType.USER, id);
  }

  static identity(id: string): Actor<ActorType.IDENTITY> {
    return new Actor(ActorType.IDENTITY, id);
  }

  static group(id: string): Actor<"group"> {
    return new Actor("group" as const, id);
  }

  static restore<T extends TActorKind>({ type, id }: TActorRecord<T>): Actor<T> {
    return new Actor(type, id);
  }

  // The caller itself, or the actor it assumed when inside that project. Throws for any caller that can't hold access.
  static fromPrincipal(principal: TPrincipal, { projectId }: { projectId?: string } = {}): TPrincipalActor {
    if (principal.type !== ActorType.USER && principal.type !== ActorType.IDENTITY) {
      throw new RuleViolationError({ message: "Invalid actor provided", name: "Get permission" });
    }
    if (!projectId) return Actor.restore({ type: principal.type, id: principal.id });
    const { actorType, actorId } = effectiveActorForProject(principal, projectId);
    return Actor.restore({ type: actorType, id: actorId });
  }

  // How messages name the actor kind ("User must have at least one permanent role").
  get label(): "User" | "Identity" | "Group" {
    return LABELS[this.type];
  }

  get isGroup(): boolean {
    return this.type === "group";
  }

  isPrincipalActor(): this is TPrincipalActor {
    return PRINCIPAL_ACTOR_KINDS.has(this.type);
  }

  get key(): string {
    return `${this.type}:${this.id}`;
  }

  equals(other: TActorRecord): boolean {
    return this.type === other.type && this.id === other.id;
  }

  toJSON(): TActorRecord<K> {
    return { type: this.type, id: this.id };
  }
}

export type TPrincipalActor = Actor<TPrincipalActorKind>;
