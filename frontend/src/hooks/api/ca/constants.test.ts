import { describe, expect, it } from "vitest";

import { getCaRevokeBlockedReason } from "./constants";
import { CaStatus, CaType, GcpCasTier } from "./enums";
import { TUnifiedCertificateAuthority } from "./types";

const base = {
  id: "ca-1",
  projectId: "project-1",
  status: CaStatus.ACTIVE,
  name: "ca",
  enableDirectIssuance: true,
  hasDeleteProtection: false
};

const gcpCas = (tier: GcpCasTier): TUnifiedCertificateAuthority => ({
  ...base,
  type: CaType.GCP_CAS,
  configuration: {
    appConnectionId: "connection-1",
    caPoolName: "projects/my-project/locations/us-central1/caPools/my-pool",
    tier
  }
});

describe("getCaRevokeBlockedReason", () => {
  it("lets a Google Cloud CA Service CA on an Enterprise tier pool revoke", () => {
    expect(getCaRevokeBlockedReason(gcpCas(GcpCasTier.Enterprise))).toBeUndefined();
  });

  it("says why a Google Cloud CA Service CA on a DevOps tier pool can't revoke", () => {
    expect(getCaRevokeBlockedReason(gcpCas(GcpCasTier.DevOps))).toBe(
      "Google Cloud CA Service can't revoke certificates issued from a DevOps tier pool"
    );
  });

  it("lets an AWS Private CA revoke", () => {
    expect(
      getCaRevokeBlockedReason({
        ...base,
        type: CaType.AWS_PCA,
        configuration: {
          appConnectionId: "connection-1",
          certificateAuthorityArn: "arn:aws:acm-pca:us-east-1:123456789012:certificate-authority/1",
          region: "us-east-1"
        }
      })
    ).toBeUndefined();
  });

  it("keeps the general reason for CA types that can't revoke", () => {
    expect(
      getCaRevokeBlockedReason({
        ...base,
        type: CaType.AZURE_AD_CS,
        configuration: { azureAdcsConnectionId: "connection-1", templateName: "WebServer" }
      })
    ).toBe("Its certificate authority cannot revoke certificates");
    expect(
      getCaRevokeBlockedReason({
        ...base,
        type: CaType.VENAFI_TPP,
        configuration: { appConnectionId: "connection-1", policyDN: "\\VED\\Policy" }
      })
    ).toBe("Its certificate authority cannot revoke certificates");
  });
});
