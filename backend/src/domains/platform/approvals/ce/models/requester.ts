import { RuleViolationError } from "@app/domains/lib/errors";

export type TRequesterRecord = {
  requesterId: string | null;
  machineIdentityId: string | null;
  requesterName: string;
  requesterEmail: string;
};

// Both ids are null when Infisical raised the request itself (automatic certificate renewal, name only) or the user
// was deleted.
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

  // Doesn't check the org: an actor can hold tokens for several orgs, so the caller has to.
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
