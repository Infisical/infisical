import { describe, expect, test } from "vitest";

import { hasGcpTrustBinding } from "./identity-gcp-auth-fns";

describe("hasGcpTrustBinding", () => {
  test.each([
    { type: "gce", allowedServiceAccounts: null, allowedProjects: null },
    { type: "gce", allowedServiceAccounts: "", allowedProjects: "  " },
    { type: "gce", allowedServiceAccounts: ",", allowedProjects: ", ," },
    { type: "iam", allowedServiceAccounts: ", ", allowedProjects: "my-project" }
  ])("is false when no usable entry is set: %o", (binding) => {
    expect(hasGcpTrustBinding(binding)).toBe(false);
  });

  test("is true for a service account on either type", () => {
    expect(hasGcpTrustBinding({ type: "iam", allowedServiceAccounts: "sa@p.iam.gserviceaccount.com" })).toBe(true);
    expect(hasGcpTrustBinding({ type: "gce", allowedServiceAccounts: "sa@p.iam.gserviceaccount.com" })).toBe(true);
  });

  test("is true for a project only on a GCE identity", () => {
    expect(hasGcpTrustBinding({ type: "gce", allowedProjects: "my-project" })).toBe(true);
    expect(hasGcpTrustBinding({ type: "iam", allowedProjects: "my-project" })).toBe(false);
  });

  test("ignores empty entries around a real one", () => {
    expect(hasGcpTrustBinding({ type: "iam", allowedServiceAccounts: ", sa@p.iam.gserviceaccount.com," })).toBe(true);
  });
});
