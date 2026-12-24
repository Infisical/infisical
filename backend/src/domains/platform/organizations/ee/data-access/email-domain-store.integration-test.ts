import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { PgSqlLock } from "@app/keystore/keystore";

import { EmailDomain, EmailDomainStatus } from "../models/email-domain";
import { TEmailDomainStores } from "../services/dependencies";
import { EMAIL_DOMAIN_LOCK_IDS, PostgresEmailDomainLocks } from "./email-domain-locks";
import { EmailDomainStore } from "./email-domain-store";

describe("Email domain locks", () => {
  test("should take the key a pod of the previous release takes", () => {
    // Action
    const key = EMAIL_DOMAIN_LOCK_IDS.domainClaim();

    // Assert
    expect(key).toBe(PgSqlLock.EmailDomainCreationLock());
  });
});

describe("EmailDomainStore on Postgres", () => {
  const h = setupIntegration();

  const runner = () =>
    new TransactionRunner<TEmailDomainStores>(h.db, (trx, locks) => ({
      emailDomainStore: new EmailDomainStore(singleStoreConnection(trx)),
      emailDomainLocks: new PostgresEmailDomainLocks(trx),
      locks
    }));

  test("should store a domain and read it back by org and by name", async () => {
    // Setup
    const store = new EmailDomainStore(poolStoreConnection(h.db, () => h.db));
    const org = await h.factories.organization();
    const other = await h.factories.organization();
    const domain = EmailDomain.create({ orgId: org.id, domain: `${org.id}.example.com` });

    // Action
    const stored = await store.insert(domain);

    // Assert
    expect(stored.toJSON()).toMatchObject({ id: domain.id, status: EmailDomainStatus.Pending });
    expect((await store.findInOrg({ id: domain.id, orgId: org.id }))?.domain).toBe(domain.domain);
    expect(await store.findInOrg({ id: domain.id, orgId: other.id })).toBeNull();
    expect((await store.listByDomain(domain.domain)).map((d) => d.id)).toEqual([domain.id]);
    expect((await store.listByOrg(org.id)).map((d) => d.id)).toEqual([domain.id]);
  });

  test("should page every org's domains by name with the org's name, matched on either", async () => {
    // Setup
    const store = new EmailDomainStore(poolStoreConnection(h.db, () => h.db));
    const org = await h.factories.organization();
    const other = await h.factories.organization();
    const tag = randomUUID();
    await h
      .db(TableName.Organization)
      .where({ id: other.id })
      .update({ name: `named-${tag}` });
    await store.insert(EmailDomain.create({ orgId: org.id, domain: `b-${tag}.example.com` }));
    await store.insert(EmailDomain.create({ orgId: org.id, domain: `a-${tag}.example.com` }));
    await store.insert(EmailDomain.create({ orgId: other.id, domain: `${randomUUID()}.example.net` }));

    // Action
    const byDomain = await store.pageWithOrgNames({ offset: 0, limit: 1, searchTerm: `${tag}.EXAMPLE` });
    const byOrgName = await store.pageWithOrgNames({ offset: 0, limit: 10, searchTerm: `named-${tag}` });

    // Assert
    expect(byDomain.total).toBe(2);
    expect(byDomain.emailDomains.map((d) => d.emailDomain.domain)).toEqual([`a-${tag}.example.com`]);
    expect(byOrgName.emailDomains.map((d) => [d.emailDomain.orgId, d.orgName])).toEqual([[other.id, `named-${tag}`]]);
  });

  test("should save a verification and count it, and read whether the org enforces SSO", async () => {
    // Setup
    const store = new EmailDomainStore(poolStoreConnection(h.db, () => h.db));
    const org = await h.factories.organization();
    const domain = await store.insert(EmailDomain.create({ orgId: org.id, domain: `${org.id}.example.org` }));
    await h.db(TableName.Organization).where({ id: org.id }).update({ authEnforced: true });
    domain.startVerification();
    domain.confirm([domain.expectedRecordValue]);

    // Action
    const saved = await store.save(domain);

    // Assert
    expect(saved.isVerified).toBe(true);
    expect(saved.toJSON().verifiedAt).toBeInstanceOf(Date);
    expect(await store.countVerifiedInOrg(org.id)).toBe(1);
    expect(await store.isOrgAuthEnforced(org.id)).toBe(true);
  });

  test("should read the SSO flags of the orgs that exist and whether any of them verified a domain", async () => {
    // Setup
    const store = new EmailDomainStore(poolStoreConnection(h.db, () => h.db));
    const [scimOrg, enforcedOrg, plainOrg] = await Promise.all([
      h.factories.organization(),
      h.factories.organization(),
      h.factories.organization()
    ]);
    await h.db(TableName.Organization).where({ id: scimOrg.id }).update({ scimEnabled: true });
    await h.db(TableName.Organization).where({ id: enforcedOrg.id }).update({ authEnforced: true });
    const name = `${plainOrg.id}.flags.example.com`;
    const verified = await store.insert(EmailDomain.create({ orgId: enforcedOrg.id, domain: name }));
    verified.startVerification();
    verified.confirm([verified.expectedRecordValue]);
    await store.save(verified);
    await store.insert(EmailDomain.create({ orgId: plainOrg.id, domain: `${name}.pending` }));

    // Action
    const flags = await store.listOrgManagementFlags([scimOrg.id, enforcedOrg.id, plainOrg.id, randomUUID()]);

    // Assert
    expect(flags.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        { id: scimOrg.id, scimEnabled: true, authEnforced: false },
        { id: enforcedOrg.id, scimEnabled: false, authEnforced: true },
        { id: plainOrg.id, scimEnabled: false, authEnforced: false }
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
    expect(await store.listOrgManagementFlags([])).toEqual([]);
    expect(await store.isDomainVerifiedByAny({ domain: name, orgIds: [enforcedOrg.id] })).toBe(true);
    expect(await store.isDomainVerifiedByAny({ domain: name, orgIds: [plainOrg.id] })).toBe(false);
    expect(await store.isDomainVerifiedByAny({ domain: `${name}.pending`, orgIds: [plainOrg.id] })).toBe(false);
    expect(await store.isDomainVerifiedByAny({ domain: name, orgIds: [] })).toBe(false);
  });

  test("should let only one of two orgs claiming the same domain at once through", async () => {
    // Setup
    const [first, second] = await Promise.all([h.factories.organization(), h.factories.organization()]);
    const name = `${first.id}.race.example.com`;
    const claim = (orgId: string) =>
      runner().run(async ({ stores }) => {
        await stores.emailDomainLocks.domainClaim();
        const existing = await stores.emailDomainStore.listByDomain(name);
        const verified = EmailDomain.restore({
          ...EmailDomain.create({ orgId, domain: name }).toJSON(),
          status: EmailDomainStatus.Verified
        });
        if (existing.some((d) => d.isVerified)) throw new Error("taken");
        return stores.emailDomainStore.insert(verified);
      });

    // Action
    const results = await Promise.allSettled([claim(first.id), claim(second.id)]);

    // Assert
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rows = await h.db(TableName.EmailDomains).where({ domain: name, status: EmailDomainStatus.Verified });
    expect(rows).toHaveLength(1);
  });
});
