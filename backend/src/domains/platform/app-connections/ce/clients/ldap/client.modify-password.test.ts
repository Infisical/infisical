import { EventEmitter } from "node:events";

import type ldap from "@infisical/ldapjs";

import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";
import { FakeGatewayRoutingService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-routing-service";

import { TLdapConnectionConfig } from "../../models/providers/ldap/ldap-connection-types";
import {
  activeDirectoryPasswordChange,
  activeDirectoryPasswordReset,
  LdapClient,
  TLdapPasswordModifyTrace
} from "./client";

const { createClient } = vi.hoisted(() => ({ createClient: vi.fn() }));

vi.mock("@infisical/ldapjs", async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof ldap }>();
  return { default: { ...actual.default, createClient } };
});
vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  blockLocalAndPrivateIpAddresses: vi.fn(async () => undefined),
  buildSsrfSafeUrl: vi.fn(async (url: string) => ({ url }))
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isDevelopmentMode: false }) }));
vi.mock("@app/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

// The secret rotation's separator, built from its code point so formatting never turns it into a literal dash.
const EM_DASH = String.fromCodePoint(0x2014);
const ORIGIN_URL = "ldaps://dc1.corp.example.com";
const UPN = "svc-rotate@corp.example.com";
const USER_DN = "CN=svc-rotate,OU=Service Accounts,DC=corp,DC=example,DC=com";

type THostBehavior = {
  searchEntry?: string;
  searchError?: Error;
  modifyError?: Error;
};

type TDirectoryCall =
  | { op: "bind"; host: string; dn: string; password: string }
  | { op: "search"; host: string; base: string; options: ldap.SearchOptions }
  | { op: "modify"; host: string; dn: string; changes: ldap.Change[] | ldap.Change };

const referralError = (dn: string | undefined, referrals?: string[]) =>
  Object.assign(new Error("Referral"), {
    name: "ReferralError",
    code: 10,
    ...(dn !== undefined ? { dn } : {}),
    ...(referrals ? { referrals } : {})
  });

// Answers as the directory at each host would. A direct client is keyed by the host in its URL; a gateway client
// connects to localhost, so it is keyed by the host the gateway was last asked to reach.
const useDirectory = (behaviors: Record<string, THostBehavior>, gateway?: FakeGatewayConnectionService) => {
  const calls: TDirectoryCall[] = [];
  const clientUrls: string[] = [];

  createClient.mockImplementation(({ url }: { url: string }) => {
    clientUrls.push(url);
    const host = gateway ? (gateway.platformRequests.at(-1)?.targetHost ?? "") : new URL(url).hostname;
    const behavior = behaviors[host] ?? {};
    const client = Object.assign(new EventEmitter(), {
      connected: true,
      destroy: vi.fn(),
      bind: (dn: string, password: string, cb: (err: Error | null) => void) => {
        calls.push({ op: "bind", host, dn, password });
        cb(null);
      },
      search: (
        base: string,
        options: ldap.SearchOptions,
        cb: (err: Error | null, res: EventEmitter | null) => void
      ) => {
        calls.push({ op: "search", host, base, options });
        const res = new EventEmitter();
        cb(null, res);
        setImmediate(() => {
          if (behavior.searchError) {
            res.emit("error", behavior.searchError);
            return;
          }
          if (behavior.searchEntry) res.emit("searchEntry", { objectName: behavior.searchEntry });
          res.emit("end", { status: 0 });
        });
      },
      modify: (dn: string, changes: ldap.Change[] | ldap.Change, cb: (err: Error | null) => void) => {
        calls.push({ op: "modify", host, dn, changes });
        setImmediate(() => cb(behavior.modifyError ?? null));
      }
    });
    setImmediate(() => client.emit("connect"));
    return client;
  });

  return { calls, clientUrls };
};

const connectionConfig = (overrides: Partial<TLdapConnectionConfig> = {}) =>
  ({
    app: "ldap",
    method: "simple-bind",
    orgId: "org-id",
    credentials: {
      provider: "active-directory",
      url: ORIGIN_URL,
      dn: "svc-bind@corp.example.com",
      password: "bind-password",
      sslRejectUnauthorized: true
    },
    ...overrides
  }) as unknown as TLdapConnectionConfig;

const directClient = () =>
  new LdapClient(connectionConfig(), { gatewayConnectionService: new FakeGatewayConnectionService() });

const recordingTrace = () => {
  const events: { name: string; args: unknown[] }[] = [];
  const names: (keyof TLdapPasswordModifyTrace)[] = [
    "onSearchReferral",
    "onResolveDnError",
    "onModifyAttempt",
    "onSearchReferralCaptured",
    "onDnResolved",
    "onModifyReferralCaptured",
    "onModifyError",
    "onModifySucceeded",
    "onSucceededAfterReferrals",
    "onModifyFailed",
    "onMaxReferralHops",
    "onReferral",
    "onReferralLoop",
    "onFollowReferral"
  ];
  const trace = Object.fromEntries(
    names.map((name) => [name, (...args: unknown[]) => events.push({ name, args })])
  ) as TLdapPasswordModifyTrace;
  return { trace, events, names: () => events.map((event) => event.name) };
};

const unicodePwd = (password: string) => Buffer.from(`"${password}"`, "utf16le");

const modifyCalls = (calls: TDirectoryCall[]) =>
  calls.filter((call): call is Extract<TDirectoryCall, { op: "modify" }> => call.op === "modify");

beforeEach(() => {
  createClient.mockReset();
});

describe("Active Directory password changes", () => {
  test("a change deletes the current unicodePwd and adds the new one, each a quoted UTF-16LE value", () => {
    const [remove, add] = activeDirectoryPasswordChange("Old-Pass1", "New-Pass2");

    expect(remove.operation).toBe("delete");
    expect(remove.modification.type).toBe("unicodePwd");
    expect(remove.modification.buffers).toEqual([unicodePwd("Old-Pass1")]);
    expect(add.operation).toBe("add");
    expect(add.modification.type).toBe("unicodePwd");
    expect(add.modification.buffers).toEqual([unicodePwd("New-Pass2")]);
    expect(unicodePwd("ab")).toEqual(Buffer.from([0x22, 0x00, 0x61, 0x00, 0x62, 0x00, 0x22, 0x00]));
  });

  test("a reset replaces unicodePwd without the current value", () => {
    const reset = activeDirectoryPasswordReset("New-Pass2");

    expect(reset.operation).toBe("replace");
    expect(reset.modification.type).toBe("unicodePwd");
    expect(reset.modification.buffers).toEqual([unicodePwd("New-Pass2")]);
  });
});

describe("LdapClient.modifyPassword", () => {
  test("resolves a UPN to its DN, then modifies that entry with the changes as given", async () => {
    const { calls } = useDirectory({ "dc1.corp.example.com": { searchEntry: USER_DN } });
    const changes = activeDirectoryPasswordChange("Old-Pass1", "New-Pass2");

    await expect(directClient().modifyPassword({ dn: UPN, changes, errorSeparator: "--" })).resolves.toBeUndefined();

    expect(calls).toEqual([
      { op: "bind", host: "dc1.corp.example.com", dn: "svc-bind@corp.example.com", password: "bind-password" },
      {
        op: "search",
        host: "dc1.corp.example.com",
        base: "dc=corp,dc=example,dc=com",
        options: { filter: `(userPrincipalName=${UPN})`, scope: "sub", attributes: ["dn"] }
      },
      { op: "modify", host: "dc1.corp.example.com", dn: USER_DN, changes }
    ]);
  });

  test("modifies a DN directly, without searching for it", async () => {
    const { calls } = useDirectory({});
    const changes = activeDirectoryPasswordReset("New-Pass2");

    await directClient().modifyPassword({ dn: USER_DN, changes, errorSeparator: "--" });

    expect(calls.map((call) => call.op)).toEqual(["bind", "modify"]);
    expect(modifyCalls(calls)[0]).toMatchObject({ dn: USER_DN, changes });
  });

  test("calls the trace in order on a modify with no referral", async () => {
    useDirectory({ "dc1.corp.example.com": { searchEntry: USER_DN } });
    const { trace, events, names } = recordingTrace();

    await directClient().modifyPassword({
      dn: UPN,
      changes: activeDirectoryPasswordReset("x"),
      errorSeparator: "--",
      trace
    });

    expect(names()).toEqual(["onModifyAttempt", "onDnResolved", "onModifySucceeded"]);
    expect(events[0].args).toEqual([{ url: ORIGIN_URL, bindDn: "svc-bind@corp.example.com" }]);
    expect(events[1].args).toEqual([{ resolvedDn: USER_DN, url: ORIGIN_URL }]);
    expect(events[2].args).toEqual([{ url: ORIGIN_URL }]);
  });

  test("follows a modify referral to the host in its referral URL before the matched DN, keeping scheme and port", async () => {
    const { calls, clientUrls } = useDirectory({
      "dc1.corp.example.com": {
        modifyError: referralError("DC=emea,DC=corp,DC=example,DC=com", [
          "ldap://dc2.americas.corp.example.com:389/CN=svc-rotate,DC=americas,DC=corp,DC=example,DC=com"
        ])
      }
    });
    const { trace, events, names } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).resolves.toBe("ldaps://dc2.americas.corp.example.com:636");

    expect(clientUrls).toEqual([ORIGIN_URL, "ldaps://dc2.americas.corp.example.com:636"]);
    expect(modifyCalls(calls).map((call) => call.host)).toEqual([
      "dc1.corp.example.com",
      "dc2.americas.corp.example.com"
    ]);
    expect(names()).toEqual([
      "onModifyAttempt",
      "onDnResolved",
      "onModifyReferralCaptured",
      "onReferral",
      "onFollowReferral",
      "onModifyAttempt",
      "onDnResolved",
      "onModifySucceeded",
      "onSucceededAfterReferrals"
    ]);
    const referral = events.find((event) => event.name === "onModifyReferralCaptured")?.args[0];
    expect(referral).toMatchObject({ referralSource: "modify" });
    expect(events.find((event) => event.name === "onReferral")?.args[1]).toEqual({
      hop: 1,
      resolved: { target: "dc2.americas.corp.example.com", source: "referral URL" },
      currentUrl: ORIGIN_URL
    });
    expect(events.find((event) => event.name === "onFollowReferral")?.args[1]).toEqual({
      hop: 1,
      resolved: { target: "dc2.americas.corp.example.com", source: "referral URL" },
      referredUrl: "ldaps://dc2.americas.corp.example.com:636"
    });
    expect(events.at(-1)?.args).toEqual([{ totalHops: 1, finalUrl: "ldaps://dc2.americas.corp.example.com:636" }]);
  });

  test("follows the matched DN's domain when the referral has no URL", async () => {
    useDirectory({
      "dc1.corp.example.com": { modifyError: referralError("CN=svc-rotate,DC=emea,DC=corp,DC=example,DC=com", []) }
    });
    const { trace, events } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).resolves.toBe("ldaps://emea.corp.example.com:636");

    expect(events.find((event) => event.name === "onReferral")?.args[1]).toMatchObject({
      resolved: { target: "emea.corp.example.com", source: "matched DN" }
    });
  });

  test("follows a referral from the UPN search, falling back to the search base when it has no matched DN", async () => {
    const { calls } = useDirectory({
      "dc1.corp.example.com": { searchError: referralError(undefined) },
      "corp.example.com": { searchEntry: USER_DN }
    });
    const { trace, events, names } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: UPN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).resolves.toBe("ldaps://corp.example.com:636");

    expect(names().slice(0, 5)).toEqual([
      "onModifyAttempt",
      "onSearchReferral",
      "onSearchReferralCaptured",
      "onReferral",
      "onFollowReferral"
    ]);
    const searchReferral = events.find((event) => event.name === "onSearchReferral");
    expect(searchReferral?.args[0]).toMatchObject({
      dn: "dc=corp,dc=example,dc=com",
      referrals: [],
      referralSource: "search"
    });
    expect(searchReferral?.args[1]).toEqual({ searchBase: "dc=corp,dc=example,dc=com", upn: UPN });
    expect(modifyCalls(calls).map((call) => call.host)).toEqual(["corp.example.com"]);
  });

  test("refuses a referral back to a URL it already tried", async () => {
    const { calls } = useDirectory({
      "dc1.corp.example.com": { modifyError: referralError("", ["ldap://dc2.corp.example.com/"]) },
      "dc2.corp.example.com": { modifyError: referralError("", ["ldap://dc1.corp.example.com/"]) }
    });
    const { trace, events } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).rejects.toThrow(
      "Provider Modify Error: Referral chase loop detected -- referred URL ldaps://dc1.corp.example.com:636 was already visited"
    );

    expect(modifyCalls(calls)).toHaveLength(2);
    expect(events.find((event) => event.name === "onReferralLoop")?.args[1]).toEqual({
      referredUrl: "ldaps://dc1.corp.example.com:636",
      visitedUrls: ["ldaps://dc1.corp.example.com:636", "ldaps://dc2.corp.example.com:636"],
      resolved: { target: "dc1.corp.example.com", source: "referral URL" }
    });
  });

  test("stops after 10 referral hops, naming the last referral's DN", async () => {
    const behaviors = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        index === 0 ? "dc1.corp.example.com" : `hop${index}.corp.example.com`,
        { modifyError: referralError(`DC=hop${index + 1},DC=corp`, [`ldap://hop${index + 1}.corp.example.com/`]) }
      ])
    );
    const { calls } = useDirectory(behaviors);
    const { trace, events, names } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).rejects.toThrow(
      "Provider Modify Error: Maximum referral hops (10) exceeded -- last referral DN: DC=hop11,DC=corp"
    );

    expect(modifyCalls(calls)).toHaveLength(11);
    expect(names().filter((name) => name === "onFollowReferral")).toHaveLength(10);
    expect(events.find((event) => event.name === "onMaxReferralHops")?.args[1]).toEqual({
      maxHops: 10,
      lastUrl: "ldaps://hop10.corp.example.com:636"
    });
  });

  test("fails when a referral names neither a URL nor a domain", async () => {
    const { calls } = useDirectory({ "dc1.corp.example.com": { modifyError: referralError(undefined) } });
    const { trace, events } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).rejects.toThrow(
      "Provider Modify Error: Referral received but could not determine target -- referralUrls: [], matchedDN: "
    );

    expect(modifyCalls(calls)).toHaveLength(1);
    expect(events.find((event) => event.name === "onReferral")?.args[1]).toEqual({
      hop: 1,
      resolved: null,
      currentUrl: ORIGIN_URL
    });
  });

  test("refuses a referral outside the connection's root domain without binding to it", async () => {
    const { clientUrls } = useDirectory({
      "dc1.corp.example.com": { modifyError: referralError("", ["ldap://dc.attacker.test/"]) }
    });

    await expect(
      directClient().modifyPassword({ dn: USER_DN, changes: activeDirectoryPasswordReset("x"), errorSeparator: "--" })
    ).rejects.toThrow(
      `Referral domain 'dc.attacker.test' is outside the trust boundary of 'dc1.corp.example.com' ${EM_DASH} refusing to forward credentials`
    );

    expect(clientUrls).toEqual([ORIGIN_URL]);
  });

  test("names the referred URL when the modify fails after a referral", async () => {
    useDirectory({
      "dc1.corp.example.com": { modifyError: referralError("", ["ldap://dc2.corp.example.com/"]) },
      "dc2.corp.example.com": { modifyError: Object.assign(new Error("Constraint violation"), { code: 19 }) }
    });
    const { trace, events } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).rejects.toThrow(
      "Provider Modify Error: Referral chase to ldaps://dc2.corp.example.com:636 failed -- Constraint violation"
    );

    expect(events.find((event) => event.name === "onModifyError")?.args[1]).toEqual({
      userDn: USER_DN,
      url: "ldaps://dc2.corp.example.com:636"
    });
    expect(events.find((event) => event.name === "onModifyFailed")?.args[1]).toEqual({
      hop: 1,
      lastUrl: "ldaps://dc2.corp.example.com:636",
      referredUrl: "ldaps://dc2.corp.example.com:636"
    });
  });

  test("reports a UPN with no directory entry", async () => {
    useDirectory({ "dc1.corp.example.com": {} });

    await expect(
      directClient().modifyPassword({ dn: UPN, changes: activeDirectoryPasswordReset("x"), errorSeparator: "--" })
    ).rejects.toThrow(`Provider Modify Error -- Unable to resolve DN for ${UPN}.`);
  });

  test("reports a non-referral search error through onResolveDnError", async () => {
    useDirectory({ "dc1.corp.example.com": { searchError: new Error("Operations error") } });
    const { trace, names } = recordingTrace();

    await expect(
      directClient().modifyPassword({
        dn: UPN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--",
        trace
      })
    ).rejects.toThrow("Provider Modify Error -- Provider Resolve DN Error: Operations error");

    expect(names()).toEqual(["onModifyAttempt", "onResolveDnError", "onModifyFailed"]);
  });

  test.each(["--", EM_DASH])("puts the separator %j between the parts of every error", async (errorSeparator) => {
    useDirectory({
      "dc1.corp.example.com": { modifyError: Object.assign(new Error("Insufficient access"), { code: 50 }) },
      "dc2.corp.example.com": { modifyError: referralError("", ["ldap://dc1.corp.example.com/"]) },
      "dc3.corp.example.com": { modifyError: referralError(undefined) }
    });
    const modify = (url: string) =>
      new LdapClient(connectionConfig({ credentials: { ...connectionConfig().credentials, url } }), {
        gatewayConnectionService: new FakeGatewayConnectionService()
      }).modifyPassword({ dn: USER_DN, changes: activeDirectoryPasswordReset("x"), errorSeparator });

    await expect(modify(ORIGIN_URL)).rejects.toThrow(`Provider Modify Error ${errorSeparator} Insufficient access`);
    await expect(modify("ldaps://dc2.corp.example.com")).rejects.toThrow(
      `Provider Modify Error: Referral chase to ldaps://dc1.corp.example.com:636 failed ${errorSeparator} Insufficient access`
    );
    await expect(modify("ldaps://dc3.corp.example.com")).rejects.toThrow(
      `Provider Modify Error: Referral received but could not determine target ${errorSeparator} referralUrls: []`
    );
  });

  describe("through a gateway", () => {
    test("resolves a pool to a gateway and tunnels each hop to its own host", async () => {
      const gatewayConnectionService = new FakeGatewayConnectionService();
      const gatewayRoutingService = new FakeGatewayRoutingService().setPool("pool-1", [{ id: "gw-a" }]);
      const resolveEffectiveGatewayId = vi.spyOn(gatewayRoutingService, "resolveEffectiveGatewayId");
      const { calls, clientUrls } = useDirectory(
        {
          "dc1.corp.example.com": { modifyError: referralError("", ["ldap://dc2.corp.example.com/"]) },
          "dc2.corp.example.com": {}
        },
        gatewayConnectionService
      );

      await expect(
        new LdapClient(connectionConfig({ gatewayPoolId: "pool-1" }), {
          gatewayConnectionService,
          gatewayRoutingService
        }).modifyPassword({ dn: USER_DN, changes: activeDirectoryPasswordReset("x"), errorSeparator: "--" })
      ).resolves.toBe("ldaps://dc2.corp.example.com:636");

      expect(resolveEffectiveGatewayId).toHaveBeenCalledWith({ gatewayId: undefined, gatewayPoolId: "pool-1" });
      expect(resolveEffectiveGatewayId).toHaveBeenCalledTimes(2);
      expect(gatewayConnectionService.platformRequests).toEqual([
        { gatewayId: "gw-a", targetHost: "dc1.corp.example.com", targetPort: 636 },
        { gatewayId: "gw-a", targetHost: "dc2.corp.example.com", targetPort: 636 }
      ]);
      expect(gatewayConnectionService.proxyRequests.map((request) => request.gatewayId)).toEqual(["gw-a", "gw-a"]);
      expect(clientUrls).toEqual([
        `ldaps://localhost:${FakeGatewayConnectionService.proxyPort}`,
        `ldaps://localhost:${FakeGatewayConnectionService.proxyPort}`
      ]);
      expect(modifyCalls(calls).map((call) => call.host)).toEqual(["dc1.corp.example.com", "dc2.corp.example.com"]);
    });

    test("uses a directly configured gateway without a routing service", async () => {
      const gatewayConnectionService = new FakeGatewayConnectionService();
      useDirectory({ "dc1.corp.example.com": {} }, gatewayConnectionService);

      await new LdapClient(connectionConfig({ gatewayId: "gw-direct" }), { gatewayConnectionService }).modifyPassword({
        dn: USER_DN,
        changes: activeDirectoryPasswordReset("x"),
        errorSeparator: "--"
      });

      expect(gatewayConnectionService.platformRequests).toEqual([
        { gatewayId: "gw-direct", targetHost: "dc1.corp.example.com", targetPort: 636 }
      ]);
    });

    test("refuses a pool-backed connection when the caller passed no routing service", async () => {
      useDirectory({});

      await expect(
        new LdapClient(connectionConfig({ gatewayPoolId: "pool-1" }), {
          gatewayConnectionService: new FakeGatewayConnectionService()
        }).modifyPassword({ dn: USER_DN, changes: activeDirectoryPasswordReset("x"), errorSeparator: "--" })
      ).rejects.toThrow(
        "Provider Modify Error -- This LDAP connection uses a Gateway pool, which is not supported on this operation"
      );

      expect(createClient).not.toHaveBeenCalled();
    });
  });
});
