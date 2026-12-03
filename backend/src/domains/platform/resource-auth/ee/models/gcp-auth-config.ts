import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { GcpAuthType, LoginFailureReason } from "./auth-method";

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
  readonly id?: string;

  readonly type: GcpAuthType;

  readonly allowedServiceAccounts: string;

  readonly allowedProjects: string;

  readonly allowedZones: string;

  readonly createdAt?: Date;

  readonly updatedAt?: Date;

  constructor(record: TGcpAuthConfigRecord) {
    this.id = record.id;
    this.type = record.type;
    this.allowedServiceAccounts = record.allowedServiceAccounts;
    this.allowedProjects = record.allowedProjects;
    this.allowedZones = record.allowedZones;
    this.createdAt = record.createdAt;
    this.updatedAt = record.updatedAt;
  }

  assertCallerAllowed(identity: TGcpCallerIdentity, errorContext: Record<string, unknown>): void {
    const serviceAccounts = splitCsv(this.allowedServiceAccounts);
    const projects = splitCsv(this.allowedProjects);
    const zones = splitCsv(this.allowedZones);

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
    if (this.type !== GcpAuthType.Gce || !computeEngineDetails) {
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
      id: this.id,
      type: this.type,
      allowedServiceAccounts: this.allowedServiceAccounts,
      allowedProjects: this.allowedProjects,
      allowedZones: this.allowedZones,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
