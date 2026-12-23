// Bounded exhaustive check of the Windows Certificate Store sync against a simulated server that holds things the
// sync was never told about: another site on a shared SSL entry, an admin's binding, Remote Desktop using a copy by
// thumbprint, a second sync and a second server. It runs the real syncCertificates and removeCertificates through
// every order of the ACTIONS below up to DEPTH steps and, after each step, compares everything the settings don't name
// before and after, and checks each deleted copy against the conditions for deleting it.
// Every action and the simulated server change the world they are handed; each step runs on its own copy.
/* eslint-disable no-param-reassign */
import nodeCrypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { WinRMClient } from "@app/domains/platform/app-connections/ce/module";

import { PkiSyncError } from "../pki-sync-errors";
import { TCertificateMap, TPkiSyncSyncResult, TPkiSyncWithCredentials } from "../pki-sync-types";
import { IIS_APP_ID, WINDOWS_RUN_COMMAND_MAX_CHARS } from "./windows-certificate-store-pki-sync-constants";
import { windowsCertificateStorePkiSyncFactory } from "./windows-certificate-store-pki-sync-fns";
import { STORE_SYNC_RESULT_MARKER } from "./windows-certificate-store-pki-sync-script";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
const executeWinRM = vi.fn<(operation: unknown) => Promise<unknown>>();

beforeEach(() => {
  vi.spyOn(WinRMClient.prototype, "execute").mockImplementation((operation) => executeWinRM(operation) as never);
});
vi.mock("../pki-sync-winrm-target-fns", () => ({
  buildWinRMTarget: vi.fn(async () => ({ credentials: { host: "web-01" }, gatewayId: "gateway" }))
}));
vi.mock("@app/services/certificate/certificate-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/certificate/certificate-fns")>()),
  generatePkcs12FromCertificate: vi.fn(async () => Buffer.from("pfx"))
}));

const DEPTH = Number(process.env.STORE_SYNC_VERIFY_DEPTH ?? 4);

type TBinding = { siteName: string; ipAddress: string; port: number; hostname: string; sni: boolean };
const SHOP_SNI = { siteName: "shop", ipAddress: "*", port: 443, hostname: "shop.example.com", sni: true };
const SHOP = { siteName: "shop", ipAddress: "*", port: 443, hostname: "", sni: false };
const BLOG = { siteName: "blog", ipAddress: "*", port: 443, hostname: "", sni: false };
const SHOP_HOST = { siteName: "shop", ipAddress: "*", port: 443, hostname: "www.example.com", sni: false };
// Shop without SNI shares Blog's 0.0.0.0:443 entry, so the sync must refuse it unless Blog is listed too. Shop with
// no host name has Blog's IP address, port and host name, so once Blog's entry serves the sync's certificate the
// install must refuse to create it.
const BINDING_SETS: TBinding[][] = [[], [SHOP_SNI], [SHOP_HOST, BLOG], [SHOP], [BLOG]];
const ACCOUNT_SETS: string[][] = [[], ["IIS_IUSRS"]];

// a is linked from the start, b renews a, and c can be added.
type TCertId = "a" | "b" | "c";
type TEntry = { thumb: string; appId: string; settings: string };
type TCopy = { readers: string[]; name: string };
type TServer = {
  store: Record<string, TCopy>;
  ssl: Record<string, TEntry>;
  web: string[];
  // The copy Remote Desktop serves, by thumbprint.
  rdp: string | null;
  // What happened, which the record may or may not know: the copies the sync imported on this server.
  imported: string[];
};
type TWorld = {
  record: unknown;
  rows: { id: string; certificateId: TCertId; externalIdentifier: string | null }[];
  certs: Record<TCertId, { exists: boolean; active: boolean; renewedBy: TCertId | null }>;
  bindingSet: number;
  accountSet: number;
  canRemove: boolean;
  at: "one" | "two";
  servers: Record<"one" | "two", TServer>;
  // The post-sync command points Remote Desktop at {{thumbprint}}.
  postSync: boolean;
  // Another Windows Server Certificate Store sync on server one links a.
  otherHoldsA: boolean;
};
type TFault =
  | "none"
  | "keyFails"
  | "installAfterImport"
  | "swapRefused"
  | "installLost"
  | "removeLost"
  | "postSyncFails";

const SERVER_IDS = { one: "guid-one|web-01", two: "guid-two|web-02" } as const;
const FOREIGN = "F".repeat(40);
const INTRANET_KEY = "ipport=0.0.0.0:8443";
const GATEWAY_LOST = "The Gateway stopped the command after 90 seconds.";
const INSTALL_FIELDS = [
  "accounts",
  "allowExport",
  "bindings",
  "chain",
  "friendlyName",
  "keyName",
  "pfx",
  "store",
  "thumbprint"
];

