export type TPkiUsageCounts = {
  cas: number;
  internalCas: number;
  activeCertificates: number;
  wildcardCertificates: number;
};

export class PkiOrgUsage {
  private constructor(private readonly counts: TPkiUsageCounts) {}

  static from(counts: TPkiUsageCounts): PkiOrgUsage {
    return new PkiOrgUsage(counts);
  }

  toGroupProperties(countedAt: Date): Record<string, unknown> {
    return {
      pki_active_certificates: this.counts.activeCertificates,
      pki_wildcard_certificates: this.counts.wildcardCertificates,
      pki_internal_cas: this.counts.internalCas,
      pki_cas: this.counts.cas,
      pki_usage_counted_at: countedAt.toISOString()
    };
  }
}
