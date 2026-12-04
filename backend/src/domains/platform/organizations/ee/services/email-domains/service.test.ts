import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { EmailDomain, EmailDomainStatus, EmailDomainVerificationError } from "../../models/email-domain";
import { InMemoryEmailDomainLocks } from "../../testing/in-memory-email-domain-locks";
import { InMemoryEmailDomainStore } from "../../testing/in-memory-email-domain-store";
import { TDnsClient, TEmailDomainStores } from "../dependencies";
import { EmailDomainService } from "./service";

class FakeDnsClient implements TDnsClient {
  records = new Map<string, string[]>();

  async lookupTxt(name: string) {
    return this.records.get(name) ?? null;
  }
}

const arrange = async ({ role = OrgMembershipRole.Admin, sso = true }: { role?: string; sso?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgPermissionService } = buildOrganizations({ ...accessControl, licenseService });
  const org = actorOrg();
  organizationStore.add(org);
  licenseService.setPlan(org.id, { samlSSO: sso });
  const userId = randomUUID();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId },
    roles: [{ role }]
  });
  const store = new InMemoryEmailDomainStore();
  const dnsClient = new FakeDnsClient();
  const runner = new InMemoryTransactionRunner<TEmailDomainStores>(
    {
      snapshot: () => new Map([...store.rows].map(([id, row]) => [id, structuredClone(row)])),
      restore: (snapshot) => {
        store.rows.clear();
        (snapshot as Map<string, ReturnType<EmailDomain["toJSON"]>>).forEach((row, id) => store.rows.set(id, row));
      }
    },
    (locks) => ({ emailDomainStore: store, emailDomainLocks: new InMemoryEmailDomainLocks(locks), locks })
  );
  const service = new EmailDomainService(orgPermissionService, licenseService, store, runner, dnsClient);
  const actor = () => actorContext({ principal: userPrincipal({ id: userId }), org });
  // A domain another org holds, in the given state.
  const otherOrgDomain = (domain: string, status: EmailDomainStatus) => {
    const record = { ...EmailDomain.create({ orgId: randomUUID(), domain }).toJSON(), status };
    store.rows.set(record.id, record);
    return record;
  };
  return { service, store, dnsClient, licenseService, org, actor, otherOrgDomain };
};

