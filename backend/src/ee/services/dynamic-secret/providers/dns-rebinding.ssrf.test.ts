import type { LookupAllOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TDynamicSecrets } from "@app/db/schemas";
import { request } from "@app/lib/config/request";
import {
  connectTimeAnswer,
  createSelfSignedCert,
  installConnectTimeDns,
  INTERNAL_IP,
  PUBLIC_IP,
  REBIND_HOST,
  startTargetPair,
  TTargetPair
} from "@app/lib/validator/dns-rebinding.test-utils";

import { CouchbaseProvider } from "./couchbase";
import { IbmApiConnectProvider } from "./ibm-api-connect";
import { KubernetesProvider } from "./kubernetes";
import { MilvusProvider } from "./milvus";
import { KubernetesAuthMethod, KubernetesCredentialType, KubernetesRoleType } from "./models";

// Each provider calls a name whose DNS answer changes after the private address check (see dns-rebinding.test-utils).
// The servers on both addresses answer the same way, so the address each request reached is what tells them apart.
const { validationAnswer, gatewayProxy } = vi.hoisted(() => ({
  validationAnswer: { addresses: ["127.0.0.1"] },
  gatewayProxy: { port: 0 }
}));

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
  getConfig: () => ({
    isDevelopmentMode: false,
    ALLOW_INTERNAL_IP_CONNECTIONS: false,
    SAFE_REQUEST_FORCE_DIRECT_EGRESS: false
  })
}));

vi.mock("@app/ee/services/dynamic-secret/dynamic-secret-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/ee/services/dynamic-secret/dynamic-secret-fns")>()),
  verifyHostInputValidity: vi.fn(async () => undefined)
}));

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/logger")>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// The axios response interceptor logs through this module, which the app initializes at boot
vi.mock("@app/lib/logger/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// The gateway tunnel is a local port; here it is a plain server on localhost
vi.mock("@app/lib/gateway-v2/gateway-v2", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/gateway-v2/gateway-v2")>()),
  withGatewayV2Proxy: async <T>(callback: (port: number) => Promise<T>) => callback(gatewayProxy.port)
}));

type TRecordedRequest = { address: string; method: string; path: string };

const RESPONSE_BODY = JSON.stringify({
  access_token: "ibm-access-token",
  results: [],
  id: "credential-id",
  client_id: "lease-client-id",
  client_secret: "lease-client-secret",
  status: { token: "k8s-token" },
  code: 0,
  data: []
});

const recorded: TRecordedRequest[] = [];

const handler: http.RequestListener = (req, res) => {
  recorded.push({ address: req.socket.localAddress ?? "", method: req.method ?? "", path: req.url ?? "" });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(RESPONSE_BODY);
};

const tlsCert = createSelfSignedCert(REBIND_HOST);

const metadata = { projectId: "project" };

const gatewayServices = {
  gatewayV2Service: { getPlatformConnectionDetailsByGatewayId: vi.fn(async () => ({}) as never) },
  gatewayPoolService: {
    resolveEffectiveGatewayId: vi.fn(async ({ gatewayId }: { gatewayId?: string | null }) => gatewayId ?? null)
  }
};

const expectOnlyPublic = (expected: Array<{ method: string; path: string }>) => {
  expect(recorded.map(({ address, method, path }) => ({ address, method, path: path.split("?")[0] }))).toEqual(
    expected.map((r) => ({ address: PUBLIC_IP, ...r }))
  );
};

