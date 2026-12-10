import { describe, expect, it } from "vitest";

import { BadRequestError } from "@app/lib/errors";

import { GcpCasPoolTier } from "./gcp-cas-certificate-authority-enums";
import { CreateGcpCasCertificateAuthoritySchema } from "./gcp-cas-certificate-authority-schemas";
import {
  buildGcpCasCertificateId,
  buildGcpCasIssueRequestId,
  isGcpCasDevOpsConfiguration,
  isValidGcpCasCertificateName,
  isValidGcpCasPoolName,
  resolveGcpCasPoolTier
} from "./gcp-cas-certificate-authority-validators";

const POOL = "projects/my-project/locations/us-central1/caPools/my-pool";

describe("Google Cloud CA Service pool name", () => {
  it.each([
    POOL,
    "projects/123456789012/locations/europe-west4/caPools/pool_1",
    "projects/abcdef/locations/global/caPools/A-b_9"
  ])("accepts %s", (name) => {
    expect(isValidGcpCasPoolName(name)).toBe(true);
  });

  it.each([
    ["a bare pool ID", "my-pool"],
    ["a missing location", "projects/my-project/caPools/my-pool"],
    ["an uppercase project ID", "projects/My-Project/locations/us-central1/caPools/my-pool"],
    ["a project ID that is too short", "projects/abc/locations/us-central1/caPools/my-pool"],
    ["a pool ID longer than 63 characters", `projects/my-project/locations/us-central1/caPools/${"a".repeat(64)}`],
    ["a pool ID with a dot", "projects/my-project/locations/us-central1/caPools/my.pool"],
    ["a path that goes on past the pool", `${POOL}/certificates/abc`],
    ["a traversal segment", "projects/my-project/locations/../caPools/my-pool"],
    ["a leading slash", `/${POOL}`],
    ["an https URL", `https://privateca.googleapis.com/v1/${POOL}`]
  ])("refuses %s", (_label, name) => {
    expect(isValidGcpCasPoolName(name)).toBe(false);
  });

  it("refuses a name longer than 256 characters even if the pattern would match", () => {
    expect(isValidGcpCasPoolName(`${POOL}${"x".repeat(300)}`)).toBe(false);
  });

  it("explains the expected format when the request schema refuses a name", () => {
    const result = CreateGcpCasCertificateAuthoritySchema.safeParse({
      name: "google-ca",
      status: "active",
      configuration: { appConnectionId: "4f1d2a1e-8a43-4f0e-9d6f-2a8c1b7a9e10", caPoolName: "my-pool" }
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain("projects/{project}/locations/{location}/caPools/{pool}");
  });

  it("trims the name before checking it", () => {
    const result = CreateGcpCasCertificateAuthoritySchema.safeParse({
      name: "google-ca",
      status: "active",
      configuration: { appConnectionId: "4f1d2a1e-8a43-4f0e-9d6f-2a8c1b7a9e10", caPoolName: `  ${POOL}  ` }
    });

    expect(result.success && result.data.configuration.caPoolName).toBe(POOL);
  });

  it("does not take a tier from the caller", () => {
    const result = CreateGcpCasCertificateAuthoritySchema.parse({
      name: "google-ca",
      status: "active",
      configuration: { appConnectionId: "4f1d2a1e-8a43-4f0e-9d6f-2a8c1b7a9e10", caPoolName: POOL, tier: "devops" }
    });

    expect(result.configuration).not.toHaveProperty("tier");
  });
});

describe("Google Cloud CA Service certificate name", () => {
  it("accepts a certificate under a pool", () => {
    expect(isValidGcpCasCertificateName(`${POOL}/certificates/infisical-abc_1`)).toBe(true);
  });

  it.each([`${POOL}/certificates/../x`, `${POOL}/certificates/a:revoke`, POOL])("refuses %s", (name) => {
    expect(isValidGcpCasCertificateName(name)).toBe(false);
  });
});

describe("resolveGcpCasPoolTier", () => {
  it("returns enterprise for an Enterprise tier pool with no issuance policy", () => {
    expect(resolveGcpCasPoolTier(POOL, { tier: "ENTERPRISE" })).toBe(GcpCasPoolTier.ENTERPRISE);
  });

  it("returns devops for a DevOps tier pool", () => {
    expect(resolveGcpCasPoolTier(POOL, { tier: "DEVOPS" })).toBe(GcpCasPoolTier.DEVOPS);
  });

  it.each([undefined, "TIER_UNSPECIFIED", "constructor"])("refuses a pool whose tier is %s", (tier) => {
    expect(() => resolveGcpCasPoolTier(POOL, { tier })).toThrow(
      new BadRequestError({
        message: `Google Cloud CA Service returned tier '${tier ?? "unknown"}' for CA pool '${POOL}'. Only Enterprise and DevOps tier pools are supported.`
      })
    );
  });

  it("refuses a DevOps tier pool that does not allow config-based issuance", () => {
    expect(() =>
      resolveGcpCasPoolTier(POOL, {
        tier: "DEVOPS",
        issuancePolicy: { allowedIssuanceModes: { allowCsrBasedIssuance: true } }
      })
    ).toThrow(/does not allow config-based issuance/);
  });

  it("accepts a pool that allows config-based issuance", () => {
    expect(
      resolveGcpCasPoolTier(POOL, {
        tier: "ENTERPRISE",
        issuancePolicy: { allowedIssuanceModes: { allowCsrBasedIssuance: true, allowConfigBasedIssuance: true } }
      })
    ).toBe(GcpCasPoolTier.ENTERPRISE);
  });

  it.each([
    ["explicitly false", { allowCsrBasedIssuance: true, allowConfigBasedIssuance: false }],
    ["left out, which is how Google writes false", { allowCsrBasedIssuance: true }],
    ["an empty modes object", {}]
  ])("refuses a pool whose allowConfigBasedIssuance is %s", (_label, allowedIssuanceModes) => {
    expect(() => resolveGcpCasPoolTier(POOL, { tier: "ENTERPRISE", issuancePolicy: { allowedIssuanceModes } })).toThrow(
      /does not allow config-based issuance/
    );
  });
});

describe("isGcpCasDevOpsConfiguration", () => {
  it.each([
    [{ caPoolName: POOL, tier: GcpCasPoolTier.DEVOPS }, true],
    [{ caPoolName: POOL, tier: GcpCasPoolTier.ENTERPRISE }, false],
    [{ caPoolName: POOL }, false],
    [null, false],
    [undefined, false]
  ])("reads %j as DevOps: %s", (configuration, isDevOps) => {
    expect(isGcpCasDevOpsConfiguration(configuration)).toBe(isDevOps);
  });
});

describe("issuance IDs", () => {
  const SEED = "00000000-0000-4000-8000-000000000002";

  it("derives the same certificate ID from the same seed, in the format Google requires", () => {
    const certificateId = buildGcpCasCertificateId(SEED);

    expect(certificateId).toBe(`infisical-${SEED}`);
    expect(buildGcpCasCertificateId(SEED)).toBe(certificateId);
    expect(certificateId).toMatch(/^[a-zA-Z0-9_-]{1,63}$/);
  });

  it("hashes a seed that would not fit Google's format", () => {
    const certificateId = buildGcpCasCertificateId(`${"x".repeat(80)}:renewal`);

    expect(certificateId).toMatch(/^infisical-[a-f0-9]+$/);
    expect(certificateId.length).toBeLessThanOrEqual(63);
    expect(buildGcpCasCertificateId(`${"x".repeat(80)}:renewal`)).toBe(certificateId);
  });

  it("derives a stable, non-zero UUID request ID per seed", () => {
    const requestId = buildGcpCasIssueRequestId(SEED);

    expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(requestId).not.toBe("00000000-0000-0000-0000-000000000000");
    expect(buildGcpCasIssueRequestId(SEED)).toBe(requestId);
    expect(buildGcpCasIssueRequestId("00000000-0000-4000-8000-000000000003")).not.toBe(requestId);
  });
});