// The public key a server's key command reports.
const SERVER_KEY = (() => {
  const jwk = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey.export({ format: "jwk" });
  return {
    build: 26100,
    modulus: Buffer.from(jwk.n as string, "base64url").toString("base64"),
    exponent: Buffer.from(jwk.e as string, "base64url").toString("base64")
  };
})();

const issued = {} as Record<TCertId, { cert: string; privateKey: string; thumbprint: string }>;

const sslKey = (b: TBinding) =>
  b.sni ? `hostnameport=${b.hostname}:${b.port}` : `ipport=${b.ipAddress === "*" ? "0.0.0.0" : b.ipAddress}:${b.port}`;
const webKey = (b: TBinding) => `${b.siteName}|${b.ipAddress}:${b.port}:${b.hostname}|${b.sni ? 1 : 0}`;
const bindingOf = (key: string): TBinding => {
  const [siteName, info, sni] = key.split("|");
  const [ipAddress, port, hostname] = info.split(":");
  return { siteName, ipAddress, port: Number(port), hostname, sni: sni === "1" };
};
// The IIS bindings an HTTP.sys entry serves, as Get-HttpsBindingsByEntry works it out: a connection takes the entry for
// its address, else the one for its SNI name, else 0.0.0.0's.
const bindingsServedBy = (server: TServer, key: string, extra: { keys: string[]; web: string[] }) => {
  const keys = [...new Set([...Object.keys(server.ssl), ...extra.keys])];
  const all = [...new Set([...server.web, ...extra.web])];
  return all.filter((w) => {
    const b = bindingOf(w);
    const addresses = [b.ipAddress === "*" ? "0.0.0.0" : b.ipAddress];
    return addresses.some(
      (address) =>
        ([`ipport=${address}:${b.port}`, ...(b.hostname ? [`hostnameport=${b.hostname}:${b.port}`] : [])].find((k) =>
          keys.includes(k)
        ) ?? `ipport=0.0.0.0:${b.port}`) === key
    );
  });
};

const servedTo = (server: TServer, w: string) => {
  const b = bindingOf(w);
  const address = b.ipAddress === "*" ? "0.0.0.0" : b.ipAddress;
  const key =
    [`ipport=${address}:${b.port}`, ...(b.hostname ? [`hostnameport=${b.hostname}:${b.port}`] : [])].find(
      (k) => server.ssl[k]
    ) ?? `ipport=0.0.0.0:${b.port}`;
  return server.ssl[key]?.thumb ?? null;
};

const initialWorld = (): TWorld => ({
  record: null,
  rows: [{ id: "row-a", certificateId: "a", externalIdentifier: null }],
  certs: {
    a: { exists: true, active: true, renewedBy: null },
    b: { exists: false, active: false, renewedBy: null },
    c: { exists: true, active: true, renewedBy: null }
  },
  bindingSet: 0,
  accountSet: 0,
  canRemove: true,
  at: "one",
  servers: {
    // Blog serves a certificate IIS set on 0.0.0.0:443, with client certificate negotiation on; Intranet on *:8443
    // serves another.
    one: {
      store: { [FOREIGN]: { readers: [], name: "blog" } },
      ssl: {
        "ipport=0.0.0.0:443": { thumb: FOREIGN, appId: IIS_APP_ID, settings: "clientcertnegotiation=enable" },
        [INTRANET_KEY]: { thumb: FOREIGN, appId: IIS_APP_ID, settings: "" }
      },
      web: [webKey(BLOG), "intranet|*:8443:|0"],
      rdp: null,
      imported: []
    },
    // Server two already serves a on Shop's SNI binding, from a copy an admin imported and gave IIS_IUSRS Read on.
    two: {
      store: issued.a ? { [issued.a.thumbprint]: { readers: ["IIS_IUSRS"], name: "admin" } } : {},
      ssl: issued.a ? { [sslKey(SHOP_SNI)]: { thumb: issued.a.thumbprint, appId: IIS_APP_ID, settings: "" } } : {},
      web: [webKey(SHOP_SNI)],
      rdp: null,
      imported: []
    }
  },
  postSync: false,
  otherHoldsA: false
});

class ScriptExit extends Error {
  constructor(
    message: string,
    public report: Record<string, unknown>
  ) {
    super(message);
  }
}

// What a step did, for the checks that run after it.
type TStep = {
  fault: TFault;
  deleted: { thumbprint: string; at: "one" | "two" }[];
  postSyncFailed: boolean;
  postSyncRan: boolean;
  commands: string[];
  problems: string[];
  results: TPkiSyncSyncResult[];
  refusal?: string;
};
const newStep = (fault: TFault): TStep => ({
  fault,
  deleted: [],
  postSyncFailed: false,
  postSyncRan: false,
  commands: [],
  problems: [],
  results: []
});

