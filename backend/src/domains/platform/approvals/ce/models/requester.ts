import { RuleViolationError } from "@app/domains/lib/errors";

export type TRequesterRecord = {
  requesterId: string | null;
  machineIdentityId: string | null;
  requesterName: string;
  requesterEmail: string;
};

// Who raised a request: exactly one of a user or a machine identity. A deleted user leaves both ids null on old
// rows, so restore() accepts that; open() never does.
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
    if (Boolean(record.requesterId) === Boolean(record.machineIdentityId)) {
      throw new RuleViolationError({ message: "A request names exactly one requester: a user or a machine identity" });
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
