import RE2 from "re2";

// A certificate thumbprint as stored and shown: the hex digest upper-cased, its bytes joined by colons.
export class CertificateFingerprint {
  private constructor(private readonly value: string) {}

  static fromHexDigest(hash: string): CertificateFingerprint {
    const upper = hash.toUpperCase();
    return new CertificateFingerprint(new RE2(".{2}", "g").match(upper)?.join(":") ?? upper);
  }

  toJSON(): string {
    return this.value;
  }
}
