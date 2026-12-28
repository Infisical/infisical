import { randomUUID } from "node:crypto";

import { LdapAuth, TLdapAuthRecord } from "../models/ldap-auth";
import { TLdapTemplatePatch } from "../services/dependencies";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { InMemoryTemplateLinkedAuthMethodStore } from "../testing/in-memory-template-linked-auth-method-store";
import { ldapAuthFactory } from "../testing/ldap-auth-factory";
import { describeTemplateLinkedConfigStoreContract } from "../testing/template-linked-config-store-contract";
import { ldapTemplateLinkedFactory } from "../testing/template-linked-factories";

const inMemoryStore = () =>
  new InMemoryTemplateLinkedAuthMethodStore<LdapAuth, TLdapAuthRecord, TLdapTemplatePatch>((record: TLdapAuthRecord) =>
    LdapAuth.restore(record)
  );

describeAuthMethodStoreContract(
  "LdapAuthStore contract: in memory",
  async () => ({ store: inMemoryStore(), newIdentityId: inMemoryIdentityId }),
  ldapAuthFactory
);

describeTemplateLinkedConfigStoreContract(
  "LdapAuthStore template link contract: in memory",
  async () => ({ store: inMemoryStore(), newIdentityId: inMemoryIdentityId, newTemplateId: async () => randomUUID() }),
  ldapTemplateLinkedFactory
);
