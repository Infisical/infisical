import { KubernetesAuth, TKubernetesAuthRecord } from "../models/kubernetes-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { kubernetesAuthFactory } from "../testing/federated-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "KubernetesAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TKubernetesAuthRecord) => KubernetesAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  kubernetesAuthFactory
);
