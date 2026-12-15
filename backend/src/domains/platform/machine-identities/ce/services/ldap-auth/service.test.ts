/* eslint-disable max-classes-per-file */
import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError, StateConflictError } from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { LockoutCache } from "../../data-access/lockout-cache";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TLdapUser } from "../../models/ldap-auth";
import { LOCKOUT_DEFAULTS } from "../../testing/auth-method-factories";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeAuthTemplateLinks } from "../../testing/fake-auth-template-links";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { FakeOutboundUrlGuard } from "../../testing/fake-outbound-clients";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AUTH_TEMPLATE_PLAN_MESSAGE } from "../auth-template-links/service";
import { AuthTemplateMethod, TIdentityLdapServer } from "../dependencies";
import { TLdapBindServer } from "./dependencies";
import { LdapAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// A literal public IP keeps the URL check off DNS.
vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

const AUTH_METHOD = IdentityAuthMethod.LDAP_AUTH;
const LDAP_URL = "ldap://8.8.8.8";
const PINNED_URL = "ldap://8.8.8.8:389";
const TEMPLATE_ID = "6d0b1b4e-2c55-4d1e-9a39-6f0c6a2f6c11";
const CLIENT = { ipAddress: "203.0.113.7" };
const LOCKED_MESSAGE = "This identity auth method is temporarily locked, please try again later";
const CONNECTION_FAILED_MESSAGE =
  "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct.";

const SETTINGS = {
  searchFilter: "(uid={{username}})",
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }],
  ...LOCKOUT_DEFAULTS
};

const MANUAL = { url: LDAP_URL, bindDN: "cn=admin,dc=example", bindPass: "admin-pass", searchBase: "dc=example" };

const passwordRefused = () => Object.assign(new Error("Invalid username/password"), { status: 401 });

class FakeLdapClient {
  readonly connectionTests: TIdentityLdapServer[] = [];

  readonly pinned: { url: string; ca?: string[] }[] = [];

  isConnected = true;

  pinError: Error | null = null;

  testConnection = async (server: TIdentityLdapServer) => {
    this.connectionTests.push(server);
    return this.isConnected;
  };

  pinTarget = async (url: string, tlsOptions: { ca?: string[] } | undefined) => {
    if (this.pinError) throw this.pinError;
    this.pinned.push({ url, ca: tlsOptions?.ca });
    return { url: `${url}:389`, tlsOptions };
  };
}

const seedLdapTemplate = (links: FakeAuthTemplateLinks, fields: Record<string, unknown>) =>
  links.seed({ id: TEMPLATE_ID, name: "corp-ldap", authMethod: AuthTemplateMethod.Ldap, fields });

// A concurrent edit of the template between its read and the lock check.
const changeTemplateOnLock = (links: FakeAuthTemplateLinks) => (templateId: string) => {
  const template = links.templates.get(templateId);
  if (template) links.templates.set(templateId, { ...template, updatedAt: new Date("2026-10-02T00:00:00Z") });
};

const build = async ({ plan = { ldap: true } }: { plan?: { ldap: boolean } } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const kms = new FakeKmsCore();
  const ldapClient = new FakeLdapClient();
  const authTemplateLinks = new FakeAuthTemplateLinks();
  const urlGuard = new FakeOutboundUrlGuard();
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, plan);
  const lockoutCache = new LockoutCache(new InMemoryKeyStore());
  const service = new LdapAuthService({
    ldapAuthStore: admin.stores.ldapAuthStore,
    identityStore: admin.stores.identityStore,
    ldapClient,
    outboundUrlGuard: urlGuard,
    authTemplateLinks,
    kmsDataKeyService: kms.kmsDataKeyService,
    licenseService,
    lockoutCache,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "ldap-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: [] });

  const markAttached = () => admin.seedManaged({ identity, orgId: ORG_ID, authMethods: [AUTH_METHOD] });

  const attach = async (settings: Partial<Parameters<LdapAuthService["attach"]>[0]> = {}) => {
    const attached = await service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...SETTINGS,
      ...MANUAL,
      ...settings
    });
    markAttached();
    return attached;
  };

  const decrypt = async (cipherTextBlob: Buffer) => {
    const { decryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    return decryptor({ cipherTextBlob }).toString();
  };

  const binds: TLdapBindServer[] = [];
  const login = (username: string, answer: () => Promise<TLdapUser>) =>
    service.login({
      identityId: identity.id,
      username,
      client: CLIENT,
      authenticate: async (server) => {
        binds.push(server);
        return answer();
      }
    });

  return {
    service,
    admin,
    identity,
    ldapClient,
    urlGuard,
    authTemplateLinks,
    licenseService,
    lockoutCache,
    loginService,
    markAttached,
    attach,
    decrypt,
    binds,
    login
  };
};

