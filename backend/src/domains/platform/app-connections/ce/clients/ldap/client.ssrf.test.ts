import type { LookupAllOptions } from "node:dns";
import net from "node:net";

import ldapjs from "@infisical/ldapjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  connectTimeAnswer,
  installConnectTimeDns,
  INTERNAL_IP,
  PUBLIC_IP,
  REBIND_HOST,
  startTargetPair,
  TTargetPair
} from "@app/lib/validator/dns-rebinding.test-utils";

import { LdapProvider } from "../../models/providers/ldap/ldap-connection-enums";
import { TLdapConnectionConfig } from "../../models/providers/ldap/ldap-connection-types";
import { LdapClient } from "./client";

// The client connects to a name whose DNS answer changes after validation (see dns-rebinding.test-utils). The test
// opens real sockets and checks which address received them.
const { validationAnswer } = vi.hoisted(() => ({ validationAnswer: { addresses: ["127.0.0.1"] } }));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = (hostname: string, options: LookupAllOptions) =>
    hostname === "rebind.invalid"
      ? Promise.resolve(validationAnswer.addresses.map((address) => ({ address, family: 4 })))
      : actual.lookup(hostname, options);
  return { ...actual, lookup, default: { ...actual, lookup } };
});

// 127.0.0.1 plays the public address, so it has to pass the private-address check
vi.mock("@app/lib/ip/ipRange", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/ip/ipRange")>();
  return { ...actual, isPrivateIp: (ip: string) => ip !== "127.0.0.1" && actual.isPrivateIp(ip) };
});

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: vi.fn(async () => undefined)
}));

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const ignore = () => {};

describe("LDAP app connections under DNS rebinding", () => {
  let restoreDns: () => void;
  let targets: TTargetPair;

  beforeAll(async () => {
    restoreDns = installConnectTimeDns();
    targets = await startTargetPair(() => net.createServer((socket) => socket.destroy()));
  });

  afterAll(async () => {
    restoreDns();
    await targets.close();
  });

  beforeEach(() => {
    targets.hits.public = 0;
    targets.hits.internal = 0;
    validationAnswer.addresses = [PUBLIC_IP];
    connectTimeAnswer.address = INTERNAL_IP;
  });

  it("control: a client given the hostname follows the connect-time answer to the internal address", async () => {
    const client = ldapjs.createClient({ url: `ldap://${REBIND_HOST}:${targets.port}` });
    client.on("error", ignore);
    client.on("connectError", ignore);

    await targets.waitForHit("internal");
    client.destroy();

    expect(targets.hits.public).toBe(0);
  });

  it("the LDAP app connection connects only to the validated address", async () => {
    new LdapClient(
      {
        credentials: {
          provider: LdapProvider.ActiveDirectory,
          url: `ldap://${REBIND_HOST}:${targets.port}`,
          dn: "cn=admin",
          password: "password"
        }
      } as TLdapConnectionConfig,
      { gatewayConnectionService: {} as never }
    )
      .connect()
      .catch(ignore);

    await targets.waitForHit("public");

    expect(targets.hits.internal).toBe(0);
  });
});
