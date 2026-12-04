import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { effectiveActorForProject, TPrincipal } from "@app/lib/auth/principal";

// New kind (a gateway, a relay): add it here and to each capability list below, then see src/domains/AGENTS.md.
export type TActorKind = ActorType.USER | ActorType.IDENTITY | "group";

// Permission-checked as themselves. A group never calls the API.
export type TPrincipalActorKind = ActorType.USER | ActorType.IDENTITY;

// additional_privileges has a column per kind.
export type TPrivilegeHolderKind = ActorType.USER | ActorType.IDENTITY;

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

// Cache records hold its toJSON(), never an instance.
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

  // The caller, or the actor it assumed inside that project. Throws for a caller that can't hold access.
  static fromPrincipal(principal: TPrincipal, { projectId }: { projectId?: string } = {}): TPrincipalActor {
    if (principal.type !== ActorType.USER && principal.type !== ActorType.IDENTITY) {
      throw new RuleViolationError({ message: "Invalid actor provided", name: "Get permission" });
    }
    if (!projectId) return Actor.restore({ type: principal.type, id: principal.id });
    const { actorType, actorId } = effectiveActorForProject(principal, projectId);
    return Actor.restore({ type: actorType, id: actorId });
  }

  // Used in messages ("User must have at least one permanent role").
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
    // Every actor id is a uuid, and Postgres returns uuids lowercased whatever case the caller sent.
    return this.type === other.type && this.id.toLowerCase() === other.id.toLowerCase();
  }

  toJSON(): TActorRecord<K> {
    return { type: this.type, id: this.id };
  }
}

export type TPrincipalActor = Actor<TPrincipalActorKind>;