describe("dynamic secret providers under DNS rebinding", () => {
  let restoreDns: () => void;
  let httpTargets: TTargetPair;
  let httpsTargets: TTargetPair;
  let gatewayServer: http.Server;

  beforeAll(async () => {
    restoreDns = installConnectTimeDns();
    httpTargets = await startTargetPair(() => http.createServer(handler));
    httpsTargets = await startTargetPair(() => https.createServer({ key: tlsCert.key, cert: tlsCert.cert }, handler));
    gatewayServer = http.createServer(handler);
    await new Promise<void>((resolve) => {
      gatewayServer.listen(0, () => resolve());
    });
    gatewayProxy.port = (gatewayServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    restoreDns();
    await httpTargets.close();
    await httpsTargets.close();
    gatewayServer.closeAllConnections();
    await new Promise<void>((resolve) => {
      gatewayServer.close(() => resolve());
    });
  });

  beforeEach(() => {
    recorded.length = 0;
    validationAnswer.addresses = [PUBLIC_IP];
    connectTimeAnswer.address = INTERNAL_IP;
  });

  it("control: a client given the hostname follows the connect-time answer to the internal address", async () => {
    await request.get(`http://${REBIND_HOST}:${httpTargets.port}/control`);

    expect(recorded).toEqual([{ address: INTERNAL_IP, method: "GET", path: "/control" }]);
  });

  describe("IBM API Connect", () => {
    const inputs = () => ({
      instanceUrl: `http://${REBIND_HOST}:${httpTargets.port}`,
      clientId: "client-id",
      clientSecret: "client-secret",
      apiKey: "api-key",
      orgId: "org",
      catalogId: "catalog",
      consumerOrgId: "consumer-org",
      appId: "app"
    });

    it("sends the token request only to the checked address", async () => {
      await IbmApiConnectProvider().validateConnection(inputs(), metadata);

      expectOnlyPublic([{ method: "POST", path: "/api/token" }]);
    });

    it("sends the form lookups only to the checked address", async () => {
      const provider = IbmApiConnectProvider();
      await provider.fetchOrganizations(inputs());
      await provider.fetchOrganizationCatalogs(inputs(), "org");
      await provider.fetchOrganizationApps(inputs(), "org", "catalog");

      expectOnlyPublic([
        { method: "POST", path: "/api/token" },
        { method: "GET", path: "/api/orgs" },
        { method: "POST", path: "/api/token" },
        { method: "GET", path: "/api/orgs/org/catalogs" },
        { method: "POST", path: "/api/token" },
        { method: "GET", path: "/api/catalogs/org/catalog/apps" }
      ]);
    });

    it("creates and revokes leases only at the checked address", async () => {
      const provider = IbmApiConnectProvider();
      const lease = await provider.create({
        inputs: inputs(),
        expireAt: Date.now() + 60 * 60 * 1000,
        identity: { name: "tester" },
        dynamicSecret: {} as TDynamicSecrets,
        metadata
      });
      await provider.revoke(inputs(), lease.entityId, metadata);

      expect(lease.data).toEqual({ CLIENT_ID: "lease-client-id", CLIENT_SECRET: "lease-client-secret" });
      expectOnlyPublic([
        { method: "POST", path: "/api/token" },
        { method: "POST", path: "/api/apps/org/catalog/consumer-org/app/credentials" },
        { method: "POST", path: "/api/token" },
        { method: "DELETE", path: "/api/apps/org/catalog/consumer-org/app/credentials/credential-id" }
      ]);
    });
  });

  describe("Couchbase", () => {
    const inputs = () => ({
      url: `http://${REBIND_HOST}:${httpTargets.port}`,
      orgId: "org",
      projectId: "project",
      clusterId: "cluster",
      roles: ["data_reader"],
      buckets: "*",
      auth: { apiKey: "api-key" }
    });

    it("checks the connection and revokes leases only at the checked address", async () => {
      const provider = CouchbaseProvider();
      await provider.validateConnection(inputs(), metadata);
      await provider.revoke(inputs(), "user-id", metadata);

      expectOnlyPublic([
        { method: "GET", path: "/v4/organizations/org" },
        { method: "DELETE", path: "/v4/organizations/org/projects/project/clusters/cluster/users/user-id" }
      ]);
    });
  });

  describe("Kubernetes", () => {
    const staticInputs = (overrides: Record<string, unknown> = {}) => ({
      credentialType: KubernetesCredentialType.Static,
      url: `http://${REBIND_HOST}:${httpTargets.port}`,
      clusterToken: "cluster-token",
      serviceAccountName: "lease-sa",
      namespace: "default",
      audiences: [],
      ...overrides
    });

    it("checks the connection only at the checked address", async () => {
      await KubernetesProvider(gatewayServices).validateConnection(staticInputs(), metadata);

      expectOnlyPublic([{ method: "GET", path: "/api/v1/namespaces/default/serviceaccounts/lease-sa" }]);
    });

    it("revokes leases only at the checked address", async () => {
      await KubernetesProvider(gatewayServices).revoke(
        {
          credentialType: KubernetesCredentialType.Dynamic,
          url: `http://${REBIND_HOST}:${httpTargets.port}`,
          clusterToken: "cluster-token",
          namespace: "default",
          audiences: [],
          roleType: KubernetesRoleType.Role,
          role: "view"
        },
        "lease-sa",
        metadata
      );

      expectOnlyPublic([
        {
          method: "DELETE",
          path: "/apis/rbac.authorization.k8s.io/v1/namespaces/default/rolebindings/lease-sa-role-binding"
        },
        { method: "DELETE", path: "/api/v1/namespaces/default/serviceaccounts/lease-sa" }
      ]);
    });

    it("trusts the configured CA on the pinned connection", async () => {
      await KubernetesProvider(gatewayServices).validateConnection(
        staticInputs({ url: `https://${REBIND_HOST}:${httpsTargets.port}`, sslEnabled: true, ca: tlsCert.cert }),
        metadata
      );

      expectOnlyPublic([{ method: "GET", path: "/api/v1/namespaces/default/serviceaccounts/lease-sa" }]);
    });

    it("still verifies the certificate when no CA is configured", async () => {
      await expect(
        KubernetesProvider(gatewayServices).validateConnection(
          staticInputs({ url: `https://${REBIND_HOST}:${httpsTargets.port}`, sslEnabled: true }),
          metadata
        )
      ).rejects.toThrow(/self-signed certificate/);

      expect(recorded).toEqual([]);
    });

    it("still reaches the local gateway tunnel through a gateway", async () => {
      await KubernetesProvider(gatewayServices).validateConnection(
        staticInputs({
          url: undefined,
          clusterToken: undefined,
          authMethod: KubernetesAuthMethod.Gateway,
          gatewayId: "gw"
        }),
        metadata
      );

      expect(recorded.map(({ method, path }) => ({ method, path }))).toEqual([
        { method: "GET", path: "/api/v1/namespaces/default/serviceaccounts/lease-sa" }
      ]);
    });
  });

  describe("Milvus", () => {
    const inputs = (overrides: Record<string, unknown> = {}) => ({
      host: `http://${REBIND_HOST}`,
      port: httpTargets.port,
      username: "admin",
      password: "admin-password",
      ...overrides
    });

    it("checks the connection and revokes leases only at the checked address", async () => {
      const provider = MilvusProvider(gatewayServices);
      await provider.validateConnection(inputs(), metadata);
      await provider.revoke(inputs(), "user_lease", metadata);

      expectOnlyPublic([
        { method: "POST", path: "/v2/vectordb/users/describe" },
        { method: "POST", path: "/v2/vectordb/roles/describe" },
        { method: "POST", path: "/v2/vectordb/users/drop" }
      ]);
    });

    it("trusts the configured CA on the pinned connection", async () => {
      await MilvusProvider(gatewayServices).validateConnection(
        inputs({ host: `https://${REBIND_HOST}`, port: httpsTargets.port, ca: tlsCert.cert }),
        metadata
      );

      expectOnlyPublic([{ method: "POST", path: "/v2/vectordb/users/describe" }]);
    });

    it("skips certificate verification only when configured to", async () => {
      const provider = MilvusProvider(gatewayServices);
      const httpsInputs = inputs({ host: `https://${REBIND_HOST}`, port: httpsTargets.port });

      await expect(provider.validateConnection(httpsInputs, metadata)).rejects.toThrow(/self-signed certificate/);
      await provider.validateConnection({ ...httpsInputs, sslRejectUnauthorized: false }, metadata);

      expectOnlyPublic([{ method: "POST", path: "/v2/vectordb/users/describe" }]);
    });

    it("still reaches the local gateway tunnel through a gateway", async () => {
      await MilvusProvider(gatewayServices).validateConnection(
        inputs({ host: "http://milvus.example", port: 19530, gatewayId: "gw" }),
        metadata
      );

      expect(recorded.map(({ method, path }) => ({ method, path }))).toEqual([
        { method: "POST", path: "/v2/vectordb/users/describe" }
      ]);
    });
  });
});
