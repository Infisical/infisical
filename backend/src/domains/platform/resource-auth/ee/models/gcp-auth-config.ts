import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";

import { GcpAuthType, LoginFailureReason } from "../../ce/models/auth-method";

export type TGcpAuthConfigRecord = {
  id?: string;
  type: GcpAuthType;
  allowedServiceAccounts: string;
  allowedProjects: string;
  allowedZones: string;
  createdAt?: Date;
  updatedAt?: Date;
};

export type TGcpCallerIdentity = {
  email: string;
  computeEngineDetails?: { project_id: string; zone: string };
};

const splitCsv = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

// Who may enroll a resource over GCP: the service accounts, projects and zones the verified token must match.
export class GcpAuthConfig {
  private constructor(
    private readonly idValue: string | undefined,
    private readonly typeValue: GcpAuthType,
    private readonly allowedServiceAccountsValue: string,
    private readonly allowedProjectsValue: string,
    private readonly allowedZonesValue: string,
    private readonly createdAtValue: Date | undefined,
    private readonly updatedAtValue: Date | undefined
  ) {}

  // Empty or zone-only allowlists are accepted here on purpose: assertCallerAllowed refuses them at login with a
  // reason the operator can act on.
  static create(record: TGcpAuthConfigRecord): GcpAuthConfig {
    if (!Object.values(GcpAuthType).includes(record.type)) {
      throw new RuleViolationError({ message: `Unknown GCP auth type "${String(record.type)}"` });
    }
    return GcpAuthConfig.restore(record);
  }

  static restore({
    id,
    type,
    allowedServiceAccounts,
    allowedProjects,
    allowedZones,
    createdAt,
    updatedAt
  }: TGcpAuthConfigRecord): GcpAuthConfig {
    return new GcpAuthConfig(id, type, allowedServiceAccounts, allowedProjects, allowedZones, createdAt, updatedAt);
  }

  get id(): string | undefined {
    return this.idValue;
  }

  get type(): GcpAuthType {
    return this.typeValue;
  }

  get allowedServiceAccounts(): string {
    return this.allowedServiceAccountsValue;
  }

  get allowedProjects(): string {
    return this.allowedProjectsValue;
  }

  get allowedZones(): string {
    return this.allowedZonesValue;
  }

  get createdAt(): Date | undefined {
    return this.createdAtValue;
  }

  get updatedAt(): Date | undefined {
    return this.updatedAtValue;
  }

  assertCallerAllowed(identity: TGcpCallerIdentity, errorContext: Record<string, unknown>): void {
    const serviceAccounts = splitCsv(this.allowedServiceAccountsValue);
    const projects = splitCsv(this.allowedProjectsValue);
    const zones = splitCsv(this.allowedZonesValue);

    // Zone names are a global namespace, so a zone-only config restricts nobody.
    if (!serviceAccounts.length && !projects.length) {
      throw new AuthenticationRefusedError({
        message: zones.length
          ? "Access denied: GCP auth method restricts only by zone, which any GCP customer can match. Add an allowed service account or project."
          : "Access denied: GCP auth method has no allowlist configured.",
        details: { reasonCode: LoginFailureReason.NoAllowlistConfigured, ...errorContext }
      });
    }

    if (serviceAccounts.length && !serviceAccounts.includes(identity.email)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: GCP service account not allowed. [service-account=${identity.email}]`,
        details: {
          reasonCode: LoginFailureReason.ServiceAccountNotAllowed,
          serviceAccountEmail: identity.email,
          ...errorContext
        }
      });
    }

    if (!projects.length && !zones.length) return;

    // A GKE workload identity token has no compute_engine claim; skipping would authenticate anything.
    const { computeEngineDetails } = identity;
    if (this.typeValue !== GcpAuthType.Gce || !computeEngineDetails) {
      throw new AuthenticationRefusedError({
        message:
          "Access denied: this GCP token carries no Compute Engine instance details, so the allowed projects and zones cannot be verified. Remove those allowlists and restrict by service account instead, or authenticate from a Compute Engine instance.",
        details: {
          reasonCode: LoginFailureReason.ComputeEngineDetailsMissing,
          serviceAccountEmail: identity.email,
          ...errorContext
        }
      });
    }

    if (projects.length && !projects.includes(computeEngineDetails.project_id)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: GCP project not allowed. [project=${computeEngineDetails.project_id}]`,
        details: {
          reasonCode: LoginFailureReason.ProjectNotAllowed,
          serviceAccountEmail: identity.email,
          projectId: computeEngineDetails.project_id,
          ...errorContext
        }
      });
    }

    if (zones.length && !zones.includes(computeEngineDetails.zone)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: GCP zone not allowed. [zone=${computeEngineDetails.zone}]`,
        details: {
          reasonCode: LoginFailureReason.ZoneNotAllowed,
          serviceAccountEmail: identity.email,
          projectId: computeEngineDetails.project_id,
          zone: computeEngineDetails.zone,
          ...errorContext
        }
      });
    }
  }

  toJSON(): TGcpAuthConfigRecord {
    return {
      id: this.idValue,
      type: this.typeValue,
      allowedServiceAccounts: this.allowedServiceAccountsValue,
      allowedProjects: this.allowedProjectsValue,
      allowedZones: this.allowedZonesValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
