import { RuleViolationError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { TrackedRecord } from "./tracked-record";

export type TGcpAuthRecord = TAuthMethodConfigRecord & {
  // "gce" (a Compute Engine ID token) or "iam" (a signed service account JWT).
  type: string;
  // Comma separated; an unset list does not restrict.
  allowedServiceAccounts: string | null;
  allowedProjects: string | null;
  allowedZones: string | null;
};

export type TGcpAuthSettings = Pick<
  TGcpAuthRecord,
  "type" | "allowedServiceAccounts" | "allowedProjects" | "allowedZones"
>;

// The caller a verified GCP token proves; only a GCE ID token minted on an instance carries the Compute Engine details.
export type TGcpCaller = {
  email: string;
  computeEngineDetails?: { project_id: string; zone: string };
};

// Why a verified caller may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TGcpCallerRefusal = { reasonCode: string; message: string };

export const GCP_TRUST_BINDING_REQUIRED_MESSAGE =
  "Configure at least one allowed GCP service account, or for GCE identities an allowed project.";

// A list like "," is not empty as a string but names nothing, so entries are counted rather than characters.
const hasListEntry = (list?: string | null) => Boolean(list?.split(",").some((entry) => entry.trim()));

const listIncludes = (list: string, value?: string) => list.split(",").some((entry) => entry.trim() === value);

// An identity's GCP Auth config: which service accounts, and for GCE which projects and zones, may log in as it.
export class GcpAuth extends TrackedRecord<TGcpAuthRecord> {
  private constructor(record: TGcpAuthRecord) {
    super(record);
  }

  // Zones are shared by every GCP customer, so a zone alone does not tie the identity to an owner. A project does,
  // because a project ID belongs to one customer, but only a GCE token carries one.
  static hasTrustBinding({
    type,
    allowedServiceAccounts,
    allowedProjects
  }: Pick<Partial<TGcpAuthSettings>, "allowedServiceAccounts" | "allowedProjects"> & { type: string }): boolean {
    if (hasListEntry(allowedServiceAccounts)) return true;
    if (type === "iam") return false;
    return hasListEntry(allowedProjects);
  }

  static create(
    { identityId, policy, ...settings }: TGcpAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): GcpAuth {
    GcpAuth.assertTrustBinding(settings);
    return new GcpAuth({ ...newAuthMethodConfigRecord(identityId, policy, now), ...settings });
  }

  static restore(record: TGcpAuthRecord): GcpAuth {
    return new GcpAuth({ ...record, accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])] });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get type(): string {
    return this.record.type;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  hasTrustBinding(): boolean {
    return GcpAuth.hasTrustBinding(this.record);
  }

  // A setting left out keeps its value; the result must still bind the identity to a service account or project.
  // Checked before the token policy too, so an update that breaks both answers with the binding error, as legacy did.
  assertUpdateKeepsTrustBinding(settings: Partial<TGcpAuthSettings>): void {
    GcpAuth.assertTrustBinding(this.$settingsAfter(settings));
  }

  update(settings: Partial<TGcpAuthSettings>, policy: AccessTokenPolicy): void {
    const next = this.$settingsAfter(settings);
    GcpAuth.assertTrustBinding(next);
    this.set({
      type: settings.type ?? undefined,
      allowedServiceAccounts: settings.allowedServiceAccounts ?? undefined,
      allowedProjects: settings.allowedProjects ?? undefined,
      allowedZones: settings.allowedZones ?? undefined
    });
    this.setWhereChanged(policy.toJSON());
  }

  // Null when the caller may log in.
  findCallerRefusal({ email, computeEngineDetails }: TGcpCaller): TGcpCallerRefusal | null {
    const { type, allowedServiceAccounts, allowedProjects, allowedZones } = this.record;
    // Without the details a token minted off an instance would pass the project and zone lists unchecked.
    if (type === "gce" && (allowedProjects || allowedZones) && !computeEngineDetails) {
      return {
        reasonCode: "compute_engine_details_missing",
        message: "Access denied: GCP identity token is missing the Compute Engine details required to verify it."
      };
    }
    if (allowedServiceAccounts && !listIncludes(allowedServiceAccounts, email)) {
      return { reasonCode: "service_account_not_allowed", message: "Access denied: GCP service account not allowed." };
    }
    if (type === "gce" && allowedProjects && !listIncludes(allowedProjects, computeEngineDetails?.project_id)) {
      return { reasonCode: "project_not_allowed", message: "Access denied: GCP project not allowed." };
    }
    if (type === "gce" && allowedZones && !listIncludes(allowedZones, computeEngineDetails?.zone)) {
      return { reasonCode: "zone_not_allowed", message: "Access denied: GCP zone not allowed." };
    }
    return null;
  }

  toJSON(): TGcpAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }

  private $settingsAfter(settings: Partial<TGcpAuthSettings>) {
    return {
      type: settings.type ?? this.record.type,
      allowedServiceAccounts: settings.allowedServiceAccounts ?? this.record.allowedServiceAccounts,
      allowedProjects: settings.allowedProjects ?? this.record.allowedProjects,
      allowedZones: settings.allowedZones ?? this.record.allowedZones
    };
  }

  private static assertTrustBinding(settings: Pick<TGcpAuthSettings, "type"> & Partial<TGcpAuthSettings>): void {
    if (!GcpAuth.hasTrustBinding(settings)) {
      throw new RuleViolationError({ message: GCP_TRUST_BINDING_REQUIRED_MESSAGE });
    }
  }
}
