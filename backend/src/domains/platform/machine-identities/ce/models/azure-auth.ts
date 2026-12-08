import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";

export type TAzureAuthRecord = TAuthMethodConfigRecord & {
  tenantId: string;
  // The audience the managed identity token must carry.
  resource: string;
  // Comma separated; an empty list does not restrict.
  allowedServicePrincipalIds: string;
};

export type TAzureAuthSettings = Pick<TAzureAuthRecord, "tenantId" | "resource" | "allowedServicePrincipalIds">;

// The tenant and service principal (object ID) a verified Azure token names.
export type TAzureCaller = { tid: string; oid: string };

// Why a verified caller may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TAzureCallerRefusal = { reasonCode: string; message: string };

// An identity's Azure Auth config: which tenant, and which service principals in it, may log in as it.
export class AzureAuth {
  private constructor(private record: TAzureAuthRecord) {}

  static create(
    { identityId, policy, ...settings }: TAzureAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): AzureAuth {
    return new AzureAuth({ ...newAuthMethodConfigRecord(identityId, policy, now), ...settings });
  }

  static restore(record: TAzureAuthRecord): AzureAuth {
    return new AzureAuth({ ...record, accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])] });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get tenantId(): string {
    return this.record.tenantId;
  }

  get resource(): string {
    return this.record.resource;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get version(): string | null {
    return this.record.version;
  }

  // A setting left out keeps its value.
  update(settings: Partial<TAzureAuthSettings>, policy: AccessTokenPolicy): void {
    this.record = {
      ...this.record,
      tenantId: settings.tenantId ?? this.record.tenantId,
      resource: settings.resource ?? this.record.resource,
      allowedServicePrincipalIds: settings.allowedServicePrincipalIds ?? this.record.allowedServicePrincipalIds,
      ...policy.toJSON()
    };
  }

  // Null when the caller may log in.
  findCallerRefusal({ tid, oid }: TAzureCaller): TAzureCallerRefusal | null {
    const { tenantId, allowedServicePrincipalIds } = this.record;
    if (tid !== tenantId) return { reasonCode: "tenant_id_mismatch", message: "Tenant ID mismatch" };
    if (
      allowedServicePrincipalIds &&
      !allowedServicePrincipalIds.split(",").some((servicePrincipalId) => servicePrincipalId.trim() === oid)
    ) {
      return { reasonCode: "service_principal_not_allowed", message: `Service principal '${oid}' not allowed` };
    }
    return null;
  }

  toJSON(): TAzureAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
