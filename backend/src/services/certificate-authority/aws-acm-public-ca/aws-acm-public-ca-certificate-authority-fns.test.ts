import { CertificateStatus } from "@aws-sdk/client-acm";

import { AWSRegion } from "@app/services/app-connection/app-connection-enums";
import { CrlReason } from "@app/services/certificate/certificate-types";

import { CaStatus, CaType } from "../certificate-authority-enums";
import { AwsAcmValidationMethod } from "./aws-acm-public-ca-certificate-authority-enums";
import { AwsAcmPublicCaCertificateAuthorityFns } from "./aws-acm-public-ca-certificate-authority-fns";

const { send, route53UpsertRecord } = vi.hoisted(() => ({ send: vi.fn(), route53UpsertRecord: vi.fn() }));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../dns-providers/route53", () => ({ buildRoute53Client: vi.fn(), route53UpsertRecord }));
vi.mock("./aws-acm-public-ca-certificate-authority-client", () => ({
  createAcmClient: vi.fn().mockResolvedValue({ send }),
  resolveDnsAwsConnection: vi.fn()
}));

const CA_ID = "ca-1";
const SERIAL_NUMBER = "0a1b";
const CERTIFICATE_ARN = "arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012";

const buildFns = () =>
  AwsAcmPublicCaCertificateAuthorityFns({
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
        id: CA_ID,
        name: "acm",
        projectId: "project-1",
        enableDirectIssuance: true,
        status: CaStatus.ACTIVE,
        externalCa: {
          id: "external-1",
          type: CaType.AWS_ACM_PUBLIC_CA,
          appConnectionId: "connection-1",
          configuration: { region: AWSRegion.US_EAST_1, dnsAppConnectionId: "dns-1", hostedZoneId: "zone-1" }
        }
      })
    },
    certificateDAL: {
      findOneLiveFirst: vi.fn().mockResolvedValue({
        id: "cert-1",
        serialNumber: SERIAL_NUMBER,
        renewedByCertificateId: null,
        externalMetadata: {
          type: CaType.AWS_ACM_PUBLIC_CA,
          arn: CERTIFICATE_ARN,
          region: AWSRegion.US_EAST_1,
          validationMethod: AwsAcmValidationMethod.DNS
        }
      })
    },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
    kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) }
  } as unknown as Parameters<typeof AwsAcmPublicCaCertificateAuthorityFns>[0]);

const respondTo = (handlers: Record<string, () => unknown>) =>
  send.mockImplementation(async (command: { constructor: { name: string } }) => handlers[command.constructor.name]());

describe("AWS ACM public CA revokeCertificate", () => {
  beforeEach(() => {
    send.mockReset();
  });

  test("resolves when the revoke fails because ACM already revoked the certificate", async () => {
    respondTo({
      RevokeCertificateCommand: () => {
        throw new Error("The certificate cannot be revoked in its current state");
      },
      DescribeCertificateCommand: () => ({ Certificate: { Status: CertificateStatus.REVOKED } })
    });

    await expect(
      buildFns().revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.KEY_COMPROMISE })
    ).resolves.toEqual({ alreadyRevoked: true });
  });

  test("throws the revoke error when the certificate isn't revoked at ACM", async () => {
    respondTo({
      RevokeCertificateCommand: () => {
        throw new Error("User is not authorized to perform acm:RevokeCertificate");
      },
      DescribeCertificateCommand: () => ({ Certificate: { Status: CertificateStatus.ISSUED } })
    });

    await expect(
      buildFns().revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.KEY_COMPROMISE })
    ).rejects.toThrow(
      "Failed to revoke certificate via AWS Certificate Manager: User is not authorized to perform acm:RevokeCertificate"
    );
  });

  test("throws the revoke error when reading the certificate back also fails", async () => {
    respondTo({
      RevokeCertificateCommand: () => {
        throw new Error("Rate exceeded");
      },
      DescribeCertificateCommand: () => {
        throw new Error("Describe failed");
      }
    });

    await expect(
      buildFns().revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.KEY_COMPROMISE })
    ).rejects.toThrow("Failed to revoke certificate via AWS Certificate Manager: Rate exceeded");
  });
});

describe("AWS ACM public CA new order", () => {
  beforeEach(() => {
    send.mockReset();
  });

  test("marks the order accepted as soon as ACM returns it, even when the next read fails", async () => {
    respondTo({
      RequestCertificateCommand: () => ({ CertificateArn: CERTIFICATE_ARN }),
      DescribeCertificateCommand: () => {
        throw Object.assign(new Error("Service unavailable"), { $metadata: { httpStatusCode: 503 } });
      }
    });
    const accepted = vi.fn();

    await expect(
      buildFns().orderCertificate({
        caId: CA_ID,
        certificateId: "cert-2",
        commonName: "example.com",
        validity: { ttl: "198d" },
        onOrderAccepted: accepted
      })
    ).rejects.toThrow("Service unavailable");

    expect(accepted).toHaveBeenCalledOnce();
  });
});