const reached = {
  refusedSharedEntry: 0,
  refusedDuplicateBinding: 0,
  deletions: 0,
  namedStillServed: 0,
  namedHeldElsewhere: 0,
  otherServerRuns: 0,
  postSyncMoves: 0,
  unreadableRecord: 0,
  overlappingRuns: 0,
  rdpBlindSpot: 0,
  putBack: 0,
  refusedServedRemoval: 0
};
// Copies the sync imported that a run overlapping another left out of the record.
let overlapLeaks = 0;

// INSTALL_STEPS in windows-certificate-store-pki-sync-script.ts, reduced to what reaches the server.
const simulateInstall = (server: TServer, input: Record<string, unknown>, fault: TFault) => {
  const thumb = input.thumbprint as string;
  const listed = (input.bindings as [string, string, number, string, number][]).map(
    ([siteName, ipAddress, port, hostname, sni]) => ({ siteName, ipAddress, port, hostname, sni: sni === 1 })
  );
  let imported = false;
  const exit = (message: string) => new ScriptExit(message, { imported });
  const infoOf = (w: string) => w.split("|")[1];
  const duplicate = listed
    .filter((b) => !server.web.some((w) => bindingOf(w).siteName === b.siteName && infoOf(w) === infoOf(webKey(b))))
    .map((b) => server.web.find((w) => infoOf(w) === infoOf(webKey(b))))
    .find(Boolean);
  if (duplicate) {
    reached.refusedDuplicateBinding += 1;
    throw exit(`Site '${bindingOf(duplicate).siteName}' already has a binding on ${infoOf(duplicate)}.`);
  }
  const keys = [...new Set(listed.map(sslKey))];
  const listedWeb = listed.map(webKey).map((key) => key.slice(0, key.lastIndexOf("|")));
  const outside = keys.flatMap((key) =>
    server.ssl[key]?.thumb === thumb
      ? []
      : bindingsServedBy(server, key, { keys, web: listed.map(webKey) }).filter(
          (w) => !listedWeb.includes(w.slice(0, w.lastIndexOf("|")))
        )
  );
  if (outside.length) {
    reached.refusedSharedEntry += 1;
    throw exit(`Switching the certificate would also switch binding ${outside.join(", ")}.`);
  }
  if (!server.store[thumb]) {
    server.store[thumb] = { readers: [], name: input.friendlyName as string };
    server.imported.push(thumb);
    imported = true;
  }
  if (fault === "installAfterImport") throw exit("Account 'X' was not found.");
  const copy = server.store[thumb];
  copy.readers = [...new Set([...copy.readers, ...(input.accounts as string[])])];
  const swapped: { key: string; previous?: TEntry; created?: string }[] = [];
  listed.forEach((b) => {
    const created = server.web.includes(webKey(b)) ? undefined : webKey(b);
    if (created) server.web.push(created);
    const previous = server.ssl[sslKey(b)];
    swapped.push({ key: sslKey(b), previous: previous && { ...previous }, created });
    server.ssl[sslKey(b)] = { thumb, appId: IIS_APP_ID, settings: previous?.settings ?? "" };
  });
  if (fault === "swapRefused") {
    if (swapped.length) reached.putBack += 1;
    swapped.reverse().forEach(({ key, previous, created }) => {
      if (previous) server.ssl[key] = previous;
      else delete server.ssl[key];
      if (created) server.web = server.web.filter((w) => w !== created);
    });
    throw exit("Binding served nothing after the swap. Every binding was put back the way it was.");
  }
  if (fault === "installLost") throw new Error(GATEWAY_LOST);
  return { imported };
};

// REMOVE_STEPS in windows-certificate-store-pki-sync-script.ts.
const simulateRemove = (world: TWorld, input: Record<string, unknown>, step: TStep) => {
  const server = world.servers[world.at];
  const result = { server: SERVER_IDS[world.at], deleted: [] as number[], stillBound: [] as object[], undeletable: [] };
  if (input.server && input.server !== SERVER_IDS[world.at]) {
    reached.otherServerRuns += 1;
    return result;
  }
  (input.retire as { thumbprint: string }[]).forEach(({ thumbprint }, index) => {
    const bound = Object.entries(server.ssl).filter(([, entry]) => entry.thumb === thumbprint);
    if (bound.length) {
      bound.forEach(([key, entry]) =>
        result.stillBound.push({
          index,
          entry: key,
          appId: entry.appId,
          uses: bindingsServedBy(server, key, { keys: [], web: [] })
        })
      );
      return;
    }
    if (input.check) return;
    if (server.store[thumbprint]) step.deleted.push({ thumbprint, at: world.at });
    delete server.store[thumbprint];
    server.imported = server.imported.filter((t) => t !== thumbprint);
    result.deleted.push(index);
  });
  if (step.fault === "removeLost") throw new Error(GATEWAY_LOST);
  return result;
};

