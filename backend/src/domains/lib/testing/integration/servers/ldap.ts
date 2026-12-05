import ldapjs from "@infisical/ldapjs";
import { setTimeout as delay } from "node:timers/promises";
import { Wait } from "testcontainers";

import { container, startOnce } from "../harness";
import { randomId } from "../run";

const LDAP_IMAGE = "osixia/openldap:1.5.0";
const ROOT_DN = "dc=it,dc=test";
const ADMIN_DN = `cn=admin,${ROOT_DN}`;
const ADMIN_PASSWORD = "admin";

// The image runs slapd once to load its configuration and again to serve; the second start logs this, and an
// admin bind confirms the directory answers.
const READY_LOG = "slapd starting";
const READY_ATTEMPTS = 60;

export type TLdapTestServer = { host: string; port: number; containerId: string };

const startLdapServer = async (): Promise<TLdapTestServer> => {
  const started = await container(LDAP_IMAGE)
    .withEnvironment({
      LDAP_ORGANISATION: "it",
      LDAP_DOMAIN: "it.test",
      LDAP_ADMIN_PASSWORD: ADMIN_PASSWORD,
      LDAP_TLS: "false"
    })
    .withExposedPorts(389)
    .withWaitStrategy(Wait.forLogMessage(READY_LOG))
    .start();

  for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { exitCode } = await started.exec([
      "ldapwhoami",
      "-x",
      "-H",
      "ldap://localhost",
      "-D",
      ADMIN_DN,
      "-w",
      ADMIN_PASSWORD
    ]);
    if (exitCode === 0) {
      return { host: started.getHost(), port: started.getMappedPort(389), containerId: started.getId() };
    }
    // eslint-disable-next-line no-await-in-loop
    await delay(500);
  }
  throw new Error(`The LDAP server did not accept an admin bind after ${READY_ATTEMPTS} attempts`);
};

type TConnection = ldapjs.Client;

const connect = async (server: TLdapTestServer): Promise<TConnection> => {
  const client = ldapjs.createClient({ url: `ldap://${server.host}:${server.port}` });
  client.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    client.bind(ADMIN_DN, ADMIN_PASSWORD, (err) => (err ? reject(err) : resolve()));
  });
  return client;
};

const add = (client: TConnection, dn: string, entry: Record<string, string | string[]>) =>
  new Promise<void>((resolve, reject) => {
    client.add(dn, entry, (err) => (err ? reject(err) : resolve()));
  });

const remove = (client: TConnection, dn: string) =>
  new Promise<void>((resolve, reject) => {
    client.del(dn, (err) => (err ? reject(err) : resolve()));
  });

const listSubtree = (client: TConnection, base: string) =>
  new Promise<string[]>((resolve, reject) => {
    client.search(base, { scope: "sub", attributes: ["dn"] }, (err, res) => {
      if (err) return reject(err);
      const dns: string[] = [];
      res.on("searchEntry", (entry) => dns.push(entry.dn.toString()));
      res.on("error", reject);
      res.on("end", () => resolve(dns));
      return undefined;
    });
  });

// LDAP deletes only leaves, so children go before their parent: the deepest entries first.
const removeSubtree = async (server: TLdapTestServer, base: string) => {
  const client = await connect(server);
  try {
    const dns = await listSubtree(client, base);
    const deepestFirst = dns.sort((a, b) => b.split(",").length - a.split(",").length);
    for (const dn of deepestFirst) {
      // eslint-disable-next-line no-await-in-loop
      await remove(client, dn);
    }
  } finally {
    client.destroy();
  }
};

export type TLdapUserInput = {
  uid: string;
  password: string;
  mail?: string;
  givenName?: string;
  surname?: string;
};

export type TLdapDirectory = {
  host: string;
  port: number;
  url: string;
  // The service account a sign-in searches with.
  bindDN: string;
  bindPass: string;
  // This test's own subtree: users under `userBase`, groups under `groupBase`.
  baseDn: string;
  userBase: string;
  groupBase: string;
  addUser(input: TLdapUserInput): Promise<{ dn: string }>;
  addGroup(input: { cn: string; memberDns: string[] }): Promise<{ dn: string }>;
};

// A real OpenLDAP for tests of code that talks to a directory over the wire, with plain LDAP (no TLS). Each test
// gets a subtree no other test touches, so entries never collide, removed when the test finishes.
export const setupLdap = () => {
  let server: TLdapTestServer | undefined;
  beforeAll(async () => {
    server = await startOnce("ldap", startLdapServer);
  });

  return {
    async newDirectory(): Promise<TLdapDirectory> {
      const current = server!;
      const baseDn = `ou=t${randomId(8)},${ROOT_DN}`;
      const userBase = `ou=people,${baseDn}`;
      const groupBase = `ou=groups,${baseDn}`;

      const client = await connect(current);
      try {
        await add(client, baseDn, { objectClass: "organizationalUnit", ou: baseDn.split(",")[0].slice(3) });
        await add(client, userBase, { objectClass: "organizationalUnit", ou: "people" });
        await add(client, groupBase, { objectClass: "organizationalUnit", ou: "groups" });
      } finally {
        client.destroy();
      }
      onTestFinished(() => removeSubtree(current, baseDn));

      return {
        host: current.host,
        port: current.port,
        url: `ldap://${current.host}:${current.port}`,
        bindDN: ADMIN_DN,
        bindPass: ADMIN_PASSWORD,
        baseDn,
        userBase,
        groupBase,
        async addUser({ uid, password, mail, givenName, surname }) {
          const dn = `uid=${uid},${userBase}`;
          const connection = await connect(current);
          try {
            await add(connection, dn, {
              objectClass: "inetOrgPerson",
              uid,
              cn: uid,
              sn: surname ?? uid,
              userPassword: password,
              ...(mail ? { mail } : {}),
              ...(givenName ? { givenName } : {})
            });
          } finally {
            connection.destroy();
          }
          return { dn };
        },
        async addGroup({ cn, memberDns }) {
          const dn = `cn=${cn},${groupBase}`;
          const connection = await connect(current);
          try {
            await add(connection, dn, { objectClass: "groupOfNames", cn, member: memberDns });
          } finally {
            connection.destroy();
          }
          return { dn };
        }
      };
    }
  };
};
