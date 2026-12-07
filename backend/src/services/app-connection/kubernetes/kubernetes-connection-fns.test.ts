import { AxiosError, AxiosHeaders } from "axios";
import { PassThrough } from "stream";
import { describe, expect, it } from "vitest";

import { GatewayTransportError } from "@app/lib/errors";

import { AppConnection } from "../app-connection-enums";
import { KubernetesConnectionMethod } from "./kubernetes-connection-enums";
import {
  describeKubernetesValidationError,
  getKubernetesClusterTarget,
  isGatewayAuthenticatedConnectionMethod,
  KubernetesResponseError,
  readBodyUntilIdle,
  requiresGateway
} from "./kubernetes-connection-fns";
import { TKubernetesConnectionConfig } from "./kubernetes-connection-types";

const GATEWAY_ID = "4b6f2c1e-8a5d-4c3b-9e7f-1a2b3c4d5e6f";

const gatewayConfig = {
  app: AppConnection.Kubernetes,
  method: KubernetesConnectionMethod.GatewayServiceAccount,
  credentials: {},
  gatewayId: GATEWAY_ID
} as TKubernetesConnectionConfig;

const tokenConfig = (gatewayId?: string) =>
  ({
    app: AppConnection.Kubernetes,
    method: KubernetesConnectionMethod.ServiceAccountToken,
    credentials: { url: "https://k8s.example.com:6443", token: "service-account-token", sslRejectUnauthorized: true },
    gatewayId
  }) as TKubernetesConnectionConfig;

const httpError = (status: number, data: unknown = {}) =>
  new AxiosError("Request failed", AxiosError.ERR_BAD_RESPONSE, undefined, undefined, {
    status,
    statusText: "",
    data,
    headers: {},
    config: { headers: new AxiosHeaders() }
  });

describe("isGatewayAuthenticatedConnectionMethod", () => {
  it("is true only for the Kubernetes Gateway Service Account method", () => {
    expect(
      isGatewayAuthenticatedConnectionMethod(AppConnection.Kubernetes, KubernetesConnectionMethod.GatewayServiceAccount)
    ).toBe(true);
    expect(
      isGatewayAuthenticatedConnectionMethod(AppConnection.Kubernetes, KubernetesConnectionMethod.ServiceAccountToken)
    ).toBe(false);
    expect(
      isGatewayAuthenticatedConnectionMethod(AppConnection.SSH, KubernetesConnectionMethod.GatewayServiceAccount)
    ).toBe(false);
  });
});

describe("requiresGateway", () => {
  it("is true for both Kubernetes methods and false for an app with neither rule", () => {
    expect(requiresGateway(AppConnection.Kubernetes, KubernetesConnectionMethod.GatewayServiceAccount)).toBe(true);
    expect(requiresGateway(AppConnection.Kubernetes, KubernetesConnectionMethod.ServiceAccountToken)).toBe(true);
    expect(requiresGateway(AppConnection.AWS, "access-key")).toBe(false);
  });
});

describe("getKubernetesClusterTarget", () => {
  it("defaults the port to 443 and keeps an explicit one", () => {
    expect(getKubernetesClusterTarget("https://k8s.example.com")).toMatchObject({
      host: "k8s.example.com",
      port: 443
    });
    expect(getKubernetesClusterTarget("https://10.0.0.5:6443/")).toMatchObject({ host: "10.0.0.5", port: 6443 });
  });

  it("gives the gateway an IPv6 address without brackets", () => {
    expect(getKubernetesClusterTarget("https://[fd00::1]:6443")).toMatchObject({
      host: "fd00::1",
      hostHeader: "[fd00::1]:6443",
      port: 6443
    });
  });
});

