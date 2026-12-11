import LdapAuth from "ldapauth-fork";
import { describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { setupLdap } from "@app/domains/lib/testing/integration";

import { LdapClient } from "./client";

// The harness never initialises the instance config, which the address checks read. Development mode skips them,
// as it does for a developer's local directory; the checks themselves are covered by client.ssrf.test.ts.
vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDevelopmentMode: true, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

vi.mock("@app/ee/services/dynamic-secret/dynamic-secret-fns", () => ({
  verifyHostInputValidity: vi.fn(async () => undefined)
}));

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const ldapClient = new LdapClient({ isCloud: false });

type TLdapUser = { uid: string; mail?: string; dn: string };

const authenticate = (auth: LdapAuth, username: string, password: string) =>
  new Promise<TLdapUser>((resolve, reject) => {
    auth.authenticate(username, password, (err: Error | string | null, user: TLdapUser) => {
      if (err) reject(typeof err === "string" ? new Error(err) : err);
      else resolve(user);
    });
  });

describe("LdapClient against a directory", () => {
  const ldap = setupLdap();

  test("should report a service account that binds as connected over plain LDAP", async () => {
    // Setup
    const directory = await ldap.newDirectory();

    // Action
    const connected = await ldapClient.testConnection({
      url: directory.url,
      bindDN: directory.bindDN,
      bindPass: directory.bindPass
    });

    // Assert
    expect(connected).toBe(true);
  });

  test("should report a bind the directory refuses as not connected", async () => {
    // Setup
    const directory = await ldap.newDirectory();

    // Action
    const connected = await ldapClient.testConnection({
      url: directory.url,
      bindDN: directory.bindDN,
      bindPass: "wrong-password"
    });

    // Assert
    expect(connected).toBe(false);
  });

  test("should report a server nothing listens on as not connected", async () => {
    // Setup
    const directory = await ldap.newDirectory();

    // Action
    const connected = await ldapClient.testConnection({
      url: `ldap://${directory.host}:1`,
      bindDN: directory.bindDN,
      bindPass: directory.bindPass
    });

    // Assert
    expect(connected).toBe(false);
  });

  test("should refuse TLS material that does not parse before connecting", async () => {
    // Setup
    const directory = await ldap.newDirectory();

    // Action
    const result = ldapClient.testConnection({
      url: directory.url,
      bindDN: directory.bindDN,
      bindPass: directory.bindPass,
      caCert: "not a pem"
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("should return the DN and CN of each group matching the filter", async () => {
    // Setup
    const directory = await ldap.newDirectory();
    const jane = await directory.addUser({ uid: "jane", password: "pw" });
    const engineering = await directory.addGroup({ cn: "Engineering", memberDns: [jane.dn] });
    await directory.addGroup({ cn: "Sales", memberDns: [jane.dn] });

    // Action
    const groups = await ldapClient.searchGroups(directory, {
      filter: `(member=${jane.dn})`,
      base: directory.groupBase
    });

    // Assert
    expect(groups.map((group) => group.cn).sort()).toEqual(["Engineering", "Sales"]);
    expect(groups).toContainEqual({ dn: engineering.dn, cn: "Engineering" });
  });

  test("should return only the groups the filter matches", async () => {
    // Setup
    const directory = await ldap.newDirectory();
    const jane = await directory.addUser({ uid: "jane", password: "pw" });
    const john = await directory.addUser({ uid: "john", password: "pw" });
    await directory.addGroup({ cn: "janes", memberDns: [jane.dn] });
    await directory.addGroup({ cn: "johns", memberDns: [john.dn] });

    // Action
    const groups = await ldapClient.searchGroups(directory, {
      filter: `(member=${john.dn})`,
      base: directory.groupBase
    });

    // Assert
    expect(groups.map((group) => group.cn)).toEqual(["johns"]);
  });

  test("should return no groups when none matches", async () => {
    // Setup
    const directory = await ldap.newDirectory();

    // Action
    const groups = await ldapClient.searchGroups(directory, { filter: "(cn=missing)", base: directory.groupBase });

    // Assert
    expect(groups).toEqual([]);
  });

  test("should reject with the directory's error when the search base does not exist", async () => {
    // Setup
    const directory = await ldap.newDirectory();

    // Action
    const result = ldapClient.searchGroups(directory, {
      filter: "(cn=*)",
      base: `ou=nowhere,${directory.baseDn}`
    });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "NoSuchObjectError" });
  });

  test("should not see another test's groups", async () => {
    // Setup
    const first = await ldap.newDirectory();
    const second = await ldap.newDirectory();
    const jane = await first.addUser({ uid: "jane", password: "pw" });
    await first.addGroup({ cn: "private", memberDns: [jane.dn] });

    // Action
    const groups = await ldapClient.searchGroups(second, { filter: "(cn=*)", base: second.groupBase });

    // Assert
    expect(groups).toEqual([]);
  });

  describe("sign-in options handed to the LDAP library", () => {
    const authFor = async (directory: Awaited<ReturnType<typeof ldap.newDirectory>>) => {
      const { url, tlsOptions } = await ldapClient.pinTarget(directory.url, ldapClient.buildTlsOptions(directory));
      return new LdapAuth({
        url,
        bindDN: directory.bindDN,
        bindCredentials: directory.bindPass,
        searchBase: directory.userBase,
        searchFilter: "(uid={{username}})",
        ...(tlsOptions ? { tlsOptions } : {})
      });
    };

    test("should find a user by search and bind as them with their own password", async () => {
      // Setup
      const directory = await ldap.newDirectory();
      await directory.addUser({ uid: "jane", password: "jane-pw", mail: "jane@example.com" });
      const auth = await authFor(directory);

      // Action
      const user = await authenticate(auth, "jane", "jane-pw").finally(() => auth.close(() => {}));

      // Assert
      expect(user).toMatchObject({ uid: "jane", mail: "jane@example.com", dn: `uid=jane,${directory.userBase}` });
    });

    test("should refuse a user's wrong password", async () => {
      // Setup
      const directory = await ldap.newDirectory();
      await directory.addUser({ uid: "jane", password: "jane-pw" });
      const auth = await authFor(directory);

      // Action
      const result = authenticate(auth, "jane", "not-jane-pw").finally(() => auth.close(() => {}));

      // Assert
      await expect(result).rejects.toMatchObject({ name: "InvalidCredentialsError" });
    });

    test("should find no user the directory does not hold", async () => {
      // Setup
      const directory = await ldap.newDirectory();
      const auth = await authFor(directory);

      // Action
      const result = authenticate(auth, "ghost", "pw").finally(() => auth.close(() => {}));

      // Assert
      await expect(result).rejects.toThrow(/no such user/i);
    });

    test("should not send TLS options when the server has no TLS material", async () => {
      // Setup
      const directory = await ldap.newDirectory();

      // Action
      const target = await ldapClient.pinTarget(directory.url, ldapClient.buildTlsOptions(directory));

      // Assert
      expect(target).toEqual({ url: directory.url, tlsOptions: undefined });
    });
  });
});
