import { beforeEach, describe, expect, test, vi } from "vitest";

import { validateIamIdentity, validateIdTokenIdentity } from "@app/lib/credential-checks/gcp";

import { GcpIdentityClient } from "./client";

vi.mock("@app/lib/credential-checks/gcp", () => ({
  validateIdTokenIdentity: vi.fn(),
  validateIamIdentity: vi.fn()
}));

const SERVICE_ACCOUNT = "app@my-project.iam.gserviceaccount.com";
const IDENTITY_ID = "5d3a8b2e-7c61-4b0f-9f3e-2a1c4d6e8f90";

beforeEach(() => {
  vi.mocked(validateIdTokenIdentity).mockReset();
  vi.mocked(validateIamIdentity).mockReset();
});

describe("GcpIdentityClient.verifyToken", () => {
  test("should verify a gce token as an ID token with the identity as audience", async () => {
    // Setup
    const computeEngineDetails = {
      instance_creation_timestamp: 1700000000,
      instance_id: "1",
      instance_name: "vm",
      project_id: "my-project",
      project_number: 1,
      zone: "us-central1-a"
    };
    vi.mocked(validateIdTokenIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT, computeEngineDetails });

    // Action
    const caller = await new GcpIdentityClient().verifyToken({ type: "gce", audience: IDENTITY_ID, jwt: "id-token" });

    // Assert
    expect(caller).toEqual({ email: SERVICE_ACCOUNT, computeEngineDetails });
    expect(validateIdTokenIdentity).toHaveBeenCalledWith({ audience: IDENTITY_ID, jwt: "id-token" });
    expect(validateIamIdentity).not.toHaveBeenCalled();
  });

  test("should verify an iam token as a signed service account JWT", async () => {
    // Setup
    vi.mocked(validateIamIdentity).mockResolvedValue({ email: SERVICE_ACCOUNT });

    // Action
    const caller = await new GcpIdentityClient().verifyToken({ type: "iam", audience: IDENTITY_ID, jwt: "iam-jwt" });

    // Assert
    expect(caller).toEqual({ email: SERVICE_ACCOUNT });
    expect(validateIamIdentity).toHaveBeenCalledWith({ audience: IDENTITY_ID, jwt: "iam-jwt" });
  });

  test("should pass the validator's refusal through unchanged", async () => {
    // Setup
    const refusal = Object.assign(new Error("Invalid audience in GCP IAM Token"), { name: "UnauthorizedError" });
    vi.mocked(validateIamIdentity).mockRejectedValue(refusal);

    // Action
    const result = new GcpIdentityClient().verifyToken({ type: "iam", audience: IDENTITY_ID, jwt: "iam-jwt" });

    // Assert
    await expect(result).rejects.toBe(refusal);
  });

  test("should refuse a stored type it does not know as a bad request", async () => {
    // Action
    const result = new GcpIdentityClient().verifyToken({ type: "other", audience: IDENTITY_ID, jwt: "jwt" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: "Invalid GCP Auth type" });
    expect(validateIdTokenIdentity).not.toHaveBeenCalled();
    expect(validateIamIdentity).not.toHaveBeenCalled();
  });
});
