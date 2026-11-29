import { randomUUID } from "node:crypto";

import { TEmailDomains } from "@app/db/schemas";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto";
import { asDate } from "@app/lib/fn/dates";
import { isValidEmailDomain } from "@app/lib/validator";

export type TEmailDomainRecord = TEmailDomains;

export enum EmailDomainStatus {
  Pending = "pending",
  Verified = "verified",
  Expired = "expired"
}

// Clients branch on these names (the Terraform provider retries on the DNS ones), so treat renames as breaking.
export enum EmailDomainVerificationError {
  DnsLookupFailed = "EMAIL_DOMAIN_DNS_LOOKUP_FAILED",
  DnsRecordMismatch = "EMAIL_DOMAIN_DNS_RECORD_MISMATCH",
  VerificationExpired = "EMAIL_DOMAIN_VERIFICATION_EXPIRED",
  PlanRestricted = "EMAIL_DOMAIN_PLAN_RESTRICTED",
  AlreadyVerified = "EMAIL_DOMAIN_ALREADY_VERIFIED"
}

const VERIFICATION_CODE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const DNS_RECORD_PREFIX = "_infisical-verification";
const DNS_TXT_VALUE_PREFIX = "infisical-domain-verification";

// A domain an org claims for its members' emails, proven by a DNS TXT record. Domains are unique across the
// instance once verified.
export class EmailDomain {
  private constructor(private record: TEmailDomainRecord) {}

  static normalize(domain: string): string {
    return domain.toLowerCase().trim();
  }

  static create({ orgId, domain }: { orgId: string; domain: string }, now: Date = new Date()): EmailDomain {
    const normalized = EmailDomain.normalize(domain);
    if (!isValidEmailDomain(normalized)) {
      throw new RuleViolationError({
        message: "Invalid domain format. Please provide a valid domain name (e.g., company.com)."
      });
    }
    return new EmailDomain({
      id: randomUUID(),
      orgId,
      domain: normalized,
      verificationMethod: "dns-txt",
      verificationCode: crypto.randomBytes(32).toString("hex"),
      verificationRecordName: `${DNS_RECORD_PREFIX}.${normalized}`,
      status: EmailDomainStatus.Pending,
      verifiedAt: null,
      codeExpiresAt: new Date(now.getTime() + VERIFICATION_CODE_EXPIRY_MS),
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TEmailDomainRecord): EmailDomain {
    return new EmailDomain({
      ...record,
      verifiedAt: asDate(record.verifiedAt),
      codeExpiresAt: asDate(record.codeExpiresAt),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  // Whether the domain can be claimed at all, given every org's record of it, checked under the claim lock.
  static assertClaimable(orgId: string, existing: EmailDomain[]): void {
    if (existing.some((domain) => domain.isVerified)) {
      throw new RuleViolationError({ message: "This domain is already verified by an organization." });
    }
    if (existing.some((domain) => domain.orgId === orgId)) {
      throw new RuleViolationError({ message: "This domain is already pending verification or has expired." });
    }
  }

  static verificationExpired(): RuleViolationError {
    return new RuleViolationError({
      name: EmailDomainVerificationError.VerificationExpired,
      message: "Verification code has expired. Please create a new domain verification request."
    });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get domain(): string {
    return this.record.domain;
  }

  get status(): string {
    return this.record.status;
  }

  get isVerified(): boolean {
    return this.record.status === EmailDomainStatus.Verified;
  }

  get verificationRecordName(): string {
    return this.record.verificationRecordName;
  }

  // The TXT value the org has to publish at verificationRecordName.
  get expectedRecordValue(): string {
    return `${DNS_TXT_VALUE_PREFIX}=${this.record.verificationCode}`;
  }

  // Before the DNS lookup. Returns false when the code ran out just now: the domain is then marked expired, for the
  // caller to save before it refuses with verificationExpired().
  startVerification(now: Date = new Date()): boolean {
    if (this.isVerified) {
      throw new StateConflictError({ message: `Email domain '${this.record.domain}' is already verified.` });
    }
    if (this.record.status === EmailDomainStatus.Expired) throw EmailDomain.verificationExpired();
    if (this.record.codeExpiresAt < now) {
      this.record = { ...this.record, status: EmailDomainStatus.Expired };
      return false;
    }
    return true;
  }

  // The TXT records found at verificationRecordName, each joined from its chunks.
  confirm(txtRecords: string[], now: Date = new Date()): void {
    if (!txtRecords.includes(this.expectedRecordValue)) {
      throw new RuleViolationError({
        name: EmailDomainVerificationError.DnsRecordMismatch,
        message: `DNS TXT record not found or value does not match. Expected a TXT record at ${this.record.verificationRecordName} with value: ${this.expectedRecordValue}`
      });
    }
    this.record = { ...this.record, status: EmailDomainStatus.Verified, verifiedAt: now };
  }

  toJSON(): TEmailDomainRecord {
    return { ...this.record };
  }
}
