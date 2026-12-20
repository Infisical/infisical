import type { TSessionActivityOption } from "../../ce/models/stream-event-payload";

// Products a stream can be scoped to. The product values match ProjectType, so a project's type is its product;
// "organization" covers logs with no project.
export enum AuditLogStreamProduct {
  SecretManager = "secret-manager",
  CertificateManager = "cert-manager",
  KMS = "kms",
  SecretScanning = "secret-scanning",
  PAM = "pam",
  AgentVault = "agent-vault",
  Organization = "organization"
}

// Frozen: the stored JSON of a stream's `filters` column, which old pods read too.
export type TStreamFiltersRecord = {
  products?: AuditLogStreamProduct[];
  pamSessionActivity?: TSessionActivityOption | null;
};

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

// Which logs a stream receives. No filters, or an empty products list, means every product's logs; session activity
// is opt-in and never implied. Keeps the stored JSON as is, frozen, so a write puts back exactly what was read.
export class StreamFilters {
  private constructor(private readonly record: TStreamFiltersRecord | null) {}

  static restore(record: TStreamFiltersRecord | null | undefined): StreamFilters {
    return new StreamFilters(record ? deepFreeze(structuredClone(record)) : null);
  }

  // The product of a log, or null when its project is unknown, which only an unfiltered stream receives.
  static productOf(
    log: { projectId?: string | null },
    projectTypeById: ReadonlyMap<string, string>
  ): AuditLogStreamProduct | null {
    if (!log.projectId) return AuditLogStreamProduct.Organization;
    return (projectTypeById.get(log.projectId) as AuditLogStreamProduct | undefined) ?? null;
  }

  get hasProductFilter(): boolean {
    return (this.record?.products?.length ?? 0) > 0;
  }

  get sessionActivity(): TSessionActivityOption | null {
    return this.record?.pamSessionActivity ?? null;
  }

  get receivesSessionActivity(): boolean {
    return Boolean(this.sessionActivity);
  }

  matches(product: AuditLogStreamProduct | null): boolean {
    const products = this.record?.products;
    if (!products || products.length === 0) return true;
    if (product === null) return false;
    return products.includes(product);
  }

  toJSON(): TStreamFiltersRecord | null {
    return this.record;
  }
}
