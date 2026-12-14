import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { KubernetesConnectionMethod } from "../../models/providers/kubernetes/kubernetes-connection-enums";
import { TKubernetesConnectionConfig } from "../../models/providers/kubernetes/kubernetes-connection-types";
import { validateKubernetesConnectionCredentials } from "./kubernetes-connection-fns";

// The gateway's local proxy is played by a server on 127.0.0.1, which these tests open real sockets to.
const { gatewayProxy } = vi.hoisted(() => ({ gatewayProxy: { port: 0 } }));
vi.mock("@app/lib/gateway-v2/gateway-v2", () => ({
  withGatewayV2Proxy: (callback: (port: number) => Promise<unknown>) => callback(gatewayProxy.port)
}));

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// The axios client behind request imports the logger from here, not through @app/lib/logger
vi.mock("@app/lib/logger/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
};

describe("Kubernetes connection validation through the gateway's local proxy", () => {
  const proxied: string[] = [];
  const outboundProxy = http.createServer((req, res) => {
    proxied.push(`${req.method} ${req.url}`);
    res.writeHead(502).end();
  });
  const gateway = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"gitVersion":"v1.34.1"}');
  });
  const savedEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY
  };

  beforeAll(async () => {
    gatewayProxy.port = await listen(gateway);
    const proxyUrl = `http://127.0.0.1:${await listen(outboundProxy)}`;
    process.env.HTTP_PROXY = proxyUrl;
    process.env.HTTPS_PROXY = proxyUrl;
    delete process.env.NO_PROXY;
  });

  afterAll(async () => {
    Object.entries(savedEnv).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await Promise.all([
      new Promise((resolve) => {
        gateway.close(resolve);
      }),
      new Promise((resolve) => {
        outboundProxy.close(resolve);
      })
    ]);
  });

  it("never sends the gateway request through an outbound proxy set in the environment", async () => {
    const config = {
      app: AppConnectionProvider.Kubernetes,
      method: KubernetesConnectionMethod.GatewayServiceAccount,
      credentials: {},
      gatewayId: "4b6f2c1e-8a5d-4c3b-9e7f-1a2b3c4d5e6f"
    } as TKubernetesConnectionConfig;
    const gatewayV2Service = { getPlatformConnectionDetailsByGatewayId: vi.fn().mockResolvedValue({}) };

    await expect(
      validateKubernetesConnectionCredentials(
        config,
        gatewayV2Service as unknown as Parameters<typeof validateKubernetesConnectionCredentials>[1]
      )
    ).resolves.toEqual({});
    expect(proxied).toEqual([]);
  });
});
