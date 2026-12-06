import { randomUUID } from "node:crypto";

import { KubernetesAuth, TKubernetesAuthRecord } from "../models/kubernetes-auth";
import { TKubernetesTemplatePatch } from "../services/dependencies";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { kubernetesAuthFactory } from "../testing/federated-auth-method-factories";
import { InMemoryTemplateLinkedAuthMethodStore } from "../testing/in-memory-template-linked-auth-method-store";
import { describeTemplateLinkedConfigStoreContract } from "../testing/template-linked-config-store-contract";
import { kubernetesTemplateLinkedFactory } from "../testing/template-linked-factories";

const inMemoryStore = () =>
  new InMemoryTemplateLinkedAuthMethodStore<KubernetesAuth, TKubernetesAuthRecord, TKubernetesTemplatePatch>(
    (record: TKubernetesAuthRecord) => KubernetesAuth.restore(record)
  );

describeAuthMethodStoreContract(
  "KubernetesAuthStore contract: in memory",
  async () => ({ store: inMemoryStore(), newIdentityId: inMemoryIdentityId }),
  kubernetesAuthFactory
);

describeTemplateLinkedConfigStoreContract(
  "KubernetesAuthStore template link contract: in memory",
  async () => ({ store: inMemoryStore(), newIdentityId: inMemoryIdentityId, newTemplateId: async () => randomUUID() }),
  kubernetesTemplateLinkedFactory
);
