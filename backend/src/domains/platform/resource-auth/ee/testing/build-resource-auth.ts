import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";

import { TKubernetesProxyResolver, TKubernetesRequestExecutor } from "../../ce/services/dependencies";
import { AccessTokenSigner } from "../clients/access-token/signer";
import { TResourceAuthStores } from "../services/dependencies";
import { ResourceAuthMethodService } from "../services/resource-auth-method/service";
import { ResourceLoginService } from "../services/resource-login/service";
import { ResourceTokenService } from "../services/resource-token/service";
import { FakeAwsStsClient } from "./fake-aws-sts-client";
import { FakeGcpTokenClient } from "./fake-gcp-token-client";
import { FakeKubernetesClient } from "./fake-kubernetes-client";
import { InMemoryEnrollmentTokenStore } from "./in-memory-enrollment-token-store";
import { InMemoryLegacyIdentityNameStore } from "./in-memory-legacy-identity-name-store";
import { InMemoryResourceAuthBindingStore } from "./in-memory-resource-auth-binding-store";

export const RESOURCE_AUTH_SECRET = "test-resource-auth-secret";

const noopExecutor: TKubernetesRequestExecutor = async <T>() => ({ status: 200, data: {} as T });

// A Gateway-owned resolver that records what it was asked for and routes through a no-op tunnel.
export const recordingProxyResolver = () => {
  const calls: Parameters<TKubernetesProxyResolver>[0][] = [];
  const resolver: TKubernetesProxyResolver = async (input) => {
    calls.push(input);
    return {
      executor: noopExecutor,
      target: input.kubernetesHost || "the Kubernetes API server via the selected gateway"
    };
  };
  return { resolver, calls };
};

// The real RA services over in-memory stores, FakeKmsCore (real AES-GCM) and recording AWS, GCP and Kubernetes clients.
export const buildResourceAuth = () => {
  const resourceAuthBindingStore = new InMemoryResourceAuthBindingStore();
  const enrollmentTokenStore = new InMemoryEnrollmentTokenStore();
  const legacyIdentityNameStore = new InMemoryLegacyIdentityNameStore();
  const snapshotted = [resourceAuthBindingStore, enrollmentTokenStore];
  const transactionRunner = new InMemoryTransactionRunner<TResourceAuthStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({ resourceAuthBindingStore, enrollmentTokenStore, locks })
  );
  const kms = new FakeKmsCore();
  const kubernetesClient = new FakeKubernetesClient();
  const awsStsClient = new FakeAwsStsClient();
  const gcpTokenClient = new FakeGcpTokenClient();
  const accessTokenSigner = new AccessTokenSigner(RESOURCE_AUTH_SECRET);

  return {
    resourceAuthBindingStore,
    enrollmentTokenStore,
    legacyIdentityNameStore,
    transactionRunner,
    kms,
    kubernetesClient,
    awsStsClient,
    gcpTokenClient,
    accessTokenSigner,
    resourceAuthMethodService: new ResourceAuthMethodService(
      transactionRunner,
      resourceAuthBindingStore,
      enrollmentTokenStore,
      legacyIdentityNameStore,
      kms.kmsDataKeyService,
      kubernetesClient
    ),
    resourceLoginService: new ResourceLoginService(
      resourceAuthBindingStore,
      enrollmentTokenStore,
      kms.kmsDataKeyService,
      awsStsClient,
      gcpTokenClient,
      kubernetesClient
    ),
    resourceTokenService: new ResourceTokenService(transactionRunner, accessTokenSigner)
  };
};

export type TResourceAuthHarness = ReturnType<typeof buildResourceAuth>;
