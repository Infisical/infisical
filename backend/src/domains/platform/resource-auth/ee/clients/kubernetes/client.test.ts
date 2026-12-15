import { AxiosError, AxiosResponse } from "axios";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";
import { safeRequest } from "@app/lib/validator/safe-request";

import { TKubernetesRequestExecutor } from "../../../ce/services/dependencies";
import { KubernetesClient } from "./client";

vi.mock("@app/lib/validator", () => ({ blockLocalAndPrivateIpAddresses: vi.fn() }));
vi.mock("@app/lib/validator/safe-request", () => ({ safeRequest: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const errorContext = { resourceId: "gw-1", orgId: "org-1", resourceName: "gateway-one" };
const HOST = "k8s.example.com:6443";
const SA_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzeXN0ZW0ifQ.signature";
const REVIEWER_JWT = "reviewer-token";

// The HTTP layer's BadRequestError, which a domain cannot import, reproduced by its default name.
const validatorRefusal = (message: string) => Object.assign(new Error(message), { name: "BadRequest" });

const axiosResponseError = (status: number, data: unknown = {}) =>
  new AxiosError("Request failed", undefined, undefined, undefined, {
    status,
    statusText: "",
    data,
    headers: {},
    config: {}
  } as AxiosResponse);

type TCall = { method: "get" | "post"; path: string; body?: object; headers?: Record<string, string> };

// Answers each call in turn; a function throws instead of answering.
const scriptedExecutor = (answers: ({ status: number; data?: unknown } | (() => never))[]) => {
  const calls: TCall[] = [];
  const executor = (async (method: "get" | "post", path: string, body?: object, headers?: Record<string, string>) => {
    calls.push({ method, path, body, headers });
    const answer = answers[calls.length - 1];
    if (typeof answer === "function") answer();
    return answer as { status: number; data: unknown };
  }) as TKubernetesRequestExecutor;
  return { executor, calls };
};

const review = (status: unknown) => ({ status: 201, data: { status } });

const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return err as Error & { details?: Record<string, unknown> };
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  vi.mocked(blockLocalAndPrivateIpAddresses).mockReset();
  vi.mocked(safeRequest.get).mockReset();
  vi.mocked(safeRequest.post).mockReset();
});

describe("KubernetesClient.assertHostAllowed", () => {
  test("should check the host with an https scheme added", async () => {
    // Setup
    vi.mocked(blockLocalAndPrivateIpAddresses).mockResolvedValue(undefined as never);

    // Action
    await new KubernetesClient().assertHostAllowed(HOST);

    // Assert
    expect(blockLocalAndPrivateIpAddresses).toHaveBeenCalledWith(`https://${HOST}`);
  });

  test("should refuse a private address naming the host", async () => {
    // Setup
    vi.mocked(blockLocalAndPrivateIpAddresses).mockRejectedValue(validatorRefusal("Local IPs not allowed as URL"));

    // Action
    const err = await refusalOf(new KubernetesClient().assertHostAllowed("10.0.0.1"));

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe(
      "Kubernetes host '10.0.0.1' is not an allowed address: Local IPs not allowed as URL. Use an address Infisical can reach over the public internet, or use Token or AWS auth for a private cluster."
    );
  });

  test("should pass on an error that is not a refusal", async () => {
    // Setup
    const lookupFailure = new Error("EAI_AGAIN");
    vi.mocked(blockLocalAndPrivateIpAddresses).mockRejectedValue(lookupFailure);

    // Action
    const err = await refusalOf(new KubernetesClient().assertHostAllowed(HOST));

    // Assert
    expect(err).toBe(lookupFailure);
  });
});

describe("KubernetesClient.buildDirectExecutor", () => {
  test("should send requests to the host through the pinned client with its TLS settings", async () => {
    // Setup
    vi.mocked(safeRequest.post).mockResolvedValue({ status: 201, data: { ok: true } } as never);
    const { executor, target } = new KubernetesClient().buildDirectExecutor({
      kubernetesHost: HOST,
      caCertificate: "ca-pem",
      verifyTlsCertificate: true
    });

    // Action
    const res = await executor("post", "/apis/x", { a: 1 }, { "Content-Type": "application/json" });

    // Assert
    expect(target).toBe(HOST);
    expect(res).toEqual({ status: 201, data: { ok: true } });
    expect(safeRequest.post).toHaveBeenCalledWith(
      `https://${HOST}/apis/x`,
      { a: 1 },
      expect.objectContaining({
        ca: "ca-pem",
        rejectUnauthorized: true,
        servername: "k8s.example.com",
        headers: { "Content-Type": "application/json" }
      })
    );
  });

  test("should send no SNI name for an IP host", async () => {
    // Setup
    vi.mocked(safeRequest.get).mockResolvedValue({ status: 200, data: {} } as never);
    const { executor } = new KubernetesClient().buildDirectExecutor({
      kubernetesHost: "https://203.0.113.10:6443",
      verifyTlsCertificate: false
    });

    // Action
    await executor("get", "/version");

    // Assert
    expect(safeRequest.get).toHaveBeenCalledWith(
      "https://203.0.113.10:6443/version",
      expect.objectContaining({ servername: undefined, rejectUnauthorized: false, ca: undefined })
    );
  });
});

describe("KubernetesClient.validateReachable", () => {
  test("should only probe /version when there is no reviewer token", async () => {
    // Setup
    const { executor, calls } = scriptedExecutor([{ status: 401 }]);

    // Action
    await new KubernetesClient().validateReachable({ executor, target: HOST, isGatewayReviewer: false });

    // Assert
    expect(calls.map((call) => call.path)).toEqual(["/version"]);
  });

  test("should probe a TokenReview with the reviewer token", async () => {
    // Setup
    const { executor, calls } = scriptedExecutor([{ status: 200 }, { status: 201, data: {} }]);

    // Action
    await new KubernetesClient().validateReachable({
      executor,
      target: HOST,
      tokenReviewerJwt: REVIEWER_JWT,
      isGatewayReviewer: false
    });

    // Assert
    expect(calls[1]).toMatchObject({
      method: "post",
      path: "/apis/authentication.k8s.io/v1/tokenreviews",
      headers: { Authorization: `Bearer ${REVIEWER_JWT}` }
    });
  });

  test("should probe without our credential when the gateway reviews", async () => {
    // Setup
    const { executor, calls } = scriptedExecutor([{ status: 200 }, { status: 201, data: {} }]);

    // Action
    await new KubernetesClient().validateReachable({
      executor,
      target: HOST,
      tokenReviewerJwt: REVIEWER_JWT,
      isGatewayReviewer: true
    });

    // Assert
    expect(calls[1].headers).toEqual({ "Content-Type": "application/json" });
  });

  test("should refuse a host whose /version returns 404", async () => {
    // Setup
    const { executor } = scriptedExecutor([{ status: 404 }]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({ executor, target: HOST, isGatewayReviewer: false })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe(
      `${HOST} does not look like a Kubernetes API server: /version returned 404. Verify the host and port.`
    );
  });

  test("should refuse a host whose /version fails with a server error", async () => {
    // Setup
    const { executor } = scriptedExecutor([{ status: 503 }]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({ executor, target: HOST, isGatewayReviewer: false })
    );

    // Assert
    expect(err.message).toBe(`Kubernetes API server at ${HOST} returned 503. Verify the host is correct and healthy.`);
  });

  test("should keep the helper's name and message for a refused connection", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw new AxiosError("connect ECONNREFUSED", "ECONNREFUSED");
      }
    ]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({ executor, target: HOST, isGatewayReviewer: false })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.name).toBe("KubernetesHostConnectionRefused");
    expect(err.message).toBe(
      `Failed to connect to Kubernetes host at ${HOST}: Connection refused. Verify the host URL and ensure the kubernetes host is accessible.`
    );
  });

  test("should refuse as unauthenticated when a proxied review answers 401 by throwing", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      { status: 200 },
      () => {
        throw axiosResponseError(401);
      }
    ]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({
        executor,
        target: HOST,
        tokenReviewerJwt: REVIEWER_JWT,
        isGatewayReviewer: false
      })
    );

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.name).toBe("KubernetesTokenReviewerUnauthorized");
  });

  test("should refuse as unauthenticated when a direct review answers 403 by throwing", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      { status: 200 },
      () => {
        throw axiosResponseError(403);
      }
    ]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({
        executor,
        target: HOST,
        tokenReviewerJwt: REVIEWER_JWT,
        isGatewayReviewer: false
      })
    );

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.name).toBe("KubernetesTokenReviewerForbidden");
    expect(err.message).toBe(
      "Token reviewer JWT does not have permission to perform TokenReviews. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."
    );
  });

  test("should explain a gateway reviewer whose review answers 403 by throwing", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      { status: 200 },
      () => {
        throw axiosResponseError(403);
      }
    ]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({
        executor,
        target: HOST,
        tokenReviewerJwt: REVIEWER_JWT,
        isGatewayReviewer: true
      })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe(
      "The selected gateway could not review the token with its own service account. Gateway as Reviewer requires that gateway to run as a pod inside the cluster with the system:auth-delegator ClusterRole. Use the token reviewer JWT mode for a gateway outside the cluster."
    );
  });

  test("should explain a gateway reviewer that cannot complete the request", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw new Error("canceled");
      }
    ]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({ executor, target: HOST, isGatewayReviewer: true })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toContain("Gateway as Reviewer requires that gateway to run as a pod inside the cluster");
  });

  test("should wrap any other failure with the target", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw new Error("socket hang up");
      }
    ]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({ executor, target: HOST, isGatewayReviewer: false })
    );

    // Assert
    expect(err.message).toBe(`Failed to reach the Kubernetes API server at ${HOST}: socket hang up`);
  });

  test.each([
    [401, false, "The token reviewer JWT is invalid or expired. Provide a valid service account token."],
    [
      401,
      true,
      "The gateway's own service account is not authorized against the Kubernetes API server. Verify the gateway is deployed correctly."
    ],
    [
      403,
      false,
      "The token reviewer JWT cannot perform TokenReviews. Ensure its service account has the 'system:auth-delegator' ClusterRole binding."
    ],
    [
      403,
      true,
      "The gateway's own service account cannot perform TokenReviews. Ensure its service account has the 'system:auth-delegator' ClusterRole binding."
    ]
  ])("should refuse a review probe answered %i (gateway reviewer: %s)", async (status, isGatewayReviewer, message) => {
    // Setup
    const { executor } = scriptedExecutor([{ status: 200 }, { status }]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({
        executor,
        target: HOST,
        tokenReviewerJwt: REVIEWER_JWT,
        isGatewayReviewer
      })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe(message);
  });

  test("should pass on the API server's message for another failed probe", async () => {
    // Setup
    const { executor } = scriptedExecutor([{ status: 200 }, { status: 422, data: { message: "bad review" } }]);

    // Action
    const err = await refusalOf(
      new KubernetesClient().validateReachable({
        executor,
        target: HOST,
        tokenReviewerJwt: REVIEWER_JWT,
        isGatewayReviewer: false
      })
    );

    // Assert
    expect(err.message).toBe("Kubernetes API server rejected the token review check: bad review");
  });
});

