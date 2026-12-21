import { AxiosError, AxiosResponse } from "axios";

import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { TKubernetesProbeExecutor } from "../../services/dependencies";
import { KubernetesClient } from "./client";

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const requestPost = vi.hoisted(() => vi.fn());

vi.mock("@app/lib/config/request", () => ({ request: { get: vi.fn(), post: requestPost } }));

const respond =
  (status: number, statusText: string, data: unknown = {}): TKubernetesProbeExecutor =>
  async () => ({ status, statusText, data });

const failWith =
  (error: Error): TKubernetesProbeExecutor =>
  async () => {
    throw error;
  };

const axiosErrorWithStatus = (status: number) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "Unauthorized",
    data: {},
    headers: {},
    config: {}
  } as AxiosResponse);

const REVIEW_THROUGH_GATEWAY = {
  identityId: "identity-1",
  host: "https://localhost",
  port: 40123,
  kubernetesHost: "https://k8s.example.com",
  tokenReviewerJwt: "reviewer-jwt",
  serviceAccountJwt: "service-account-jwt",
  allowedAudience: "",
  verifyTlsCertificate: false,
  isThroughGateway: true
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("KubernetesClient.validateHostConnectivity", () => {
  test("should refuse a server error from the gateway as a gateway connection error", async () => {
    // Setup
    const client = new KubernetesClient();

    // Action
    const result = client.validateHostConnectivity({ executor: respond(503, "Service Unavailable") });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({
      name: "GatewayConnectionError",
      message: "Kubernetes API returned server error: 503 - Service Unavailable"
    });
  });

  test("should wrap a failed tunnel and a missing gateway, and pass a rule violation through", async () => {
    // Setup
    const client = new KubernetesClient();
    const passedThrough = new RuleViolationError({ name: "GatewayConnectionError", message: "no healthy gateway" });

    // Action
    const tunnelDown = client.validateHostConnectivity({ executor: failWith(new Error("tunnel down")) });
    const missing = client.validateHostConnectivity({
      executor: failWith(new EntityNotFoundError({ message: "gateway gone" }))
    });
    const rule = client.validateHostConnectivity({ executor: failWith(passedThrough) });

    // Assert
    await expect(tunnelDown).rejects.toMatchObject({
      name: "GatewayConnectionError",
      message: "Failed to connect to Kubernetes through gateway: tunnel down"
    });
    await expect(missing).rejects.toMatchObject({
      name: "GatewayConnectionError",
      message: "Failed to connect to Kubernetes through gateway: gateway gone"
    });
    await expect(rule).rejects.toBe(passedThrough);
  });

  test("should refuse API mode without a host", async () => {
    // Setup
    const client = new KubernetesClient();

    // Action
    const result = client.validateHostConnectivity({});

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "KubernetesHostConnectionError",
      message: "Kubernetes host is required for API mode validation"
    });
  });
});

describe("KubernetesClient.validateTokenReviewerPermissions", () => {
  test("should name a 401 after whose credentials were refused", async () => {
    // Setup
    const client = new KubernetesClient();

    // Action
    const gatewayAccount = client.validateTokenReviewerPermissions({ executor: respond(401, "Unauthorized") });
    const reviewerJwt = client.validateTokenReviewerPermissions({
      executor: respond(401, "Unauthorized"),
      tokenReviewerJwt: "reviewer-jwt"
    });

    // Assert
    await expect(gatewayAccount).rejects.toMatchObject({
      name: "GatewayTokenReviewPermissionError",
      message:
        "Gateway service account is not authorized. Verify the gateway is deployed correctly and has a valid service account."
    });
    await expect(reviewerJwt).rejects.toMatchObject({
      name: "TokenReviewerPermissionError",
      message:
        "The token reviewer JWT is invalid or expired. Please provide a valid service account token with TokenReview permissions."
    });
  });

  test("should explain a 403 with the API server's message and refuse an unexpected status", async () => {
    // Setup
    const client = new KubernetesClient();

    // Action
    const forbidden = client.validateTokenReviewerPermissions({
      executor: respond(403, "Forbidden", { message: "tokenreviews is forbidden" }),
      tokenReviewerJwt: "reviewer-jwt"
    });
    const unexpected = client.validateTokenReviewerPermissions({ executor: respond(418, "I'm a teapot") });
    const allowed = client.validateTokenReviewerPermissions({ executor: respond(201, "Created") });

    // Assert
    await expect(forbidden).rejects.toMatchObject({
      name: "TokenReviewerPermissionError",
      message:
        "tokenreviews is forbidden. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."
    });
    await expect(unexpected).rejects.toMatchObject({
      name: "GatewayTokenReviewPermissionError",
      message: "Unexpected response from Kubernetes API: 418 - I'm a teapot"
    });
    await expect(allowed).resolves.toBeUndefined();
  });
});

describe("KubernetesClient.reviewWithReviewerJwt", () => {
  test("should refuse a reviewer the API server rejects as an authentication refusal", async () => {
    // Setup
    const client = new KubernetesClient();
    requestPost.mockRejectedValue(axiosErrorWithStatus(401));

    // Action
    const refused = await client.reviewWithReviewerJwt(REVIEW_THROUGH_GATEWAY).catch((err: Error) => err);

    // Assert
    expect(refused).toBeInstanceOf(AuthenticationRefusedError);
    expect((refused as Error).name).toMatch(/TokenReviewerUnauthorized$/);
  });

  test("should name an unexpected failure a token review error", async () => {
    // Setup
    const client = new KubernetesClient();
    requestPost.mockRejectedValue(new Error("socket hang up"));

    // Action
    const result = client.reviewWithReviewerJwt(REVIEW_THROUGH_GATEWAY);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({ name: "KubernetesTokenReviewError", message: "socket hang up" });
  });
});
