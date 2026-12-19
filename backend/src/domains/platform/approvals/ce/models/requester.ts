import { RuleViolationError } from "@app/domains/lib/errors";

export type TRequesterRecord = {
  requesterId: string | null;
  machineIdentityId: string | null;
  requesterName: string;
  requesterEmail: string;
};

// Who raised a request: a user, a machine identity, or neither for one Infisical raises itself (an automatic
// certificate renewal), which then carries only a name. A deleted user also leaves both ids null.
export class Requester {
  private constructor(
    readonly userId: string | null,
    readonly machineIdentityId: string | null,
    readonly name: string,
    readonly email: string
  ) {}

  static user(userId: string, details: { name: string; email: string }): Requester {
    return new Requester(userId, null, details.name, details.email);
  }

  static machineIdentity(machineIdentityId: string, details: { name: string; email: string }): Requester {
    return new Requester(null, machineIdentityId, details.name, details.email);
  }

  static create(record: TRequesterRecord): Requester {
    if (record.requesterId && record.machineIdentityId) {
      throw new RuleViolationError({ message: "A request names at most one requester: a user or a machine identity" });
    }
    return Requester.restore(record);
  }

  static restore(record: TRequesterRecord): Requester {
    return new Requester(record.requesterId, record.machineIdentityId, record.requesterName, record.requesterEmail);
  }

  get isMachineIdentity(): boolean {
    return this.machineIdentityId !== null;
  }

  // Actor ids are unique across orgs but an actor can hold tokens for several, so the caller checks the org too.
  is(actor: { id: string; isMachineIdentity: boolean }): boolean {
    return actor.isMachineIdentity ? this.machineIdentityId === actor.id : this.userId === actor.id;
  }

  toJSON(): TRequesterRecord {
    return {
      requesterId: this.userId,
      machineIdentityId: this.machineIdentityId,
      requesterName: this.name,
      requesterEmail: this.email
    };
  }
}
