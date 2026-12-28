import { describe, expect, test } from "vitest";

import { CertKeyAlgorithm } from "@app/hooks/api/certificates/enums";
import { PkiSync } from "@app/hooks/api/pkiSyncs/enums";

import {
  getPkiSyncAllowedKeyAlgorithms,
  getPkiSyncCertificateCap,
  isKeyAlgorithmAllowedForPkiSync
} from "./pki-sync-filter-fns";

const untouchedBinding = { siteName: "", ipAddress: "*", port: 443, hostname: "", sni: false };
const binding = { ...untouchedBinding, siteName: "Default Web Site" };

const cap = (iisBindings: unknown[]) =>
  getPkiSyncCertificateCap({
    syncOptions: { certificateNameSchema: "{{commonName}}", iisBindings }
  });

describe("getPkiSyncCertificateCap with IIS bindings", () => {
  test("a filled binding holds the sync to one certificate", () => {
    expect(cap([binding])).toBe(1);
    expect(cap([untouchedBinding, binding])).toBe(1);
  });

  test("binding rows left empty do not limit the sync", () => {
    expect(cap([])).toBeUndefined();
    expect(cap([untouchedBinding, untouchedBinding])).toBeUndefined();
  });
});

describe("PKI sync key algorithm filtering", () => {
  test("Windows Server Certificate Store restricts the certificate picker to RSA algorithms", () => {
    expect(getPkiSyncAllowedKeyAlgorithms(PkiSync.WindowsCertificateStore)).toEqual([
      CertKeyAlgorithm.RSA_2048,
      CertKeyAlgorithm.RSA_3072,
      CertKeyAlgorithm.RSA_4096
    ]);
    expect(getPkiSyncAllowedKeyAlgorithms(PkiSync.WindowsServer)).toBeUndefined();
  });

  test("rejects ECDSA and ML-DSA for Windows Server Certificate Store while allowing RSA", () => {
    expect(
      isKeyAlgorithmAllowedForPkiSync(PkiSync.WindowsCertificateStore, CertKeyAlgorithm.RSA_2048)
    ).toBe(true);
    expect(
      isKeyAlgorithmAllowedForPkiSync(PkiSync.WindowsCertificateStore, CertKeyAlgorithm.RSA_4096)
    ).toBe(true);
    expect(
      isKeyAlgorithmAllowedForPkiSync(PkiSync.WindowsCertificateStore, CertKeyAlgorithm.ECDSA_P256)
    ).toBe(false);
    expect(
      isKeyAlgorithmAllowedForPkiSync(PkiSync.WindowsCertificateStore, CertKeyAlgorithm.ML_DSA_44)
    ).toBe(false);
    expect(
      isKeyAlgorithmAllowedForPkiSync(PkiSync.WindowsServer, CertKeyAlgorithm.ECDSA_P256)
    ).toBe(true);
  });
});