describe("AWS ACM public CA renewal", () => {
  beforeEach(() => {
    send.mockReset();
    route53UpsertRecord.mockReset();
  });

  const renew = (
    canWriteForRenewal: (params: { submitsRenewal: boolean }) => Promise<boolean>,
    onRenewalAccepted?: () => Promise<void>,
    renewalAccepted?: boolean
  ) =>
    AwsAcmPublicCaCertificateAuthorityFns({
      certificateAuthorityDAL: {
        findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
          id: CA_ID,
          name: "acm",
          projectId: "project-1",
          status: CaStatus.ACTIVE,
          externalCa: {
            id: "external-1",
            type: CaType.AWS_ACM_PUBLIC_CA,
            appConnectionId: "connection-1",
            configuration: { region: AWSRegion.US_EAST_1, dnsAppConnectionId: "dns-1", hostedZoneId: "zone-1" }
          }
        })
      },
      certificateDAL: {
        findById: vi.fn().mockResolvedValue({
          id: "cert-1",
          serialNumber: SERIAL_NUMBER,
          externalMetadata: {
            type: CaType.AWS_ACM_PUBLIC_CA,
            arn: CERTIFICATE_ARN,
            region: AWSRegion.US_EAST_1,
            validationMethod: AwsAcmValidationMethod.DNS
          }
        })
      },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) }
    } as unknown as Parameters<typeof AwsAcmPublicCaCertificateAuthorityFns>[0]).orderCertificate({
      caId: CA_ID,
      certificateId: "renewal-1",
      commonName: "example.com",
      isRenewal: true,
      originalCertificateId: "cert-1",
      canWriteForRenewal,
      onRenewalAccepted,
      renewalAccepted
    });

  const validation = { DomainValidationOptions: [{ ResourceRecord: { Name: "_x.example.com", Value: "_y.acm" } }] };
  const sentCommands = () => send.mock.calls.map(([command]) => (command as object).constructor.name);

  test("checks with Infisical before any write when it would ask ACM to renew, and stops when the check fails", async () => {
    respondTo({ DescribeCertificateCommand: () => ({ Certificate: { Serial: SERIAL_NUMBER, ...validation } }) });
    const check = vi.fn().mockRejectedValue(new Error("Certificate 'example.com' was deleted"));

    await expect(renew(check)).rejects.toThrow("was deleted");

    expect(check).toHaveBeenCalledWith({ submitsRenewal: true });
    expect(route53UpsertRecord, "the validation record is not written").not.toHaveBeenCalled();
    expect(sentCommands()).not.toContain("RenewCertificateCommand");
  });

  test("checks again right before asking ACM to renew, after the validation record was written", async () => {
    respondTo({ DescribeCertificateCommand: () => ({ Certificate: { Serial: SERIAL_NUMBER, ...validation } }) });
    const check = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("Certificate 'example.com' was deleted"));

    await expect(renew(check)).rejects.toThrow("was deleted");

    expect(route53UpsertRecord).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledTimes(2);
    expect(sentCommands()).not.toContain("RenewCertificateCommand");
  });

  test("marks the renewal accepted as soon as ACM takes it, even when the next read fails", async () => {
    let describes = 0;
    respondTo({
      DescribeCertificateCommand: () => {
        describes += 1;
        if (describes > 1)
          throw Object.assign(new Error("Service unavailable"), { $metadata: { httpStatusCode: 503 } });
        return { Certificate: { Serial: SERIAL_NUMBER } };
      },
      RenewCertificateCommand: () => ({})
    });
    const accepted = vi.fn();

    await expect(renew(vi.fn().mockResolvedValue(true), accepted)).rejects.toThrow("Service unavailable");

    expect(accepted).toHaveBeenCalledOnce();
  });

  test("does not mark the renewal accepted when ACM refuses it", async () => {
    respondTo({
      DescribeCertificateCommand: () => ({ Certificate: { Serial: SERIAL_NUMBER } }),
      RenewCertificateCommand: () => {
        throw Object.assign(new Error("Service unavailable"), { $metadata: { httpStatusCode: 503 } });
      }
    });
    const accepted = vi.fn();

    await expect(renew(vi.fn().mockResolvedValue(true), accepted)).rejects.toThrow("Service unavailable");

    expect(accepted).not.toHaveBeenCalled();
  });

  test("only polls once the job saved that ACM accepted the renewal, even before ACM reports it in progress", async () => {
    respondTo({ DescribeCertificateCommand: () => ({ Certificate: { Serial: SERIAL_NUMBER, ...validation } }) });
    const check = vi.fn().mockResolvedValue(true);

    await expect(renew(check, vi.fn(), true)).rejects.toThrow("has not completed yet");

    expect(check).toHaveBeenCalledWith({ submitsRenewal: false });
    expect(sentCommands()).not.toContain("RenewCertificateCommand");
  });

  test("keeps polling a renewal ACM already has without writing the validation record when told not to", async () => {
    respondTo({
      DescribeCertificateCommand: () => ({
        Certificate: { Serial: SERIAL_NUMBER, RenewalSummary: { RenewalStatus: "PENDING_VALIDATION" }, ...validation }
      })
    });
    const check = vi.fn().mockResolvedValue(false);

    await expect(renew(check)).rejects.toThrow("has not completed yet");

    expect(check).toHaveBeenCalledWith({ submitsRenewal: false });
    expect(route53UpsertRecord).not.toHaveBeenCalled();
    expect(sentCommands()).not.toContain("RenewCertificateCommand");
  });

  test("writes the validation record for a renewal ACM already has when the original still exists", async () => {
    respondTo({
      DescribeCertificateCommand: () => ({
        Certificate: { Serial: SERIAL_NUMBER, RenewalSummary: { RenewalStatus: "PENDING_VALIDATION" }, ...validation }
      })
    });

    await expect(renew(vi.fn().mockResolvedValue(true))).rejects.toThrow("has not completed yet");

    expect(route53UpsertRecord).toHaveBeenCalledOnce();
  });
});
