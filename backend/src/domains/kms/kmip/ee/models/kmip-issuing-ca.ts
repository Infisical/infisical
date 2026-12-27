import * as x509 from "@peculiar/x509";

import { RuleViolationError } from "@app/domains/lib/errors";
import { constructPemChainFromCerts, keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

export type TKmipIssuingCaMaterial = {
  keyAlgorithm: CertKeyAlgorithm;
  // DER, and pkcs8 for the key.
  certificate: Buffer;
  privateKey: Buffer;
  rootCertificate: Buffer;
  // PEM, everything above this CA.
  chain: string;
};

export type TKmipCertificateValidity = { notBefore: Date; notAfter: Date };

// One of an org's two intermediate CAs with its key decrypted, ready to sign KMIP certificates.
export class KmipIssuingCa {
  private constructor(
    private readonly keyAlgorithmValue: CertKeyAlgorithm,
    private readonly certificateValue: x509.X509Certificate,
    private readonly privateKey: Buffer,
    private readonly rootCertificate: x509.X509Certificate,
    private readonly chain: string
  ) {}

  static create({
    keyAlgorithm,
    certificate,
    privateKey,
    rootCertificate,
    chain
  }: TKmipIssuingCaMaterial): KmipIssuingCa {
    return new KmipIssuingCa(
      keyAlgorithm,
      new x509.X509Certificate(new Uint8Array(certificate)),
      privateKey,
      new x509.X509Certificate(new Uint8Array(rootCertificate)),
      chain
    );
  }

  get keyAlgorithm(): CertKeyAlgorithm {
    return this.keyAlgorithmValue;
  }

  get certificate(): x509.X509Certificate {
    return this.certificateValue;
  }

  get signingAlgorithm(): ReturnType<typeof keyAlgorithmToAlgCfg> {
    return keyAlgorithmToAlgCfg(this.keyAlgorithmValue);
  }

  importSigningKey(): Promise<CryptoKey> {
    return crypto.nativeCrypto.subtle.importKey(
      "pkcs8",
      crypto.nativeCrypto
        .createPrivateKey({ key: this.privateKey, format: "der", type: "pkcs8" })
        .export({ format: "der", type: "pkcs8" }),
      this.signingAlgorithm,
      true,
      ["sign"]
    );
  }

  // A certificate can't outlive the CA that signs it.
  validityFor(ttlMs: number, now: Date = new Date()): TKmipCertificateValidity {
    const notAfter = new Date(now.getTime() + ttlMs);
    if (now < this.certificateValue.notBefore) {
      throw new RuleViolationError({ message: "notBefore date is before CA certificate's notBefore date" });
    }
    if (now > notAfter) throw new RuleViolationError({ message: "notBefore date is after notAfter date" });
    if (notAfter > this.certificateValue.notAfter) {
      throw new RuleViolationError({ message: "notAfter date is after CA certificate's notAfter date" });
    }
    return { notBefore: now, notAfter };
  }

  // PEM. What a peer trusts to verify the certificates this CA issues.
  trustChain(): string {
    return constructPemChainFromCerts([this.certificateValue, this.rootCertificate]);
  }

  // PEM. What the holder of a certificate this CA issued presents after it.
  issuedCertificateChain(): string {
    return `${this.certificateValue.toString("pem")}\n${this.chain}`.trim();
  }
}