describe("EmailDomainService.createEmailDomain", () => {
  test("should store a pending domain, normalized, with the TXT record the org has to publish", async () => {
    // Setup
    const { service, store, actor, org } = await arrange();

    // Action
    const created = await service.createEmailDomain({ actor: actor(), domain: "  Example.COM " });

    // Assert
    expect(created).toMatchObject({ orgId: org.id, domain: "example.com", status: EmailDomainStatus.Pending });
    expect(created.verificationRecord.name).toBe("_infisical-verification.example.com");
    expect(created.verificationRecord.value).toMatch(/^infisical-domain-verification=[0-9a-f]{64}$/);
    expect(created).not.toHaveProperty("verificationCode");
    expect([...store.rows.values()]).toHaveLength(1);
  });

  test("should refuse on a plan without an SSO method and store nothing", async () => {
    // Setup
    const { service, store, actor } = await arrange({ sso: false });

    // Action
    const result = service.createEmailDomain({ actor: actor(), domain: "example.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to add email domain due to plan restriction. Upgrade plan to use email domain verification."
      })
    );
    expect(store.rows.size).toBe(0);
  });

  test("should refuse an actor whose role can't create email domains", async () => {
    // Setup
    const { service, store, actor } = await arrange({ role: OrgMembershipRole.NoAccess });

    // Action
    const result = service.createEmailDomain({ actor: actor(), domain: "example.com" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(store.rows.size).toBe(0);
  });

  test("should refuse a value that isn't a domain", async () => {
    // Setup
    const { service, actor } = await arrange();

    // Action
    const result = service.createEmailDomain({ actor: actor(), domain: "not a domain" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Invalid domain format. Please provide a valid domain name (e.g., company.com)."
      })
    );
  });

  test("should refuse a domain another org verified", async () => {
    // Setup
    const { service, actor, otherOrgDomain } = await arrange();
    otherOrgDomain("example.com", EmailDomainStatus.Verified);

    // Action
    const result = service.createEmailDomain({ actor: actor(), domain: "example.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "This domain is already verified by an organization." })
    );
  });

  test("should refuse a domain the org already has pending, and allow one only another org has pending", async () => {
    // Setup
    const { service, actor, otherOrgDomain } = await arrange();
    otherOrgDomain("shared.com", EmailDomainStatus.Pending);
    await service.createEmailDomain({ actor: actor(), domain: "mine.com" });

    // Action
    const again = service.createEmailDomain({ actor: actor(), domain: "mine.com" });
    const contested = await service.createEmailDomain({ actor: actor(), domain: "shared.com" });

    // Assert
    await expect(again).rejects.toThrow(
      new RuleViolationError({ message: "This domain is already pending verification or has expired." })
    );
    expect(contested.status).toBe(EmailDomainStatus.Pending);
  });
});

describe("EmailDomainService.verifyEmailDomain", () => {
  test("should verify the domain when the published TXT record matches", async () => {
    // Setup
    const { service, store, dnsClient, actor } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });
    dnsClient.records.set(created.verificationRecord.name, ["unrelated", created.verificationRecord.value]);

    // Action
    const verified = await service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    expect(verified.status).toBe(EmailDomainStatus.Verified);
    expect(verified.verifiedAt).toBeInstanceOf(Date);
    expect(store.rows.get(created.id)?.status).toBe(EmailDomainStatus.Verified);
  });

  test("should refuse a mismatched record by name and leave the domain pending", async () => {
    // Setup
    const { service, store, dnsClient, actor } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });
    dnsClient.records.set(created.verificationRecord.name, ["infisical-domain-verification=wrong"]);

    // Action
    const result = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    await expect(result).rejects.toMatchObject({ name: EmailDomainVerificationError.DnsRecordMismatch });
    expect(store.rows.get(created.id)?.status).toBe(EmailDomainStatus.Pending);
  });

  test("should refuse by name when the DNS lookup fails", async () => {
    // Setup
    const { service, actor } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });

    // Action
    const result = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: EmailDomainVerificationError.DnsLookupFailed,
      constructor: RuleViolationError
    });
  });

  test("should mark a domain whose code ran out as expired, and refuse it by name from then on", async () => {
    // Setup
    const { service, store, dnsClient, actor } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });
    store.rows.set(created.id, { ...store.rows.get(created.id)!, codeExpiresAt: new Date(Date.now() - 1000) });
    dnsClient.records.set(created.verificationRecord.name, [created.verificationRecord.value]);

    // Action
    const first = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });
    await expect(first).rejects.toMatchObject({ name: EmailDomainVerificationError.VerificationExpired });
    const second = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    await expect(second).rejects.toMatchObject({ name: EmailDomainVerificationError.VerificationExpired });
    expect(store.rows.get(created.id)?.status).toBe(EmailDomainStatus.Expired);
  });

  test("should answer an already verified domain as a conflict", async () => {
    // Setup
    const { service, dnsClient, actor } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });
    dnsClient.records.set(created.verificationRecord.name, [created.verificationRecord.value]);
    await service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Action
    const result = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    await expect(result).rejects.toThrow(
      new StateConflictError({ message: "Email domain 'example.com' is already verified." })
    );
  });

  test("should refuse by name when another org verified the domain first, leaving this one pending", async () => {
    // Setup
    const { service, store, dnsClient, actor, otherOrgDomain } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });
    dnsClient.records.set(created.verificationRecord.name, [created.verificationRecord.value]);
    otherOrgDomain("example.com", EmailDomainStatus.Verified);

    // Action
    const result = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    await expect(result).rejects.toMatchObject({ name: EmailDomainVerificationError.AlreadyVerified });
    expect(store.rows.get(created.id)?.status).toBe(EmailDomainStatus.Pending);
  });

  test("should refuse by name on a plan without an SSO method", async () => {
    // Setup
    const { service, licenseService, org, actor } = await arrange();
    const created = await service.createEmailDomain({ actor: actor(), domain: "example.com" });
    licenseService.setPlan(org.id, { samlSSO: false });

    // Action
    const result = service.verifyEmailDomain({ actor: actor(), emailDomainId: created.id });

    // Assert
    await expect(result).rejects.toMatchObject({ name: EmailDomainVerificationError.PlanRestricted });
  });

  test("should answer another org's domain as not found", async () => {
    // Setup
    const { service, actor, otherOrgDomain } = await arrange();
    const elsewhere = otherOrgDomain("example.com", EmailDomainStatus.Pending);

    // Action
    const result = service.verifyEmailDomain({ actor: actor(), emailDomainId: elsewhere.id });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Email domain not found." }));
  });
});

