import { describe, expect, it } from "vitest";

import { getProviderReference } from "@app/pages/cert-manager/CertificatesPage/components/CertificatesTable.utils";

import { CaType } from "../ca/enums";

describe("getProviderReference", () => {
  it("shows a Google Cloud CA Service certificate's resource name exactly as stored, with copy", () => {
    const certificateName =
      "projects/480475128083/locations/us-central1/caPools/infisical-enterprise/certificates/infisical-a654715a-0000-4000-8000-000000000000";

    expect(getProviderReference({ type: CaType.GCP_CAS, certificateName })).toEqual({
      caType: CaType.GCP_CAS,
      provider: "Google Cloud CA Service",
      references: [
        {
          label: "Certificate Resource Name",
          value: certificateName,
          copyLabel: "Copy certificate resource name"
        }
      ]
    });
  });

  it("shows nothing when the certificate has no stored reference", () => {
    expect(getProviderReference(null)).toBeNull();
    expect(getProviderReference(undefined)).toBeNull();
  });

  it("keeps the DigiCert, GoDaddy and AWS ACM references without copy", () => {
    expect(getProviderReference({ type: CaType.DIGICERT, orderId: 12, certificateId: 34 })).toEqual(
      {
        caType: CaType.DIGICERT,
        provider: "DigiCert CertCentral",
        references: [
          { label: "DigiCert Order ID", value: "12" },
          { label: "DigiCert Certificate ID", value: "34" }
        ]
      }
    );
    expect(getProviderReference({ type: CaType.DIGICERT, orderId: 12 })?.references).toEqual([
      { label: "DigiCert Order ID", value: "12" }
    ]);
    expect(getProviderReference({ type: CaType.GODADDY, certificateId: "gd-1" })).toEqual({
      caType: CaType.GODADDY,
      provider: "GoDaddy",
      references: [{ label: "Certificate ID", value: "gd-1" }]
    });
    expect(
      getProviderReference({
        type: CaType.AWS_ACM_PUBLIC_CA,
        arn: "arn:aws:acm:us-east-1:123456789012:certificate/1",
        region: "us-east-1",
        validationMethod: "DNS"
      })
    ).toEqual({
      caType: CaType.AWS_ACM_PUBLIC_CA,
      provider: "AWS ACM Public CA",
      references: [
        { label: "Certificate ARN", value: "arn:aws:acm:us-east-1:123456789012:certificate/1" }
      ]
    });
  });
});