describe("Windows Certificate Store sync model check", () => {
  const ctx = { world: initialWorld(), step: newStep("none") };

  const isActive = (w: TWorld, id: TCertId) => w.certs[id].exists && w.certs[id].active && !w.certs[id].renewedBy;
  const certOf = (thumbprint: string) =>
    (Object.keys(issued) as TCertId[]).find((id) => issued[id].thumbprint === thumbprint);

  beforeAll(async () => {
    const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    await Promise.all(
      (["a", "b", "c"] as TCertId[]).map(async (id) => {
        const keys = await globalThis.crypto.subtle.generateKey(
          { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
          true,
          ["sign", "verify"]
        );
        const certificate = await x509.X509CertificateGenerator.createSelfSigned({
          serialNumber: nodeCrypto.randomBytes(8).toString("hex"),
          name: `CN=${id}.example.com`,
          notBefore: new Date(),
          notAfter: new Date(Date.now() + 86_400_000),
          signingAlgorithm: RSA,
          keys
        });
        issued[id] = {
          cert: certificate.toString("pem"),
          privateKey: nodeCrypto
            .createPrivateKey({
              key: Buffer.from(await globalThis.crypto.subtle.exportKey("pkcs8", keys.privateKey)),
              format: "der",
              type: "pkcs8"
            })
            .export({ format: "pem", type: "pkcs8" })
            .toString(),
          thumbprint: nodeCrypto.createHash("sha1").update(Buffer.from(certificate.rawData)).digest("hex").toUpperCase()
        };
      })
    );

    vi.mocked(executeWinRM).mockImplementation(async (operation) => {
      const { command } = (operation as unknown as { params: { command: string } }).params;
      const { world, step } = ctx;
      step.commands.push(command);
      const server = world.servers[world.at];
      const literal = /ConvertFrom-Json '((?:[^']|'')*)'/.exec(command);
      if (!literal) {
        step.postSyncRan = true;
        if (step.fault === "postSyncFails") {
          step.postSyncFailed = true;
          return { exitCode: 1, stderr: "Remote Desktop did not take the certificate.", stdout: "" } as never;
        }
        reached.postSyncMoves += 1;
        server.rdp = /'([0-9A-F]{40})'/.exec(command)?.[1] ?? server.rdp;
        return { exitCode: 0, stderr: "", stdout: "" } as never;
      }
      const input = JSON.parse(literal[1].split("''").join("'")) as Record<string, unknown>;
      let result: Record<string, unknown>;
      try {
        if (input.pfx) {
          const extra = Object.keys(input).filter((key) => !INSTALL_FIELDS.includes(key));
          if (extra.length) step.problems.push(`[8] the install was sent ${extra.join(", ")}`);
          result = simulateInstall(server, input, step.fault);
        } else if (input.keyName) {
          if (step.fault === "keyFails") throw new Error(GATEWAY_LOST);
          result = {
            ...SERVER_KEY,
            server: SERVER_IDS[world.at],
            present: Boolean(server.store[input.thumbprint as string])
          };
        } else {
          result = simulateRemove(world, input, step);
        }
      } catch (err) {
        if (!(err instanceof ScriptExit)) throw err;
        return {
          exitCode: 1,
          stderr: err.message,
          stdout: `${STORE_SYNC_RESULT_MARKER}${JSON.stringify(err.report)}`
        } as never;
      }
      return { exitCode: 0, stderr: "", stdout: `${STORE_SYNC_RESULT_MARKER}${JSON.stringify(result)}` } as never;
    });
  });

  const primary = { primary: true };
  let rowLock: Promise<unknown> = Promise.resolve();
  const factory = windowsCertificateStorePkiSyncFactory({
    certificateSyncDAL: {
      primaryNode: () => primary,
      findByPkiSyncId: async () => ctx.world.rows.map((row) => ({ ...row })),
      findByPkiSyncAndCertificate: async (_syncId: string, certificateId: string) =>
        ctx.world.rows.find((row) => row.certificateId === certificateId),
      updateById: async (id: string, patch: { externalIdentifier?: string }) => {
        const row = ctx.world.rows.find((entry) => entry.id === id);
        if (row && patch.externalIdentifier) row.externalIdentifier = patch.externalIdentifier;
      },
      addCertificates: async () => [],
      removeCertificates: async (_syncId: string, ids: string[]) => {
        ctx.world.rows = ctx.world.rows.filter((row) => !ids.includes(row.certificateId));
      }
    },
    certificateDAL: {
      primaryNode: () => primary,
      findActiveCertificatesByIds: async (ids: TCertId[]) =>
        ids.filter((id) => isActive(ctx.world, id)).map((id) => ({ id, projectId: "project" }))
    },
    pkiSyncDAL: {
      primaryNode: () => primary,
      findByDestinationAndOrgId: async () => [],
      findWindowsCertificateStoreSyncsHoldingCertificates: async ({ certificateIds }: { certificateIds: string[] }) =>
        ctx.world.otherHoldsA && certificateIds.includes("a")
          ? [
              {
                id: "other",
                connectionId: "other-connection",
                destinationConfig: {},
                destinationState: { server: SERVER_IDS.one, imported: [] },
                connection: { app: "winrm", orgId: "org" },
                links: [{ pkiSyncId: "other", certificateId: "a", externalIdentifier: null }]
              }
            ]
          : [],
      findById: async () => ({ id: "sync", destinationState: ctx.world.record }),
      updateById: async (_id: string, patch: { destinationState?: string }) => {
        if (typeof patch.destinationState === "string") ctx.world.record = JSON.parse(patch.destinationState);
      },
      // SELECT ... FOR UPDATE: a second save waits for the first to commit, then reads what it wrote.
      updateDestinationState: (_id: string, update: (stored: unknown) => unknown) => {
        const save = rowLock.then(async () => {
          const stored = ctx.world.record;
          await Promise.resolve();
          const next = update(stored);
          ctx.world.record = JSON.parse(JSON.stringify(next));
          return next;
        });
        rowLock = save.catch(() => undefined);
        return save;
      }
    },
    gatewayConnectionService: {},
    gatewayReadService: { getGatewayById: async () => ({ name: "gateway" }) },
    keyStore: {},
    certificateSecretDAL: {
      findOne: async ({ certId }: { certId: TCertId }) => ({
        encryptedPrivateKey: Buffer.from(issued[certId].privateKey)
      })
    },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "kms" },
    kmsKeyService: {
      decryptWithKmsKey:
        async () =>
        async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
          cipherTextBlob
    }
  } as unknown as Parameters<typeof windowsCertificateStorePkiSyncFactory>[0]);

  const pkiSyncOf = (w: TWorld) =>
    ({
      id: "sync",
      connectionId: "connection",
      connection: { app: "winrm", orgId: "org", gatewayId: "gateway", credentials: { host: "web-01" } },
      destinationConfig: { store: "My" },
      syncOptions: {
        iisBindings: BINDING_SETS[w.bindingSet],
        canRemoveCertificates: w.canRemove,
        privateKeyAccess: ACCOUNT_SETS[w.accountSet].map((identity) => ({ identity })),
        ...(w.postSync ? { postSyncCommand: "Set-RdpCertificate {{thumbprint}}" } : {})
      }
    }) as unknown as TPkiSyncWithCredentials;

  const mapOf = (w: TWorld): TCertificateMap =>
    Object.fromEntries(
      w.rows
        .filter((row) => isActive(w, row.certificateId))
        .map((row) => [
          `cert-${row.certificateId}`,
          {
            cert: issued[row.certificateId].cert,
            privateKey: issued[row.certificateId].privateKey,
            certificateId: row.certificateId
          }
        ])
    ) as unknown as TCertificateMap;

  const expected = (error: unknown) => {
    if (!(error instanceof PkiSyncError) && !(error instanceof Error && error.message === GATEWAY_LOST)) throw error;
  };

  type TAction = {
    name: string;
    runs?: boolean;
    userRemoves?: TCertId;
    enabled: (w: TWorld) => boolean;
    run: (w: TWorld) => Promise<void>;
  };
  const sync = (fault: TFault, twice = false): TAction => ({
    name: (twice && "two runs at once") || (fault === "none" ? "sync" : `sync (${fault})`),
    runs: true,
    enabled: (w) => fault !== "postSyncFails" || w.postSync,
    run: async (w) => {
      if (twice) reached.overlappingRuns += 1;
      const once = () =>
        factory
          .syncCertificates(pkiSyncOf(w), mapOf(w))
          .then((result) => {
            ctx.step.results.push(result);
          })
          .catch(expected);
      await Promise.all(twice ? [once(), once()] : [once()]);
    }
  });
  const remove = (id: TCertId): TAction => ({
    name: `Remove Certificates on ${id}`,
    runs: true,
    userRemoves: id,
    enabled: (w) => w.rows.some((row) => row.certificateId === id),
    run: async (w) => {
      await factory
        .removeCertificates(pkiSyncOf(w), ["cert"], {
          certificateMap: { cert: { cert: "", privateKey: "", certificateId: id } } as unknown as TCertificateMap
        })
        .catch((error: unknown) => {
          expected(error);
          ctx.step.refusal = (error as Error).message;
        });
    }
  });
  const edit = (name: string, enabled: (w: TWorld) => boolean, apply: (w: TWorld) => void): TAction => ({
    name,
    enabled,
    run: async (w) => apply(w)
  });

  const ACTIONS: TAction[] = [
    ...(
      [
        "none",
        "keyFails",
        "installAfterImport",
        "swapRefused",
        "installLost",
        "removeLost",
        "postSyncFails"
      ] as TFault[]
    ).map((fault) => sync(fault)),
    sync("none", true),
    remove("a"),
    edit(
      "renew a as b",
      (w) => isActive(w, "a") && !w.certs.b.exists,
      (w) => {
        w.certs.a.renewedBy = "b";
        w.certs.b = { exists: true, active: true, renewedBy: null };
        const old = w.rows.find((row) => row.certificateId === "a");
        if (old) w.rows.push({ id: "row-b", certificateId: "b", externalIdentifier: old.externalIdentifier });
      }
    ),
    edit(
      "add c to the sync",
      (w) => !w.rows.some((row) => row.certificateId === "c"),
      (w) => {
        w.rows.push({ id: "row-c", certificateId: "c", externalIdentifier: null });
      }
    ),
    ...BINDING_SETS.map((_, index) =>
      edit(
        `set IIS bindings to option ${index}`,
        (w) => w.bindingSet !== index,
        (w) => {
          w.bindingSet = index;
        }
      )
    ),
    edit(
      "list IIS_IUSRS for key access",
      (w) => w.accountSet === 0,
      (w) => {
        w.accountSet = 1;
      }
    ),
    edit(
      "turn off Remove certificates",
      (w) => w.canRemove,
      (w) => {
        w.canRemove = false;
      }
    ),
    edit(
      "point the sync's connection at server two",
      (w) => w.at === "one",
      (w) => {
        w.at = "two";
      }
    ),
    edit(
      "an admin points Intranet's *:8443 entry at a's copy on server one",
      (w) => Boolean(w.servers.one.store[issued.a.thumbprint]) && w.servers.one.ssl[INTRANET_KEY].thumb === FOREIGN,
      (w) => {
        w.servers.one.ssl[INTRANET_KEY].thumb = issued.a.thumbprint;
      }
    ),
    edit(
      "an admin points Remote Desktop on server one at a's copy",
      (w) => Boolean(w.servers.one.store[issued.a.thumbprint]) && !w.servers.one.rdp,
      (w) => {
        w.servers.one.rdp = issued.a.thumbprint;
      }
    ),
    edit(
      "set the post-sync command to Set-RdpCertificate {{thumbprint}}",
      (w) => !w.postSync,
      (w) => {
        w.postSync = true;
      }
    ),
    edit(
      "another sync on server one links a",
      (w) => !w.otherHoldsA,
      (w) => {
        w.otherHoldsA = true;
      }
    ),
    edit(
      "the record becomes unreadable",
      (w) => Boolean(w.record),
      (w) => {
        w.record = { imported: "unreadable" };
      }
    )
  ];

  const recordOf = (record: unknown) => {
    const imported = (record as { imported?: unknown } | null)?.imported;
    return Array.isArray(imported)
      ? {
          server: (record as { server?: string }).server,
          imported: imported as { thumbprint: string; certificateId?: string }[]
        }
      : undefined;
  };

  // The checks run after a step that reached the server, by the axiom each enforces.
  const check = (before: TWorld, after: TWorld, action: TAction, step: TStep) => {
    const problems = [...step.problems];
    const settings = BINDING_SETS[before.bindingSet];
    const listedKeys = new Set(settings.map(sslKey));
    const listedWeb = new Set(settings.map(webKey));
    const current = new Set(
      Object.values(mapOf(before))
        .map((data) => data.certificateId as TCertId)
        .filter((id) => id !== action.userRemoves)
        .map((id) => issued[id].thumbprint)
    );
    const userRemoved = action.userRemoves ? issued[action.userRemoves].thumbprint : undefined;
    const deletedHere = new Set(step.deleted.map((entry) => entry.thumbprint));
    const unreadable = Boolean(before.record) && !recordOf(before.record);
    if (unreadable) reached.unreadableRecord += 1;
    const quiet = unreadable || step.fault === "keyFails";

    (["one", "two"] as const).forEach((name) => {
      const was = before.servers[name];
      const now = after.servers[name];
      const say = (text: string) => problems.push(`[1] server ${name}: ${text}`);
      if (name !== before.at || quiet) {
        if (JSON.stringify(was) !== JSON.stringify(now)) {
          problems.push(`[${quiet ? 3 : 1}] server ${name} changed: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`);
        }
        return;
      }
      new Set([...Object.keys(was.ssl), ...Object.keys(now.ssl)]).forEach((key) => {
        const [x, y] = [was.ssl[key], now.ssl[key]];
        if (!listedKeys.has(key)) {
          if (JSON.stringify(x) !== JSON.stringify(y))
            say(`entry ${key} went from ${JSON.stringify(x)} to ${JSON.stringify(y)}`);
        } else if (
          !y
            ? Boolean(x)
            : (x && (x.appId !== y.appId || x.settings !== y.settings)) ||
              (y.thumb !== x?.thumb && !current.has(y.thumb))
        ) {
          say(`listed entry ${key} went from ${JSON.stringify(x)} to ${JSON.stringify(y)}`);
        }
      });
      was.web.filter((w) => !now.web.includes(w)).forEach((w) => say(`binding ${w} was deleted`));
      if (step.fault === "swapRefused") {
        listedKeys.forEach((key) => {
          if (JSON.stringify(was.ssl[key]) !== JSON.stringify(now.ssl[key])) {
            problems.push(`[5] server ${name}: a failed switch left ${key} at ${JSON.stringify(now.ssl[key])}`);
          }
        });
        now.web
          .filter((w) => !was.web.includes(w))
          .forEach((w) => problems.push(`[5] server ${name}: a failed switch left binding ${w} it created`));
      }
      was.web
        .filter((w) => now.web.includes(w) && !listedWeb.has(w) && servedTo(was, w) !== servedTo(now, w))
        .forEach((w) => say(`binding ${w} went from ${servedTo(was, w)} to ${servedTo(now, w)}`));
      now.web.filter((w) => !was.web.includes(w) && !listedWeb.has(w)).forEach((w) => say(`binding ${w} was created`));
      now.web
        .filter(
          (w) =>
            !was.web.includes(w) &&
            now.web.some((o) => bindingOf(o).siteName !== bindingOf(w).siteName && o.split("|")[1] === w.split("|")[1])
        )
        .forEach((w) => say(`binding ${w} was created with another site's IP address, port and host name`));
      Object.entries(was.store).forEach(([thumb, copy]) => {
        const kept = now.store[thumb];
        if (!kept) {
          if (!deletedHere.has(thumb)) say(`copy ${certOf(thumb) ?? thumb} disappeared`);
          return;
        }
        const grew = kept.readers.filter((reader) => !copy.readers.includes(reader));
        if (copy.name !== kept.name) say(`copy ${certOf(thumb) ?? thumb} was renamed`);
        if (copy.readers.some((reader) => !kept.readers.includes(reader)))
          say(`Read was taken from ${certOf(thumb) ?? thumb}`);
        if (grew.length && !(current.has(thumb) && grew.every((r) => ACCOUNT_SETS[before.accountSet].includes(r)))) {
          say(`${grew.join(", ")} got Read on ${certOf(thumb) ?? thumb}`);
        }
      });
      Object.keys(now.store)
        .filter((thumb) => !was.store[thumb] && !current.has(thumb))
        .forEach((thumb) => say(`copy ${thumb} appeared`));
      if (was.rdp !== now.rdp && !(step.postSyncRan && now.rdp && current.has(now.rdp)))
        say(`Remote Desktop moved to ${now.rdp}`);
    });

    step.deleted.forEach(({ thumbprint, at }) => {
      reached.deletions += 1;
      const say = (text: string) =>
        problems.push(`[2] deleted ${certOf(thumbprint) ?? thumbprint} on server ${at}, but ${text}`);
      const server = before.servers[at];
      if (!server.imported.includes(thumbprint)) say("the sync never imported it there");
      if (!before.canRemove && userRemoved !== thumbprint) say("Remove certificates is off and no user removed it");
      if (step.postSyncFailed) say("the post-sync command failed on that run");
      if (Object.values(after.servers[at].ssl).some((entry) => entry.thumb === thumbprint))
        say("an SSL entry serves it");
      if (at === "one" && before.otherHoldsA && thumbprint === issued.a.thumbprint) say("another sync links it");
      if (current.has(thumbprint)) say("the sync still holds its certificate");
      // The settings name no Remote Desktop check, so a copy it still uses is deleted: the blind spot the removal
      // option's help names.
      if (after.servers[at].rdp === thumbprint) reached.rdpBlindSpot += 1;
    });

    // Remove Certificates unlinks a certificate only when no SSL entry the settings don't list serves a copy of it that
    // stays recorded: no run moves such an entry, so every later run would fail to delete the copy. When it keeps the
    // certificate linked, it changed nothing. A copy another sync on the server holds isn't this sync's to delete.
    if (action.userRemoves && !(before.otherHoldsA && action.userRemoves === "a" && before.at === "one")) {
      const id = action.userRemoves;
      const servedOutside = (w: TWorld) => {
        const kept = recordOf(w.record);
        if (kept?.server !== SERVER_IDS[before.at]) return [];
        return kept.imported.filter(
          (entry) =>
            entry.certificateId === id &&
            Object.entries(w.servers[before.at].ssl).some(
              ([key, e]) => e.thumb === entry.thumbprint && !listedKeys.has(key)
            )
        );
      };
      const unlinked = !after.rows.some((row) => row.certificateId === id);
      if (unlinked && servedOutside(after).length) {
        problems.push(
          `[B4] Remove Certificates unlinked ${id} while an SSL entry the settings don't list serves its recorded copy`
        );
      }
      if (!unlinked && JSON.stringify(before) !== JSON.stringify(after)) {
        problems.push(`[B4] Remove Certificates kept ${id} linked but changed the world`);
      }
      if (!unlinked && step.refusal?.startsWith("Nothing was removed or unlinked")) reached.refusedServedRemoval += 1;
    }

    // A copy the sync imported on the record's server and left there is still in the record, so a later run can delete
    // it, and a run that tried and could not names it.
    const record = recordOf(after.record);
    const describes = (Object.keys(SERVER_IDS) as ("one" | "two")[]).find(
      (name) => SERVER_IDS[name] === record?.server
    );
    if (record && describes) {
      const recorded = new Set(record.imported.map((entry) => entry.thumbprint));
      after.servers[describes].imported
        .filter((thumb) => after.servers[describes].store[thumb] && !recorded.has(thumb))
        .forEach((thumb) => {
          if (action.name === "two runs at once") overlapLeaks += 1;
          problems.push(`[4] ${certOf(thumb)} is on server ${describes} but not in the record`);
        });
    }
    const named = new Set(
      step.results.flatMap((result) => (result.details?.failedRemovals ?? []).map((entry) => entry.name))
    );
    const leftover = recordOf(before.record)?.imported ?? [];
    const runsDeletes =
      !action.userRemoves &&
      before.canRemove &&
      !quiet &&
      step.fault === "none" &&
      !step.postSyncFailed &&
      step.results.some((result) => !result.details?.failedUploads) &&
      recordOf(before.record)?.server === SERVER_IDS[before.at];
    if (runsDeletes) {
      leftover
        .filter(
          (entry) =>
            !current.has(entry.thumbprint) &&
            !before.rows.some((row) => row.certificateId === entry.certificateId && isActive(before, row.certificateId))
        )
        .filter((entry) => after.servers[before.at].store[entry.thumbprint])
        .forEach((entry) => {
          if (named.has(entry.thumbprint)) {
            const served = Object.values(after.servers[before.at].ssl).some((e) => e.thumb === entry.thumbprint);
            reached[served ? "namedStillServed" : "namedHeldElsewhere"] += 1;
          } else
            problems.push(`[6] ${certOf(entry.thumbprint)} is left on server ${before.at} and the run didn't name it`);
        });
    }
    step.commands
      .filter((command) => command.length > WINDOWS_RUN_COMMAND_MAX_CHARS)
      .forEach((command) => problems.push(`[8] a command of ${command.length} characters was sent`));
    return problems;
  };

  const canonical = (w: TWorld) => {
    const names = new Map((Object.keys(issued) as TCertId[]).map((id) => [issued[id].thumbprint, id]));
    return JSON.stringify(w, (_key, value: unknown) =>
      typeof value === "string" ? (names.get(value) ?? value) : value
    );
  };
  const digest = (w: TWorld) => nodeCrypto.createHash("sha1").update(canonical(w)).digest("base64");

  const explore = async (depth: number) => {
    const seen = new Set<string>([digest(initialWorld())]);
    let frontier: { json: string; path: string[] }[] = [{ json: JSON.stringify(initialWorld()), path: [] }];
    const violations: string[] = [];
    for (let level = 0; level < depth && frontier.length > 0; level += 1) {
      const next: typeof frontier = [];
      for (const { json, path } of frontier) {
        const before = JSON.parse(json) as TWorld;
        for (const action of ACTIONS.filter((candidate) => candidate.enabled(before))) {
          ctx.world = JSON.parse(json) as TWorld;
          const fault = (/\((\w+)\)$/.exec(action.name)?.[1] ?? "none") as TFault;
          ctx.step = newStep(fault);
          vi.clearAllMocks();
          // eslint-disable-next-line no-await-in-loop
          await action.run(ctx.world);
          const steps = [...path, action.name];
          if (action.runs) {
            check(before, ctx.world, action, ctx.step).forEach((problem) => {
              const kind = problem.slice(0, 3);
              if (!violations.some((entry) => entry.startsWith(kind))) {
                violations.push(`${problem}\n  after: ${steps.map((s, i) => `${i + 1}. ${s}`).join("; ")}`);
              }
            });
          }
          const key = digest(ctx.world);
          if (!seen.has(key)) {
            seen.add(key);
            next.push({ json: JSON.stringify(ctx.world), path: steps });
          }
        }
      }
      frontier = next;
    }
    return { states: seen.size, violations };
  };

  test(`changes nothing the settings don't name and deletes only what it may (every order of events, ${DEPTH} steps deep)`, async () => {
    const { states, violations } = await explore(DEPTH);
    // eslint-disable-next-line no-console
    console.log(
      `Windows Certificate Store sync model: ${states} states to depth ${DEPTH}; reached ${JSON.stringify(reached)}; overlapLeaks ${overlapLeaks}`
    );
    expect(violations).toEqual([]);
    expect(overlapLeaks).toBe(0);
    // A check that never meets a case proves nothing about it.
    Object.entries(reached).forEach(([name, count]) => expect(count, name).toBeGreaterThan(0));
  }, 600_000);
});
