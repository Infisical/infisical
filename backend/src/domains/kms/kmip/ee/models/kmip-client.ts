import { randomUUID } from "node:crypto";

import { TKmipClients } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";

export enum KmipPermission {
  Create = "create",
  Locate = "locate",
  Check = "check",
  Get = "get",
  GetAttributes = "get-attributes",
  Activate = "activate",
  Revoke = "revoke",
  Destroy = "destroy",
  Register = "register"
}

export type TKmipClientRecord = TKmipClients;

// An application that reaches a KMS project's keys over KMIP, limited to the operations it was granted.
export class KmipClient {
  private constructor(
    private readonly idValue: string,
    private readonly projectIdValue: string,
    private readonly nameValue: string,
    private readonly descriptionValue: string | null,
    private readonly permissionsValue: string[] | null
  ) {}

  static create({
    projectId,
    name,
    description = null,
    permissions
  }: {
    projectId: string;
    name: string;
    description?: string | null;
    permissions: KmipPermission[];
  }): KmipClient {
    return new KmipClient(randomUUID(), projectId, name, description, permissions);
  }

  static restore({ id, projectId, name, description, permissions }: TKmipClientRecord): KmipClient {
    return new KmipClient(id, projectId, name, description ?? null, permissions ?? null);
  }

  get id(): string {
    return this.idValue;
  }

  get projectId(): string {
    return this.projectIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get permissions(): KmipPermission[] {
    return (this.permissionsValue ?? []) as KmipPermission[];
  }

  assertCan(permission: KmipPermission): void {
    if (this.permissions.includes(permission)) return;
    throw new PermissionDeniedError({
      message: `Client does not have sufficient permission to perform KMIP ${permission.replaceAll("-", " ")}`
    });
  }

  toJSON(): TKmipClientRecord {
    return {
      id: this.idValue,
      projectId: this.projectIdValue,
      name: this.nameValue,
      description: this.descriptionValue,
      permissions: this.permissionsValue
    };
  }
}
