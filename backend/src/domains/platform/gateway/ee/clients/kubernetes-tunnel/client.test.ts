import { getSharedHttpsAgent } from "@app/lib/validator/safe-request";

import {
  GatewayHttpProxyActions,
  GatewayProxyProtocol,
  TGatewayV2ConnectionDetails
} from "../../../ce/models/gateway-tunnel";
import { FakeGatewayConnectionService } from "../../../ce/testing/fake-gateway-connection-service";
import { KubernetesTunnelClient } from "./client";

const PROXY_PORT = FakeGatewayConnectionService.proxyPort;

type TRequestMock = (...args: unknown[]) => Promise<{ status: number; data: { kind: string } }>;

const httpRequest = vi.hoisted(() => ({
  get: vi.fn<TRequestMock>(async () => ({ status: 200, data: { kind: "get" } })),
  post: vi.fn<TRequestMock>(async () => ({ status: 201, data: { kind: "post" } }))
}));

vi.mock("@app/lib/config/request", () => ({ request: httpRequest }));

vi.mock("@app/lib/validator/safe-request", () => ({
  getSharedHttpsAgent: vi.fn((options: unknown) => ({ agentFor: options }))
}));

const connectionDetails = { gatewayId: "gw-1", relayHost: "relay.test" } as unknown as TGatewayV2ConnectionDetails;

type TRequestConfig = { headers: Record<string, string>; httpsAgent?: unknown };

let tunnel: FakeGatewayConnectionService;

const lastProxyOptions = () => tunnel.proxyRequests.at(-1) as unknown as Record<string, unknown>;

beforeEach(() => {
  tunnel = new FakeGatewayConnectionService();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("KubernetesTunnelClient.resolveTarget", () => {
  test("should target the in-cluster API server when there is no host", () => {
    // Setup
    const client = new KubernetesTunnelClient(tunnel);

    // Action
    const target = client.resolveTarget();

    // Assert
    expect(target).toEqual({ targetHost: "https://kubernetes.default.svc.cluster.local", targetPort: 443 });
  });

  test("should take the hostname and port of a host with a scheme", () => {
    // Setup
    const client = new KubernetesTunnelClient(tunnel);

    // Action
    const target = client.resolveTarget("https://k8s.example.com:6443");

    // Assert
    expect(target).toEqual({ targetHost: "k8s.example.com", targetPort: 6443 });
  });

  test("should default to port 443 for a host with neither scheme nor port", () => {
    // Setup
    const client = new KubernetesTunnelClient(tunnel);

    // Action
    const target = client.resolveTarget("k8s.example.com");

    // Assert
    expect(target).toEqual({ targetHost: "k8s.example.com", targetPort: 443 });
  });
});

describe("KubernetesTunnelClient.buildExecutor", () => {
  test("should use the HTTP proxy and ask the gateway to review with its own service account when there is no host", async () => {
    // Setup
    const executor = new KubernetesTunnelClient(tunnel).buildExecutor({ connectionDetails });

    // Action
    const result = await executor("post", "/apis/authentication.k8s.io/v1/tokenreviews", { spec: {} });

    // Assert
    expect(result).toEqual({ status: 201, data: { kind: "post" } });
    expect(lastProxyOptions()).toMatchObject({ ...connectionDetails, protocol: GatewayProxyProtocol.Http });
    expect(lastProxyOptions().httpsAgent).toBeUndefined();
    const [url, body, config] = httpRequest.post.mock.lastCall as [string, object, TRequestConfig];
    expect(url).toBe(`http://localhost:${PROXY_PORT}/apis/authentication.k8s.io/v1/tokenreviews`);
    expect(body).toEqual({ spec: {} });
    expect(config.headers["x-infisical-action"]).toBe(GatewayHttpProxyActions.UseGatewayK8sServiceAccount);
    expect(getSharedHttpsAgent).not.toHaveBeenCalled();
  });

  test("should tunnel TCP over HTTPS to the given host without the action header", async () => {
    // Setup
    const executor = new KubernetesTunnelClient(tunnel).buildExecutor({
      connectionDetails,
      kubernetesHost: "https://k8s.example.com:6443",
      caCertificate: "ca-pem",
      verifyTlsCertificate: false
    });

    // Action
    const result = await executor("get", "/version", undefined, { Authorization: "Bearer reviewer" });

    // Assert
    expect(result).toEqual({ status: 200, data: { kind: "get" } });
    expect(getSharedHttpsAgent).toHaveBeenCalledWith({
      ca: "ca-pem",
      rejectUnauthorized: false,
      servername: "k8s.example.com"
    });
    expect(lastProxyOptions()).toMatchObject({ ...connectionDetails, protocol: GatewayProxyProtocol.Tcp });
    const [url, config] = httpRequest.get.mock.lastCall as [string, TRequestConfig];
    expect(url).toBe(`https://localhost:${PROXY_PORT}/version`);
    expect(config.headers).toEqual({ Authorization: "Bearer reviewer" });
    expect(config.httpsAgent).toBe(lastProxyOptions().httpsAgent);
  });

  test("should verify the API server's certificate by default", async () => {
    // Setup
    const executor = new KubernetesTunnelClient(tunnel).buildExecutor({
      connectionDetails,
      kubernetesHost: "k8s.example.com"
    });

    // Action
    await executor("get", "/version");

    // Assert
    expect(getSharedHttpsAgent).toHaveBeenCalledWith({
      ca: undefined,
      rejectUnauthorized: true,
      servername: "k8s.example.com"
    });
  });
});
