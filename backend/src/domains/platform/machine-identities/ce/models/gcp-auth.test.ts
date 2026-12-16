import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { GCP_TRUST_BINDING_REQUIRED_MESSAGE, GcpAuth, TGcpAuthSettings } from "./gcp-auth";

const SERVICE_ACCOUNT = "gce-sa@my-project.iam.gserviceaccount.com";
const OTHER_SERVICE_ACCOUNT = "other-sa@other-project.iam.gserviceaccount.com";
const COMPUTE_ENGINE = { project_id: "my-project", zone: "us-central1-a" };

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const UNSET: TGcpAuthSettings = {
  type: "gce",
  allowedServiceAccounts: null,
  allowedProjects: null,
  allowedZones: null
};

// Restored, so a test can hold a config stored before attach required a binding.
const config = (settings: Partial<TGcpAuthSettings>) =>
  GcpAuth.restore({
    ...GcpAuth.create({ identityId: "identity-1", policy, ...UNSET, allowedServiceAccounts: SERVICE_ACCOUNT }).toJSON(),
    ...UNSET,
    ...settings
  });

describe("GcpAuth.hasTrustBinding", () => {
  test.each([
    { type: "gce", allowedServiceAccounts: null, allowedProjects: null },
    { type: "gce", allowedServiceAccounts: "", allowedProjects: "  " },
    { type: "gce", allowedServiceAccounts: ",", allowedProjects: ", ," },
    { type: "iam", allowedServiceAccounts: ", ", allowedProjects: "my-project" }
  ])("should be false when no usable entry is set: %o", (binding) => {
    // Action
    const result = GcpAuth.hasTrustBinding(binding);

    // Assert
    expect(result).toBe(false);
  });

  test("should be true for a service account on either type", () => {
    // Action
    const iam = GcpAuth.hasTrustBinding({ type: "iam", allowedServiceAccounts: SERVICE_ACCOUNT });
    const gce = GcpAuth.hasTrustBinding({ type: "gce", allowedServiceAccounts: SERVICE_ACCOUNT });

    // Assert
    expect(iam).toBe(true);
    expect(gce).toBe(true);
  });

  test("should be true for a project only on a GCE identity", () => {
    // Action
    const gce = GcpAuth.hasTrustBinding({ type: "gce", allowedProjects: "my-project" });
    const iam = GcpAuth.hasTrustBinding({ type: "iam", allowedProjects: "my-project" });

    // Assert
    expect(gce).toBe(true);
    expect(iam).toBe(false);
  });

  test("should ignore empty entries around a real one", () => {
    // Action
    const result = GcpAuth.hasTrustBinding({ type: "iam", allowedServiceAccounts: `, ${SERVICE_ACCOUNT},` });

    // Assert
    expect(result).toBe(true);
  });
});

describe("GcpAuth.create", () => {
  test.each([
    { type: "gce" },
    { type: "gce", allowedZones: "us-central1-a" },
    { type: "iam", allowedServiceAccounts: ", " },
    { type: "iam", allowedProjects: "my-project" }
  ])("should refuse a config with no binding: %o", (settings) => {
    // Action
    const result = () => GcpAuth.create({ identityId: "identity-1", policy, ...UNSET, ...settings });

    // Assert
    expect(result).toThrow(GCP_TRUST_BINDING_REQUIRED_MESSAGE);
  });
});