const refusalOf = (identity: Identity, reasonCode: string, message: string) => ({
  message,
  details: { reasonCode, identityId: identity.id, orgId: ORG_ID, identityName: identity.name }
});

describe("LdapAuthService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("login", () => {
    test("should bind to the pinned server with the decrypted service account and issue a token", async () => {
      // Setup
      const { attach, login, binds, ldapClient, loginService, identity } = await build();
      await attach({ ldapCaCertificate: "ca-pem" });

      // Action
      const result = await login("alice", async () => ({ uid: "alice", mail: "alice@example.com" }));

      // Assert
      expect(result.accessToken).toBeTruthy();
      expect(result.ldapUser).toEqual({ uid: "alice", mail: "alice@example.com" });
      expect(result.ldapAuth.identityId).toBe(identity.id);
      expect(ldapClient.pinned).toEqual([{ url: LDAP_URL, ca: ["ca-pem"] }]);
      expect(binds).toEqual([
        {
          url: PINNED_URL,
          bindDN: MANUAL.bindDN,
          bindCredentials: MANUAL.bindPass,
          searchBase: MANUAL.searchBase,
          searchFilter: SETTINGS.searchFilter,
          tlsOptions: { ca: ["ca-pem"] }
        }
      ]);
      expect(loginService.logins.map(({ authMethod }) => authMethod)).toEqual([AUTH_METHOD]);
    });

    test("should pass no TLS options when the config has no CA", async () => {
      // Setup
      const { attach, login, binds } = await build();
      await attach();

      // Action
      await login("alice", async () => ({ uid: "alice" }));

      // Assert
      expect(binds[0]).not.toHaveProperty("tlsOptions");
    });

    test("should answer 404 for an unknown identity", async () => {
      // Setup
      const { service } = await build();
      const identityId = "3c3f7a0e-5d4b-4a4e-8f2e-0d6b5c8a9e10";

      // Action
      const result = service.login({
        identityId,
        username: "alice",
        client: CLIENT,
        authenticate: async () => ({ uid: "alice" })
      });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "EntityNotFoundError",
        message: `Identity with ID '${identityId}' not found`
      });
    });

    test("should answer 404 for an identity without LDAP auth", async () => {
      // Setup
      const { login, identity } = await build();

      // Action
      const result = login("alice", async () => ({ uid: "alice" }));

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "EntityNotFoundError",
        message: `LDAP auth with ID '${identity.id}' not found`
      });
    });

    test("should refuse a wrong password as invalid credentials", async () => {
      // Setup
      const { attach, login, identity } = await build();
      await attach();

      // Action
      const result = login("alice", async () => {
        throw passwordRefused();
      });

      // Assert
      await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
      await expect(result).rejects.toMatchObject(refusalOf(identity, "invalid_credentials", "Invalid credentials"));
    });

    test("should refuse a user missing an allowed field as invalid credentials", async () => {
      // Setup
      const { attach, login, identity } = await build();
      await attach({ allowedFields: [{ key: "department", value: "engineering,platform" }] });

      // Action
      const missing = login("alice", async () => ({ uid: "alice" }));
      const mismatched = login("bob", async () => ({ uid: "bob", department: "sales" }));

      // Assert
      await expect(missing).rejects.toMatchObject(refusalOf(identity, "invalid_credentials", "Invalid credentials"));
      await expect(mismatched).rejects.toMatchObject(refusalOf(identity, "invalid_credentials", "Invalid credentials"));
    });

    test("should let in a user whose field holds one of the allowed values", async () => {
      // Setup
      const { attach, login } = await build();
      await attach({ allowedFields: [{ key: "department", value: "engineering,platform" }] });

      // Action
      const result = await login("alice", async () => ({ uid: "alice", department: "platform" }));

      // Assert
      expect(result.ldapUser.department).toBe("platform");
    });

    test("should lock a username out after the threshold and refuse it before binding", async () => {
      // Setup
      const { attach, login, binds, identity } = await build();
      await attach({ lockoutThreshold: 2 });
      const refuse = async (): Promise<TLdapUser> => {
        throw passwordRefused();
      };
      await expect(login("alice", refuse)).rejects.toMatchObject({ message: "Invalid credentials" });
      await expect(login("alice", refuse)).rejects.toMatchObject({ message: "Invalid credentials" });
      binds.length = 0;

      // Action
      const result = login("alice", async () => ({ uid: "alice" }));

      // Assert
      await expect(result).rejects.toMatchObject(refusalOf(identity, "temporarily_locked", LOCKED_MESSAGE));
      expect(binds).toEqual([]);
    });

    test("should count each username apart, case and padding ignored", async () => {
      // Setup
      const { attach, login } = await build();
      await attach({ lockoutThreshold: 1 });
      await expect(
        login("Alice ", async () => {
          throw passwordRefused();
        })
      ).rejects.toMatchObject({ message: "Invalid credentials" });

      // Action
      const sameUser = login("alice", async () => ({ uid: "alice" }));
      const otherUser = await login("bob", async () => ({ uid: "bob" }));

      // Assert
      await expect(sameUser).rejects.toMatchObject({ message: LOCKED_MESSAGE });
      expect(otherUser.ldapUser.uid).toBe("bob");
    });

    test("should clear the failure count on a successful login", async () => {
      // Setup
      const { attach, login, lockoutCache, identity } = await build();
      await attach({ lockoutThreshold: 2 });
      await expect(
        login("alice", async () => {
          throw passwordRefused();
        })
      ).rejects.toMatchObject({ message: "Invalid credentials" });

      // Action
      await login("alice", async () => ({ uid: "alice" }));

      // Assert
      expect(
        await lockoutCache.find({ identityId: identity.id, authMethod: AUTH_METHOD, slug: "alice" })
      ).toBeUndefined();
    });

    test("should never lock out when the lockout is off", async () => {
      // Setup
      const { attach, login } = await build();
      await attach({ lockoutEnabled: false, lockoutThreshold: 1 });
      const refuse = async (): Promise<TLdapUser> => {
        throw passwordRefused();
      };
      await expect(login("alice", refuse)).rejects.toMatchObject({ message: "Invalid credentials" });

      // Action
      const result = await login("alice", async () => ({ uid: "alice" }));

      // Assert
      expect(result.ldapUser.uid).toBe("alice");
    });

    test("should pass a directory error through without counting it", async () => {
      // Setup
      const { attach, login, lockoutCache, identity } = await build();
      await attach({ lockoutThreshold: 1 });
      const outage = new Error("connect ECONNREFUSED");

      // Action
      const result = login("alice", async () => {
        throw outage;
      });

      // Assert
      await expect(result).rejects.toBe(outage);
      expect(
        await lockoutCache.find({ identityId: identity.id, authMethod: AUTH_METHOD, slug: "alice" })
      ).toBeUndefined();
    });

    test("should count a server it may not reach as a refused bind, without binding", async () => {
      // Setup
      const { attach, login, binds, ldapClient, lockoutCache, identity } = await build();
      await attach({ lockoutThreshold: 1 });
      ldapClient.pinError = new Error("Local IPs not allowed as URL");

      // Action
      const result = login("alice", async () => ({ uid: "alice" }));

      // Assert
      await expect(result).rejects.toMatchObject(refusalOf(identity, "invalid_credentials", "Invalid credentials"));
      expect(binds).toEqual([]);
      expect(await lockoutCache.find({ identityId: identity.id, authMethod: AUTH_METHOD, slug: "alice" })).toEqual({
        lockedOut: true,
        failedAttempts: 1
      });
    });

    test("should refuse a login on a plan without LDAP", async () => {
      // Setup
      const { attach, login, licenseService } = await build();
      await attach();
      licenseService.setPlan(ORG_ID, { ldap: false });

      // Action
      const result = login("alice", async () => ({ uid: "alice" }));

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message:
          "Failed to login to identity due to plan restriction. Upgrade plan to login to use LDAP authentication."
      });
    });
  });

  describe("attach", () => {
    test("should test the connection and store the encrypted service account", async () => {
      // Setup
      const { attach, admin, ldapClient, decrypt, identity } = await build();

      // Action
      const attached = await attach({ ldapCaCertificate: "ca-pem" });

      // Assert
      expect(ldapClient.connectionTests).toEqual([
        { url: LDAP_URL, bindDN: MANUAL.bindDN, bindPass: MANUAL.bindPass, caCert: "ca-pem" }
      ]);
      expect(attached).toMatchObject({
        identityId: identity.id,
        orgId: ORG_ID,
        url: LDAP_URL,
        searchBase: MANUAL.searchBase,
        allowedFields: null,
        templateId: null
      });
      expect(await decrypt(attached.encryptedBindDN)).toBe(MANUAL.bindDN);
      expect(await decrypt(attached.encryptedBindPass)).toBe(MANUAL.bindPass);
      expect(await decrypt(attached.encryptedLdapCaCertificate as Buffer)).toBe("ca-pem");
      expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
      expect(admin.emitted.map((event) => event.data.change)).toEqual([IdentityAuthMethodChange.Added]);
    });

    test("should refuse a URL the outbound guard refuses, before testing the connection", async () => {
      // Setup
      const { attach, admin, ldapClient, urlGuard, identity } = await build();
      const refusal = new Error("Local IPs not allowed as URL");
      urlGuard.refused.set(LDAP_URL, refusal);

      // Action
      const result = attach();

      // Assert
      await expect(result).rejects.toBe(refusal);
      expect(ldapClient.connectionTests).toEqual([]);
      expect(await admin.stores.ldapAuthStore.findByIdentityId(identity.id)).toBeNull();
    });

    test("should refuse an identity that already has LDAP auth", async () => {
      // Setup
      const { attach } = await build();
      await attach();

      // Action
      const result = attach();

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "Failed to add LDAP Auth to already configured identity"
      });
    });

    test("should refuse on a plan without LDAP", async () => {
      // Setup
      const { attach } = await build({ plan: { ldap: false } });

      // Action
      const result = attach();

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "Failed to add LDAP Auth to identity due to plan restriction. Upgrade plan to add LDAP Auth."
      });
    });

    test("should refuse a manual config missing a connection field", async () => {
      // Setup
      const { attach } = await build();

      // Action
      const result = attach({ bindPass: undefined });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "Invalid request. Missing bind DN, bind pass, search base, or URL."
      });
    });

    test("should refuse a server it cannot bind to, and store nothing", async () => {
      // Setup
      const { attach, ldapClient, admin, identity } = await build();
      ldapClient.isConnected = false;

      // Action
      const result = attach();

      // Assert
      await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: CONNECTION_FAILED_MESSAGE });
      expect(await admin.stores.ldapAuthStore.findByIdentityId(identity.id)).toBeNull();
    });

    test("should copy a template's connection, testing it before the transaction and locking before the insert", async () => {
      // Setup
      const { service, identity, ldapClient, authTemplateLinks, decrypt } = await build();
      seedLdapTemplate(authTemplateLinks, { ...MANUAL, ldapCaCertificate: "template-ca" });
      const events: string[] = [];
      authTemplateLinks.onLock = (templateId) => events.push(`lock:${templateId}`);
      ldapClient.testConnection = async (server) => {
        events.push(`ldap-test after ${authTemplateLinks.resolved.length} resolve`);
        ldapClient.connectionTests.push(server);
        return true;
      };

      // Action
      const attached = await service.attach({
        actor: buildActor(),
        identityId: identity.id,
        templateId: TEMPLATE_ID,
        ...SETTINGS
      });

      // Assert
      expect(events).toEqual(["ldap-test after 1 resolve", `lock:${TEMPLATE_ID}`]);
      expect(attached).toMatchObject({ templateId: TEMPLATE_ID, url: LDAP_URL, searchBase: MANUAL.searchBase });
      expect(await decrypt(attached.encryptedBindPass)).toBe(MANUAL.bindPass);
      expect(await decrypt(attached.encryptedLdapCaCertificate as Buffer)).toBe("template-ca");
    });

    test("should refuse an attach when the template changed after it was read", async () => {
      // Setup
      const { service, identity, authTemplateLinks, admin } = await build();
      seedLdapTemplate(authTemplateLinks, MANUAL);
      authTemplateLinks.onLock = changeTemplateOnLock(authTemplateLinks);

      // Action
      const result = service.attach({
        actor: buildActor(),
        identityId: identity.id,
        templateId: TEMPLATE_ID,
        ...SETTINGS
      });

      // Assert
      await expect(result).rejects.toBeInstanceOf(StateConflictError);
      expect(await admin.stores.ldapAuthStore.findByIdentityId(identity.id)).toBeNull();
    });

    test("should refuse a template missing a connection field", async () => {
      // Setup
      const { service, identity, authTemplateLinks } = await build();
      seedLdapTemplate(authTemplateLinks, { url: LDAP_URL, bindDN: MANUAL.bindDN, searchBase: MANUAL.searchBase });

      // Action
      const result = service.attach({
        actor: buildActor(),
        identityId: identity.id,
        templateId: TEMPLATE_ID,
        ...SETTINGS
      });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message:
          "LDAP auth template 'corp-ldap' is missing a bind DN, bind password, search base, or URL. Update the template before attaching it to an identity."
      });
    });
  });

  describe("update", () => {
    test("should answer 404 for an identity without LDAP auth", async () => {
      // Setup
      const { service, identity } = await build();

      // Action
      const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "EntityNotFoundError",
        message: "The identity does not have LDAP Auth attached"
      });
    });

    test("should test the connection with the stored credentials for fields left out", async () => {
      // Setup
      const { service, attach, identity, ldapClient, admin } = await build();
      await attach({ ldapCaCertificate: "ca-pem" });
      ldapClient.connectionTests.length = 0;

      // Action
      const updated = await service.update({
        actor: buildActor(),
        identityId: identity.id,
        bindDN: "cn=reader,dc=example",
        accessTokenTTL: 60
      });

      // Assert
      expect(ldapClient.connectionTests).toEqual([
        { url: LDAP_URL, bindDN: "cn=reader,dc=example", bindPass: MANUAL.bindPass, caCert: "ca-pem" }
      ]);
      expect(updated.accessTokenTTL).toBe(60);
      expect(admin.emitted.map((event) => event.data.change)).toEqual([
        IdentityAuthMethodChange.Added,
        IdentityAuthMethodChange.Updated
      ]);
    });

    test("should keep a sent max TTL of 0 instead of checking the TTL against the stored max TTL", async () => {
      // Setup
      const { service, attach, identity } = await build();
      await attach();

      // Action
      const updated = await service.update({
        actor: buildActor(),
        identityId: identity.id,
        accessTokenTTL: 86400,
        accessTokenMaxTTL: 0
      });

      // Assert
      expect(updated).toMatchObject({ accessTokenTTL: 86400, accessTokenMaxTTL: 0 });
    });

    test("should refuse a TTL above the stored max TTL when the max TTL is left out", async () => {
      // Setup
      const { service, attach, identity, admin } = await build();
      await attach();

      // Action
      const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 86400 });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "Access token TTL cannot be greater than max TTL"
      });
      expect((await admin.stores.ldapAuthStore.findByIdentityId(identity.id))?.toJSON().accessTokenTTL).toBe(3600);
    });

    test("should skip the TTL check when the update sends no TTL", async () => {
      // Setup
      const { service, attach, identity } = await build();
      await attach({ accessTokenTTL: 86400, accessTokenMaxTTL: 0 });

      // Action
      const updated = await service.update({
        actor: buildActor(),
        identityId: identity.id,
        accessTokenNumUsesLimit: 3
      });

      // Assert
      expect(updated).toMatchObject({ accessTokenTTL: 86400, accessTokenMaxTTL: 0, accessTokenNumUsesLimit: 3 });
    });

    test("should refuse a new URL without a new bind password", async () => {
      // Setup
      const { service, attach, identity } = await build();
      await attach();

      // Action
      const result = service.update({ actor: buildActor(), identityId: identity.id, url: "ldap://8.8.4.4" });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message:
          "Changing the LDAP URL requires supplying bindPass, because the stored bind password cannot be read back. Send the bind password for the new server with this change."
      });
    });

    test("should lock the template whenever an update names one, since its values are copied again", async () => {
      // Setup
      const { service, attach, identity, authTemplateLinks, admin } = await build();
      await attach();
      seedLdapTemplate(authTemplateLinks, MANUAL);
      authTemplateLinks.onLock = changeTemplateOnLock(authTemplateLinks);

      // Action
      const result = service.update({ actor: buildActor(), identityId: identity.id, templateId: TEMPLATE_ID });

      // Assert
      await expect(result).rejects.toBeInstanceOf(StateConflictError);
      expect((await admin.stores.ldapAuthStore.findByIdentityId(identity.id))?.templateId).toBeNull();
    });

    test("should take no template lock on an update that names no template, and unlink the template", async () => {
      // Setup
      const { service, identity, authTemplateLinks, markAttached } = await build();
      seedLdapTemplate(authTemplateLinks, MANUAL);
      await service.attach({ actor: buildActor(), identityId: identity.id, templateId: TEMPLATE_ID, ...SETTINGS });
      markAttached();
      authTemplateLinks.resolved.length = 0;
      authTemplateLinks.locked.length = 0;

      // Action
      const updated = await service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

      // Assert
      expect(authTemplateLinks.resolved).toEqual([]);
      expect(authTemplateLinks.locked).toEqual([]);
      expect(updated.templateId).toBeNull();
    });

    test("should keep an identity linked to a template editable after the plan lost auth templates", async () => {
      // Setup
      const { service, identity, authTemplateLinks, markAttached } = await build();
      seedLdapTemplate(authTemplateLinks, MANUAL);
      await service.attach({ actor: buildActor(), identityId: identity.id, templateId: TEMPLATE_ID, ...SETTINGS });
      markAttached();
      authTemplateLinks.isPlanAllowed = false;

      // Action
      const updated = await service.update({
        actor: buildActor(),
        identityId: identity.id,
        templateId: TEMPLATE_ID,
        accessTokenTTL: 60
      });

      // Assert
      expect(updated).toMatchObject({ templateId: TEMPLATE_ID, accessTokenTTL: 60 });
      expect(authTemplateLinks.resolved.at(-1)).toMatchObject({ templateId: TEMPLATE_ID, isAlreadyLinked: true });
    });

    test("should refuse linking a different template once the plan lost auth templates", async () => {
      // Setup
      const { service, attach, identity, authTemplateLinks } = await build();
      await attach();
      seedLdapTemplate(authTemplateLinks, MANUAL);
      authTemplateLinks.isPlanAllowed = false;

      // Action
      const result = service.update({ actor: buildActor(), identityId: identity.id, templateId: TEMPLATE_ID });

      // Assert
      await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: AUTH_TEMPLATE_PLAN_MESSAGE });
    });
  });

  describe("get", () => {
    test("should answer the decrypted bind DN and CA", async () => {
      // Setup
      const { service, attach, identity, admin } = await build();
      await attach({ ldapCaCertificate: "ca-pem" });

      // Action
      const found = await service.get({ actor: buildActor(), identityId: identity.id });

      // Assert
      expect(found).toMatchObject({ bindDN: MANUAL.bindDN, ldapCaCertificate: "ca-pem", orgId: ORG_ID });
      expect(admin.checks.at(-1)).toEqual({ identityId: identity.id, action: OrgPermissionIdentityActions.Read });
    });

    test("should answer 400 for an identity without LDAP auth", async () => {
      // Setup
      const { service, identity } = await build();

      // Action
      const result = service.get({ actor: buildActor(), identityId: identity.id });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "The identity does not have LDAP Auth attached"
      });
    });
  });

  describe("revoke", () => {
    test("should delete the config", async () => {
      // Setup
      const { service, attach, identity, admin } = await build();
      await attach();

      // Action
      const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

      // Assert
      expect(revoked.identityId).toBe(identity.id);
      expect(await admin.stores.ldapAuthStore.findByIdentityId(identity.id)).toBeNull();
      expect(admin.emitted.at(-1)?.data.change).toBe(IdentityAuthMethodChange.Removed);
    });

    test("should answer 400 for an identity without LDAP auth", async () => {
      // Setup
      const { service, identity } = await build();

      // Action
      const result = service.revoke({ actor: buildActor(), identityId: identity.id });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "The identity does not have LDAP Auth attached"
      });
    });
  });

  describe("clearLockouts", () => {
    test("should clear every username's lockout", async () => {
      // Setup
      const { service, attach, login, identity, admin } = await build();
      await attach({ lockoutThreshold: 1 });
      const refuse = async (): Promise<TLdapUser> => {
        throw passwordRefused();
      };
      await expect(login("alice", refuse)).rejects.toMatchObject({ message: "Invalid credentials" });
      await expect(login("bob", refuse)).rejects.toMatchObject({ message: "Invalid credentials" });

      // Action
      const cleared = await service.clearLockouts({ actor: buildActor(), identityId: identity.id });

      // Assert
      expect(cleared).toEqual({ deleted: 2, identityId: identity.id, orgId: ORG_ID });
      expect(admin.checks.at(-1)).toEqual({ identityId: identity.id, action: OrgPermissionIdentityActions.Edit });
      expect((await login("alice", async () => ({ uid: "alice" }))).ldapUser.uid).toBe("alice");
    });

    test("should answer 400 for an identity without LDAP auth", async () => {
      // Setup
      const { service, identity } = await build();

      // Action
      const result = service.clearLockouts({ actor: buildActor(), identityId: identity.id });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "The identity does not have ldap auth"
      });
    });
  });
});
