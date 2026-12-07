import { randomUUID } from "node:crypto";

import { TGatewayPools } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

export type TGatewayPoolRecord = TGatewayPools;

// A named set of an org's gateways that consumers bind to instead of one gateway, so a request can fail over.
export class GatewayPool {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly nameValue: string,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create({ orgId, name }: { orgId: string; name: string }, now: Date = new Date()): GatewayPool {
    if (!name) throw new RuleViolationError({ message: "Gateway pool name is required" });
    return new GatewayPool(randomUUID(), orgId, name, now, now);
  }

  static restore({ id, orgId, name, createdAt, updatedAt }: TGatewayPoolRecord): GatewayPool {
    return new GatewayPool(id, orgId, name, createdAt, updatedAt);
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  toJSON(): TGatewayPoolRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
