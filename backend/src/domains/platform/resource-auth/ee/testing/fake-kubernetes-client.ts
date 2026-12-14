import { RuleViolationError } from "@app/domains/lib/errors";

import { TKubernetesExecutorTarget, TKubernetesRequestExecutor } from "../../ce/services/dependencies";
import { TKubernetesClient, TLoginErrorContext } from "../services/dependencies";

const noopExecutor: TKubernetesRequestExecutor = async <T>() => ({ status: 200, data: {} as T });

type TReviewInput = {
  jwt: string;
  executor: TKubernetesRequestExecutor;
  target: string;
  tokenReviewerJwt: string;
  isGatewayReviewer: boolean;
  allowedAudience: string;
  errorContext: TLoginErrorContext;
};

type TReviewed = { namespace: string; serviceAccountName: string; audiences: string[] };

// Records every call. A host in `refusedHosts` is refused as an internal address, `unreachable` fails the config-time
// probe, and a review answers `reviewed` unless `reviewFailure` is set.
export class FakeKubernetesClient implements TKubernetesClient {
  readonly refusedHosts = new Set<string>();

  unreachable: Error | null = null;

  reviewed: TReviewed = { namespace: "infra", serviceAccountName: "gateway", audiences: [] };

  reviewFailure: Error | null = null;

  readonly hostChecks: string[] = [];

  readonly directExecutors: { kubernetesHost: string; caCertificate?: string; verifyTlsCertificate: boolean }[] = [];

  readonly probes: { target: string; tokenReviewerJwt?: string; isGatewayReviewer: boolean }[] = [];

  readonly reviews: TReviewInput[] = [];

  async assertHostAllowed(kubernetesHost: string): Promise<void> {
    this.hostChecks.push(kubernetesHost);
    if (this.refusedHosts.has(kubernetesHost)) {
      throw new RuleViolationError({ message: "Local IPs not allowed as URL" });
    }
  }

  buildDirectExecutor(input: {
    kubernetesHost: string;
    caCertificate?: string;
    verifyTlsCertificate: boolean;
  }): TKubernetesExecutorTarget {
    this.directExecutors.push(input);
    return { executor: noopExecutor, target: input.kubernetesHost };
  }

  async validateReachable({
    target,
    tokenReviewerJwt,
    isGatewayReviewer
  }: Parameters<TKubernetesClient["validateReachable"]>[0]): Promise<void> {
    this.probes.push({ target, tokenReviewerJwt, isGatewayReviewer });
    if (this.unreachable) throw this.unreachable;
  }

  async reviewServiceAccountToken(input: TReviewInput): Promise<TReviewed> {
    this.reviews.push(input);
    if (this.reviewFailure) throw this.reviewFailure;
    return { ...this.reviewed, audiences: [...this.reviewed.audiences] };
  }
}
