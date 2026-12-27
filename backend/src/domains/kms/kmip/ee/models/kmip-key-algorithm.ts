import { RuleViolationError } from "@app/domains/lib/errors";
import { extractAlgorithmsFromCSR } from "@app/lib/certificates/csr";
import { isCompositeAlgorithm } from "@app/lib/crypto/pqc";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

// The key algorithm of a certificate KMIP issues: any the platform supports except composite ML-DSA.
export class KmipKeyAlgorithm {
  static readonly ALLOWED = Object.values(CertKeyAlgorithm).filter(
    (keyAlgorithm) => !isCompositeAlgorithm(keyAlgorithm)
  ) as [CertKeyAlgorithm, ...CertKeyAlgorithm[]];

  static readonly COMPOSITE_MESSAGE =
    "KMIP certificates can't use composite ML-DSA keys. Choose an RSA, ECDSA or ML-DSA key algorithm.";

  private constructor(private readonly keyAlgorithm: CertKeyAlgorithm) {}

  static isComposite(keyAlgorithm: string): boolean {
    return isCompositeAlgorithm(keyAlgorithm);
  }

  static fromCsr(csr: string): KmipKeyAlgorithm {
    const { keyAlgorithm } = extractAlgorithmsFromCSR(csr);
    if (KmipKeyAlgorithm.isComposite(keyAlgorithm)) {
      throw new RuleViolationError({
        message: `KMIP client certificates can't use composite ${keyAlgorithm} keys. Generate the CSR with an RSA, ECDSA or ML-DSA key.`
      });
    }
    return new KmipKeyAlgorithm(keyAlgorithm);
  }

  get value(): CertKeyAlgorithm {
    return this.keyAlgorithm;
  }
}