describe("describeKubernetesValidationError", () => {
  it("names a gateway that runs outside a cluster", () => {
    const error = httpError(500, { message: "gateway: failed to read k8s sa ca cert" });
    expect(describeKubernetesValidationError(error, gatewayConfig)).toMatch(/not running inside a Kubernetes cluster/);
  });

  it("tells a gateway that cannot reach its API server apart from the API server's own errors", () => {
    const proxyError = httpError(500, { message: "gateway: failed to reach target due to networking error: timeout" });
    expect(describeKubernetesValidationError(proxyError, gatewayConfig)).toMatch(/could not reach its cluster/);
    expect(describeKubernetesValidationError(httpError(503), gatewayConfig)).toMatch(/returned an error \(HTTP 503\)/);
  });

  it("blames the right token for a 401", () => {
    expect(describeKubernetesValidationError(httpError(401), gatewayConfig)).toMatch(/gateway's service account token/);
    expect(describeKubernetesValidationError(httpError(401), tokenConfig())).toMatch(
      /rejected the service account token/
    );
  });

  it("points at the cluster URL when the server is not a Kubernetes API server", () => {
    expect(describeKubernetesValidationError(httpError(404), tokenConfig())).toMatch(
      /did not respond like a Kubernetes API server \(HTTP 404\)/
    );
  });

  it("asks for the CA certificate when the API server's certificate is not trusted", () => {
    const error = new AxiosError("self-signed certificate in certificate chain", "SELF_SIGNED_CERT_IN_CHAIN");
    expect(describeKubernetesValidationError(error, tokenConfig())).toMatch(/CA certificate/);
  });

  it("says the gateway could not reach the API server when the connection is refused", () => {
    const error = new AxiosError("connect ECONNREFUSED", "ECONNREFUSED");
    expect(describeKubernetesValidationError(error, tokenConfig(GATEWAY_ID))).toMatch(/gateway could not reach/);
  });

  it("points at the cluster URL when the reply is too large to be a Kubernetes version", () => {
    const error = new AxiosError("maxContentLength size of 65536 exceeded", AxiosError.ERR_BAD_RESPONSE);
    expect(describeKubernetesValidationError(error, tokenConfig(GATEWAY_ID))).toMatch(
      /did not respond like a Kubernetes API server/
    );
  });

  it("reports a relay that is down", () => {
    const error = new GatewayTransportError({ message: "relay closed", gatewayId: GATEWAY_ID });
    expect(describeKubernetesValidationError(error, gatewayConfig)).toMatch(/through its relay/);
  });

  it("never repeats the token", () => {
    const error = new AxiosError("Bearer service-account-token was refused", "ECONNRESET");
    expect(describeKubernetesValidationError(error, tokenConfig())).not.toContain("service-account-token");
  });
});

describe("a response read from the gateway's HTTP proxy", () => {
  it("is described the same way as a response axios rejected", () => {
    const outsideCluster = new KubernetesResponseError(500, "gateway: failed to read k8s sa ca cert");
    expect(describeKubernetesValidationError(outsideCluster, gatewayConfig)).toMatch(
      /not running inside a Kubernetes cluster/
    );
    expect(describeKubernetesValidationError(new KubernetesResponseError(401, "Unauthorized"), gatewayConfig)).toMatch(
      /gateway's service account token/
    );
  });

  it("is complete once it stops arriving, because the proxy leaves the connection open after an error", async () => {
    const stream = new PassThrough();
    const body = readBodyUntilIdle(stream, 20);
    stream.write('{"message": "gateway: ');
    stream.write('failed to read k8s sa ca cert"}');

    await expect(body).resolves.toBe('{"message": "gateway: failed to read k8s sa ca cert"}');
    expect(stream.destroyed).toBe(true);
  });

  it("is complete at the end of the stream without waiting", async () => {
    const stream = new PassThrough();
    const body = readBodyUntilIdle(stream, 60_000);
    stream.end('{"gitVersion":"v1.34.1"}');

    await expect(body).resolves.toBe('{"gitVersion":"v1.34.1"}');
  });

  it("fails when the stream is closed before it ends, as an aborted request leaves it", async () => {
    const stream = new PassThrough();
    const body = readBodyUntilIdle(stream, 60_000);
    stream.write('{"gitVersion":');
    stream.destroy();

    await expect(body).rejects.toMatchObject({ code: "ECONNABORTED" });
  });

  it("fails when the stream fails", async () => {
    const stream = new PassThrough();
    const body = readBodyUntilIdle(stream, 60_000);
    stream.destroy(new Error("socket hang up"));

    await expect(body).rejects.toThrow("socket hang up");
  });
});