describe("GcpAuth.update", () => {
  test("should refuse clearing the last binding and keep the config", () => {
    // Setup
    const gcpAuth = config({ allowedServiceAccounts: SERVICE_ACCOUNT });

    // Action
    const result = () => gcpAuth.update({ allowedServiceAccounts: "" }, policy);

    // Assert
    expect(result).toThrow(GCP_TRUST_BINDING_REQUIRED_MESSAGE);
    expect(gcpAuth.toJSON().allowedServiceAccounts).toBe(SERVICE_ACCOUNT);
  });

  test("should refuse a change to a config that has no binding and does not add one", () => {
    // Setup
    const gcpAuth = config({});

    // Action
    const result = () => gcpAuth.update({}, policy);

    // Assert
    expect(result).toThrow(GCP_TRUST_BINDING_REQUIRED_MESSAGE);
  });

  test("should refuse switching a project-bound GCE config to IAM", () => {
    // Setup
    const gcpAuth = config({ allowedProjects: "my-project" });

    // Action
    const result = () => gcpAuth.update({ type: "iam" }, policy);

    // Assert
    expect(result).toThrow(GCP_TRUST_BINDING_REQUIRED_MESSAGE);
  });

  test("should keep the settings left out", () => {
    // Setup
    const gcpAuth = config({ allowedServiceAccounts: SERVICE_ACCOUNT, allowedZones: "us-central1-a" });

    // Action
    gcpAuth.update({ allowedProjects: "my-project" }, policy);

    // Assert
    expect(gcpAuth.toJSON()).toMatchObject({
      type: "gce",
      allowedServiceAccounts: SERVICE_ACCOUNT,
      allowedProjects: "my-project",
      allowedZones: "us-central1-a"
    });
  });
});

// A GCE ID token carries google.compute_engine only when the metadata server minted it on an instance. Without the
// guard, a token minted any other way would pass the project and zone lists, since an absent value never matches.
describe("GcpAuth.findCallerRefusal", () => {
  test.each([
    { allowedProjects: "my-project" },
    { allowedProjects: "my-project", allowedZones: "us-central1-a" },
    { allowedZones: "us-central1-a" }
  ])("should refuse a GCE token without Compute Engine details when projects or zones restrict: %o", (lists) => {
    // Action
    const refusal = config(lists).findCallerRefusal({ email: SERVICE_ACCOUNT });

    // Assert
    expect(refusal).toEqual({
      reasonCode: "compute_engine_details_missing",
      message: "Access denied: GCP identity token is missing the Compute Engine details required to verify it."
    });
  });

  test("should allow a GCE token without Compute Engine details when only the service account restricts", () => {
    // Action
    const refusal = config({ allowedServiceAccounts: SERVICE_ACCOUNT }).findCallerRefusal({ email: SERVICE_ACCOUNT });

    // Assert
    expect(refusal).toBeNull();
  });

  // IAM tokens are signed service account JWTs and never carry GCE details, so stale project and zone columns on an
  // IAM config must not refuse them.
  test("should allow an IAM token while project and zone columns are populated", () => {
    // Setup
    const gcpAuth = config({
      type: "iam",
      allowedServiceAccounts: SERVICE_ACCOUNT,
      allowedProjects: "my-project",
      allowedZones: "us-central1-a"
    });

    // Action
    const refusal = gcpAuth.findCallerRefusal({ email: SERVICE_ACCOUNT });

    // Assert
    expect(refusal).toBeNull();
  });

  test("should allow a token whose service account, project and zone are all listed", () => {
    // Setup
    const gcpAuth = config({
      allowedServiceAccounts: `${OTHER_SERVICE_ACCOUNT}, ${SERVICE_ACCOUNT}`,
      allowedProjects: "other-project, my-project",
      allowedZones: "us-east1-b, us-central1-a"
    });

    // Action
    const refusal = gcpAuth.findCallerRefusal({ email: SERVICE_ACCOUNT, computeEngineDetails: COMPUTE_ENGINE });

    // Assert
    expect(refusal).toBeNull();
  });

  test.each([
    { lists: { allowedServiceAccounts: OTHER_SERVICE_ACCOUNT }, reasonCode: "service_account_not_allowed" },
    { lists: { allowedProjects: "other-project" }, reasonCode: "project_not_allowed" },
    { lists: { allowedProjects: "my-project", allowedZones: "us-east1-b" }, reasonCode: "zone_not_allowed" }
  ])("should refuse a GCE token outside a list with $reasonCode", ({ lists, reasonCode }) => {
    // Action
    const refusal = config(lists).findCallerRefusal({ email: SERVICE_ACCOUNT, computeEngineDetails: COMPUTE_ENGINE });

    // Assert
    expect(refusal?.reasonCode).toBe(reasonCode);
  });
});