describe("KubernetesClient.reviewServiceAccountToken", () => {
  const reviewInput = (executor: TKubernetesRequestExecutor, overrides: Record<string, unknown> = {}) => ({
    jwt: SA_JWT,
    executor,
    target: HOST,
    tokenReviewerJwt: REVIEWER_JWT,
    isGatewayReviewer: false,
    allowedAudience: "",
    errorContext,
    ...overrides
  });

  test("should return the reviewed service account", async () => {
    // Setup
    const { executor, calls } = scriptedExecutor([
      review({
        authenticated: true,
        user: { username: "system:serviceaccount:infra:gateway", uid: "u", groups: [] },
        audiences: ["infisical"]
      })
    ]);

    // Action
    const reviewed = await new KubernetesClient().reviewServiceAccountToken(
      reviewInput(executor, { allowedAudience: "infisical" })
    );

    // Assert
    expect(reviewed).toEqual({ namespace: "infra", serviceAccountName: "gateway", audiences: ["infisical"] });
    expect(calls[0].body).toEqual({
      apiVersion: "authentication.k8s.io/v1",
      kind: "TokenReview",
      spec: { token: SA_JWT, audiences: ["infisical"] }
    });
    expect(calls[0].headers).toEqual({ "Content-Type": "application/json", Authorization: `Bearer ${REVIEWER_JWT}` });
  });

  test("should let the incoming token review itself when no reviewer is configured", async () => {
    // Setup
    const { executor, calls } = scriptedExecutor([
      review({ authenticated: true, user: { username: "system:serviceaccount:infra:gateway" } })
    ]);

    // Action
    const reviewed = await new KubernetesClient().reviewServiceAccountToken(
      reviewInput(executor, { tokenReviewerJwt: "" })
    );

    // Assert
    expect(reviewed.audiences).toEqual([]);
    expect(calls[0].headers?.Authorization).toBe(`Bearer ${SA_JWT}`);
    expect(calls[0].body).toEqual({
      apiVersion: "authentication.k8s.io/v1",
      kind: "TokenReview",
      spec: { token: SA_JWT }
    });
  });

  test("should send no credential when the gateway reviews", async () => {
    // Setup
    const { executor, calls } = scriptedExecutor([
      review({ authenticated: true, user: { username: "system:serviceaccount:infra:gateway" } })
    ]);

    // Action
    await new KubernetesClient().reviewServiceAccountToken(reviewInput(executor, { isGatewayReviewer: true }));

    // Assert
    expect(calls[0].headers).toEqual({ "Content-Type": "application/json" });
  });

  test("should refuse as token_review_forbidden when the API server answers 403", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw axiosResponseError(403);
      }
    ]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe(
      "Token reviewer JWT does not have permission to perform TokenReviews. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."
    );
    expect(err.details).toEqual({ reasonCode: "token_review_forbidden", ...errorContext });
  });

  test("should refuse as token_review_forbidden when the API server answers 401", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw axiosResponseError(401);
      }
    ]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe(
      "Token reviewer JWT is invalid or expired. Please verify the token reviewer JWT is correct and has not expired."
    );
    expect(err.details).toEqual({ reasonCode: "token_review_forbidden", ...errorContext });
  });

  test("should redact the tokens from a message the API server echoes", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw axiosResponseError(500, { message: `cannot review ${SA_JWT} with ${REVIEWER_JWT}` });
      }
    ]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err.message).toBe("cannot review [REDACTED] with [REDACTED]");
    expect(err.details).toMatchObject({ reasonCode: "token_review_request_failed" });
  });

  test("should refuse as token_review_request_failed when the request cannot be made", async () => {
    // Setup
    const { executor } = scriptedExecutor([
      () => {
        throw new Error("tunnel closed");
      }
    ]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err.message).toBe(
      `Could not reach the Kubernetes API server at ${HOST} to review the service account token.`
    );
    expect(err.details).toEqual({ reasonCode: "token_review_request_failed", ...errorContext });
  });

  test("should refuse a Status object in place of a review", async () => {
    // Setup
    const { executor } = scriptedExecutor([{ status: 401, data: { status: "Failure", message: "Unauthorized" } }]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("The Kubernetes API server did not return a token review: Unauthorized");
    expect(err.details).toMatchObject({ reasonCode: "token_review_malformed_response" });
  });

  test("should refuse a review that reports an error", async () => {
    // Setup
    const { executor } = scriptedExecutor([review({ error: "token expired" })]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err.message).toBe("Kubernetes token review failed: token expired");
    expect(err.details).toMatchObject({ reasonCode: "token_review_error" });
  });

  test("should refuse a token the review did not authenticate", async () => {
    // Setup
    const { executor } = scriptedExecutor([review({ authenticated: false })]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err.message).toBe("Access denied: the Kubernetes service account token is not authenticated.");
    expect(err.details).toEqual({ reasonCode: "token_not_authenticated", ...errorContext });
  });

  test("should refuse a user that is not a service account", async () => {
    // Setup
    const { executor } = scriptedExecutor([review({ authenticated: true, user: { username: "alice" } })]);

    // Action
    const err = await refusalOf(new KubernetesClient().reviewServiceAccountToken(reviewInput(executor)));

    // Assert
    expect(err.message).toBe(
      "Access denied: 'alice' is not a Kubernetes service account. The gateway must authenticate with a service account token."
    );
    expect(err.details).toMatchObject({ reasonCode: "not_a_service_account" });
  });
});
