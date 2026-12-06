import { randomUUID } from "node:crypto";

import { OidcAuth, TOidcAuthRecord } from "../models/oidc-auth";
import { TOidcTemplatePatch } from "../services/dependencies";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { oidcAuthFactory } from "../testing/federated-auth-method-factories";
import { InMemoryTemplateLinkedAuthMethodStore } from "../testing/in-memory-template-linked-auth-method-store";
import { describeTemplateLinkedConfigStoreContract } from "../testing/template-linked-config-store-contract";
import { oidcTemplateLinkedFactory } from "../testing/template-linked-factories";

const inMemoryStore = () =>
  new InMemoryTemplateLinkedAuthMethodStore<OidcAuth, TOidcAuthRecord, TOidcTemplatePatch>((record: TOidcAuthRecord) =>
    OidcAuth.restore(record)
  );

describeAuthMethodStoreContract(
  "OidcAuthStore contract: in memory",
  async () => ({ store: inMemoryStore(), newIdentityId: inMemoryIdentityId }),
  oidcAuthFactory
);

describeTemplateLinkedConfigStoreContract(
  "OidcAuthStore template link contract: in memory",
  async () => ({ store: inMemoryStore(), newIdentityId: inMemoryIdentityId, newTemplateId: async () => randomUUID() }),
  oidcTemplateLinkedFactory
);
