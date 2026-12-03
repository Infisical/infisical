import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";

import { GcpAuthType } from "../../ce/models/auth-method";
import { GcpAuthConfig, TGcpAuthConfigRecord } from "./gcp-auth-config";

const context = { resourceId: "gw-1", orgId: "org-1" };
const gce = {
  email: "sa@proj.iam.gserviceaccount.com",
  computeEngineDetails: { project_id: "proj-one", zone: "us-central1-a" }
};

const build = (overrides: Partial<TGcpAuthConfigRecord> = {}) =>
  GcpAuthConfig.create({
    type: GcpAuthType.Gce,
    allowedServiceAccounts: "",
    allowedProjects: "",
    allowedZones: "",
    ...overrides
  });

const refusal = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    return error as AuthenticationRefusedError;
  }
  throw new Error("expected a refusal");
};

describe("GcpAuthConfig.create", () => {
  test("should refuse an unknown type", () => {
    // Setup
    const type = "workload" as GcpAuthType;

    // Action
    const err = refusal(() => build({ type }));

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe('Unknown GCP auth type "workload"');
  });
});

describe("GcpAuthConfig.assertCallerAllowed", () => {
  test("should allow a caller matching every allowlist", () => {
    // Setup
    const config = build({
      allowedServiceAccounts: "sa@proj.iam.gserviceaccount.com",
      allowedProjects: "proj-one",
      allowedZones: "us-central1-a, us-east1-b"
    });

    // Action
    const act = () => config.assertCallerAllowed(gce, context);

    // Assert
    expect(act).not.toThrow();
  });

  test("should allow a service-account-only config for an IAM token", () => {
    // Setup
    const config = build({ type: GcpAuthType.Iam, allowedServiceAccounts: gce.email });

    // Action
    const act = () => config.assertCallerAllowed({ email: gce.email }, context);

    // Assert
    expect(act).not.toThrow();
  });

  test("should refuse a config with no allowlist", () => {
    // Setup
    const config = build();

    // Action
    const error = refusal(() => config.assertCallerAllowed(gce, context));

    // Assert
    expect(error.message).toBe("Access denied: GCP auth method has no allowlist configured.");
    expect(error.details).toEqual({ reasonCode: "no_allowlist_configured", ...context });
  });

  test("should refuse a zone-only config", () => {
    // Setup
    const config = build({ allowedZones: "us-central1-a" });

    // Action
    const error = refusal(() => config.assertCallerAllowed(gce, context));

    // Assert
    expect(error.message).toBe(
      "Access denied: GCP auth method restricts only by zone, which any GCP customer can match. Add an allowed service account or project."
    );
    expect(error.details).toMatchObject({ reasonCode: "no_allowlist_configured" });
  });

  test("should refuse a service account that is not allowed", () => {
    // Setup
    const config = build({ allowedServiceAccounts: "other@proj.iam.gserviceaccount.com" });

    // Action
    const error = refusal(() => config.assertCallerAllowed(gce, context));

    // Assert
    expect(error.message).toBe(`Access denied: GCP service account not allowed. [service-account=${gce.email}]`);
    expect(error.details).toEqual({
      reasonCode: "service_account_not_allowed",
      serviceAccountEmail: gce.email,
      ...context
    });
  });

  test("should refuse project and zone allowlists when the token has no Compute Engine details", () => {
    // Setup
    const config = build({ type: GcpAuthType.Iam, allowedProjects: "proj-one" });
    const missingDetails = build({ allowedProjects: "proj-one" });

    // Action
    const iam = refusal(() => config.assertCallerAllowed({ email: gce.email }, context));
    const noDetails = refusal(() => missingDetails.assertCallerAllowed({ email: gce.email }, context));

    // Assert
    expect(iam.details).toMatchObject({ reasonCode: "compute_engine_details_missing" });
    expect(noDetails.details).toMatchObject({ reasonCode: "compute_engine_details_missing" });
    expect(iam.message).toMatch(/^Access denied: this GCP token carries no Compute Engine instance details/);
  });

  test("should refuse a project that is not allowed", () => {
    // Setup
    const config = build({ allowedProjects: "proj-two" });

    // Action
    const error = refusal(() => config.assertCallerAllowed(gce, context));

    // Assert
    expect(error.message).toBe("Access denied: GCP project not allowed. [project=proj-one]");
    expect(error.details).toMatchObject({ reasonCode: "project_not_allowed", projectId: "proj-one" });
  });

  test("should refuse a zone that is not allowed", () => {
    // Setup
    const config = build({ allowedProjects: "proj-one", allowedZones: "us-east1-b" });

    // Action
    const error = refusal(() => config.assertCallerAllowed(gce, context));

    // Assert
    expect(error.message).toBe("Access denied: GCP zone not allowed. [zone=us-central1-a]");
    expect(error.details).toMatchObject({ reasonCode: "zone_not_allowed", zone: "us-central1-a" });
  });
});