describe("EmailDomainService.deleteEmailDomain", () => {
  const verifiedDomains = async (names: string[]) => {
    const arranged = await arrange();
    const ids: string[] = [];
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      const created = await arranged.service.createEmailDomain({ actor: arranged.actor(), domain: name });
      arranged.dnsClient.records.set(created.verificationRecord.name, [created.verificationRecord.value]);
      // eslint-disable-next-line no-await-in-loop
      await arranged.service.verifyEmailDomain({ actor: arranged.actor(), emailDomainId: created.id });
      ids.push(created.id);
    }
    return { ...arranged, ids };
  };

  test("should refuse to delete the only verified domain while SSO is enforced", async () => {
    // Setup
    const { service, store, actor, org, ids } = await verifiedDomains(["example.com"]);
    store.authEnforcedOrgs.add(org.id);

    // Action
    const result = service.deleteEmailDomain({ actor: actor(), emailDomainId: ids[0] });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Email domain 'example.com' is the organization's only verified domain and SSO enforcement is on. Turn off SSO enforcement before deleting it."
      })
    );
    expect(store.rows.has(ids[0])).toBe(true);
  });

  test("should delete a verified domain under enforcement when another stays verified, returning it as it was", async () => {
    // Setup
    const { service, store, actor, org, ids } = await verifiedDomains(["example.com", "example.org"]);
    store.authEnforcedOrgs.add(org.id);

    // Action
    const deleted = await service.deleteEmailDomain({ actor: actor(), emailDomainId: ids[0] });

    // Assert
    expect(deleted).toMatchObject({ id: ids[0], domain: "example.com", status: EmailDomainStatus.Verified });
    expect(store.rows.has(ids[0])).toBe(false);
    expect(store.rows.has(ids[1])).toBe(true);
  });

  test("should let only one of two concurrent deletes take an enforced org's last two verified domains", async () => {
    // Setup
    const { service, store, actor, org, ids } = await verifiedDomains(["example.com", "example.org"]);
    store.authEnforcedOrgs.add(org.id);

    // Action
    const results = await Promise.allSettled(
      ids.map((emailDomainId) => service.deleteEmailDomain({ actor: actor(), emailDomainId }))
    );

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  test("should delete the only verified domain when SSO isn't enforced", async () => {
    // Setup
    const { service, store, actor, ids } = await verifiedDomains(["example.com"]);

    // Action
    await service.deleteEmailDomain({ actor: actor(), emailDomainId: ids[0] });

    // Assert
    expect(store.rows.size).toBe(0);
  });
});

describe("EmailDomainService.assignEmailDomainAsInstanceAdmin", () => {
  test("should store the domain verified at once, with no permission or plan behind it", async () => {
    // Setup
    const { service, store, org } = await arrange({ role: OrgMembershipRole.NoAccess, sso: false });

    // Action
    const assigned = await service.assignEmailDomainAsInstanceAdmin({ orgId: org.id, domain: " Example.COM " });

    // Assert
    expect(assigned).toMatchObject({
      orgId: org.id,
      domain: "example.com",
      status: EmailDomainStatus.Verified,
      verificationMethod: "admin",
      verificationRecordName: "_infisical-verification.example.com"
    });
    expect(assigned.verifiedAt).toBeInstanceOf(Date);
    expect(store.rows.get(assigned.id)?.status).toBe(EmailDomainStatus.Verified);
  });

  test("should refuse a domain an org already verified and store nothing", async () => {
    // Setup
    const { service, store, org, otherOrgDomain } = await arrange();
    otherOrgDomain("example.com", EmailDomainStatus.Verified);

    // Action
    const result = service.assignEmailDomainAsInstanceAdmin({ orgId: org.id, domain: "example.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "This domain is already verified by an organization." })
    );
    expect(store.rows.size).toBe(1);
  });

  test("should assign a domain the org itself still has pending", async () => {
    // Setup
    const { service, actor, org } = await arrange();
    await service.createEmailDomain({ actor: actor(), domain: "mine.com" });

    // Action
    const assigned = await service.assignEmailDomainAsInstanceAdmin({ orgId: org.id, domain: "mine.com" });

    // Assert
    expect(assigned.status).toBe(EmailDomainStatus.Verified);
  });
});

describe("EmailDomainService.deleteEmailDomainAsInstanceAdmin", () => {
  test("should delete another org's only verified domain even while SSO is enforced, returning it as it was", async () => {
    // Setup
    const { service, store, otherOrgDomain } = await arrange();
    const domain = otherOrgDomain("example.com", EmailDomainStatus.Verified);
    store.authEnforcedOrgs.add(domain.orgId);

    // Action
    const deleted = await service.deleteEmailDomainAsInstanceAdmin(domain.id);

    // Assert
    expect(deleted).toMatchObject({ id: domain.id, domain: "example.com", status: EmailDomainStatus.Verified });
    expect(store.rows.has(domain.id)).toBe(false);
  });

  test("should answer an unknown id as not found", async () => {
    // Setup
    const { service } = await arrange();
    const id = randomUUID();

    // Action
    const result = service.deleteEmailDomainAsInstanceAdmin(id);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Email domain with ID '${id}' not found` })
    );
  });
});
