/* eslint-disable max-classes-per-file */
import https from "https";

import type { TCreateTokenReviewResponse } from "@app/lib/credential-checks/kubernetes";

import {
  TJwksClient,
  TJwksKeySet,
  TKubernetesClient,
  TKubernetesProbeExecutor,
  TKubernetesProbeResponse,
  TOidcDiscoveryClient,
  TOutboundUrlGuard,
  TSpiffeBundleClient
} from "../services/dependencies";

// Serves the bundle a test set for every endpoint, or throws the error it set.
export class FakeSpiffeBundleClient implements TSpiffeBundleClient {
  readonly fetched: { endpointUrl: string; caCert?: string }[] = [];

  bundle = "";

  error?: Error;

  async fetchBundle(input: { endpointUrl: string; caCert?: string }): Promise<string> {
    this.fetched.push(input);
    if (this.error) throw this.error;
    return this.bundle;
  }
}

// Answers every discovery request with the document a test set, or throws the error it set.
export class FakeOidcDiscoveryClient implements TOidcDiscoveryClient {
  readonly requests: { discoveryUrl: string; caCert?: string }[] = [];

  constructor(
    public document: { jwks_uri?: string } = { jwks_uri: "https://issuer.example.com/jwks" },
    public error?: Error
  ) {}

  async fetchDiscoveryDocument(input: { discoveryUrl: string; caCert?: string }): Promise<{ jwks_uri?: string }> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.document;
  }
}

// Allows every URL except those a test refuses, with the error it set.
export class FakeOutboundUrlGuard implements TOutboundUrlGuard {
  readonly checked: string[] = [];

  readonly refused = new Map<string, Error>();

  async assertAllowed(url: string): Promise<void> {
    this.checked.push(url);
    const error = this.refused.get(url);
    if (error) throw error;
  }
}

// Serves the PEM keys a test set, by kid. A kid it does not hold is jwks-rsa's SigningKeyNotFoundError.
export class FakeJwksClient implements TJwksClient {
  readonly opened: { jwksUri: string; caCert?: string }[] = [];

  readonly keys = new Map<string, string>();

  // Thrown by open, as the URL pin would.
  openError?: Error;

  // Thrown by every key lookup, as a failed fetch would.
  fetchError?: Error;

  async open(input: { jwksUri: string; caCert?: string }): Promise<TJwksKeySet> {
    this.opened.push(input);
    if (this.openError) throw this.openError;
    return {
      getSigningKey: async (kid) => {
        if (this.fetchError) throw this.fetchError;
        const key = kid ? this.keys.get(kid) : undefined;
        if (!key) {
          const error = new Error(`Unable to find a signing key that matches '${kid}'`);
          error.name = "SigningKeyNotFoundError";
          throw error;
        }
        return key;
      },
      getSigningKeys: async () => {
        if (this.fetchError) throw this.fetchError;
        return [...this.keys.values()];
      }
    };
  }
}

type TReviewWithReviewerJwtInput = Parameters<TKubernetesClient["reviewWithReviewerJwt"]>[0];
type TReviewWithGatewayInput = Parameters<TKubernetesClient["reviewWithGatewayServiceAccount"]>[0];
type TSendThroughTunnelInput = Parameters<TKubernetesClient["sendThroughTunnel"]>[0];
type TProbeInput = { kubernetesHost?: string; tokenReviewerJwt?: string; executor?: TKubernetesProbeExecutor };

export const authenticatedReview = ({
  username = "system:serviceaccount:default:api",
  audiences = [] as string[]
} = {}): TCreateTokenReviewResponse => ({
  apiVersion: "authentication.k8s.io/v1",
  kind: "TokenReview",
  spec: { token: "" },
  status: { authenticated: true, user: { username, uid: "uid", groups: [] }, audiences }
});

// Answers every TokenReview with the review a test set, or throws the error it set. The probes pass unless a test
// refuses them; a probe given an executor sends one request through it, as the real probes do.
export class FakeKubernetesClient implements TKubernetesClient {
  readonly reviews: TReviewWithReviewerJwtInput[] = [];

  readonly gatewayReviews: TReviewWithGatewayInput[] = [];

  readonly tunnelled: TSendThroughTunnelInput[] = [];

  readonly hostProbes: TProbeInput[] = [];

  readonly reviewerProbes: TProbeInput[] = [];

  review: TCreateTokenReviewResponse = authenticatedReview();

  reviewError?: Error;

  probeError?: Error;

  tunnelResponse: TKubernetesProbeResponse = { status: 200, statusText: "OK", data: {} };

  // eslint-disable-next-line class-methods-use-this
  tunnelHttpsAgent(): https.Agent {
    return new https.Agent();
  }

  async reviewWithReviewerJwt(input: TReviewWithReviewerJwtInput): Promise<TCreateTokenReviewResponse> {
    this.reviews.push(input);
    if (this.reviewError) throw this.reviewError;
    return this.review;
  }

  async reviewWithGatewayServiceAccount(input: TReviewWithGatewayInput): Promise<TCreateTokenReviewResponse> {
    this.gatewayReviews.push(input);
    if (this.reviewError) throw this.reviewError;
    return this.review;
  }

  async sendThroughTunnel(input: TSendThroughTunnelInput): Promise<TKubernetesProbeResponse> {
    this.tunnelled.push(input);
    return this.tunnelResponse;
  }

  async validateHostConnectivity(input: TProbeInput): Promise<void> {
    this.hostProbes.push(input);
    if (this.probeError) throw this.probeError;
    if (input.executor) await input.executor("get", "/version");
  }

  async validateTokenReviewerPermissions(input: TProbeInput): Promise<void> {
    this.reviewerProbes.push(input);
    if (this.probeError) throw this.probeError;
    if (input.executor) await input.executor("post", "/apis/authentication.k8s.io/v1/tokenreviews", {});
  }
}
