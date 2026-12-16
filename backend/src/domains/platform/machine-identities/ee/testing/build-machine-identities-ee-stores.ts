import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { AccessTokenPolicy } from "../../ce/models/access-token-policy";
import { Identity } from "../../ce/models/identity";
import { KubernetesAuth, TKubernetesAuthRecord } from "../../ce/models/kubernetes-auth";
import { LdapAuth, TLdapAuthRecord } from "../../ce/models/ldap-auth";
import { OidcAuth, TOidcAuthRecord } from "../../ce/models/oidc-auth";
import { TKubernetesTemplatePatch, TLdapTemplatePatch, TOidcTemplatePatch } from "../../ce/services/dependencies";
import { InMemoryIdentityStore } from "../../ce/testing/in-memory-identity-store";
import { InMemoryTemplateLinkedAuthMethodStore } from "../../ce/testing/in-memory-template-linked-auth-method-store";
import {
  kubernetesTemplateLinkedFactory,
  ldapTemplateLinkedFactory,
  oidcTemplateLinkedFactory
} from "../../ce/testing/template-linked-factories";
import { TMachineIdentitiesEeStores } from "../services/dependencies";
import { InMemoryAuthTemplateStore } from "./in-memory-auth-template-store";

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

// The template store and the configs it links, in memory, with a runner that rolls them all back together.
export const buildMachineIdentitiesEeStores = () => {
  const identityStore = new InMemoryIdentityStore();
  const kubernetesAuthStore = new InMemoryTemplateLinkedAuthMethodStore<
    KubernetesAuth,
    TKubernetesAuthRecord,
    TKubernetesTemplatePatch
  >((record: TKubernetesAuthRecord) => KubernetesAuth.restore(record));
  const oidcAuthStore = new InMemoryTemplateLinkedAuthMethodStore<OidcAuth, TOidcAuthRecord, TOidcTemplatePatch>(
    (record: TOidcAuthRecord) => OidcAuth.restore(record)
  );
  const ldapAuthStore = new InMemoryTemplateLinkedAuthMethodStore<LdapAuth, TLdapAuthRecord, TLdapTemplatePatch>(
    (record: TLdapAuthRecord) => LdapAuth.restore(record)
  );
  const authTemplateStore = new InMemoryAuthTemplateStore(identityStore, {
    kubernetes: kubernetesAuthStore,
    oidc: oidcAuthStore,
    ldap: ldapAuthStore
  });
  const stores: TMachineIdentitiesEeStores = { authTemplateStore, kubernetesAuthStore, oidcAuthStore, ldapAuthStore };
  const snapshotted = [identityStore, authTemplateStore, kubernetesAuthStore, oidcAuthStore, ldapAuthStore];
  const transactionRunner = new InMemoryTransactionRunner<TMachineIdentitiesEeStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    () => stores
  );

  let linkedCount = 0;
  // A new identity whose config of the method links the template, with the settings the factories write.
  const linkIdentity = async ({
    orgId,
    templateId,
    authMethod,
    name,
    projectId = null
  }: {
    orgId: string;
    templateId: string;
    authMethod: string;
    name?: string;
    projectId?: string | null;
  }) => {
    const identity = Identity.create({ name: name ?? `identity-${(linkedCount += 1)}`, orgId, projectId });
    await identityStore.insert(identity);
    if (authMethod === "kubernetes") {
      await kubernetesAuthStore.insert(kubernetesTemplateLinkedFactory.createLinked(identity.id, templateId, POLICY));
    } else if (authMethod === "oidc") {
      await oidcAuthStore.insert(oidcTemplateLinkedFactory.createLinked(identity.id, templateId, POLICY));
    } else {
      await ldapAuthStore.insert(ldapTemplateLinkedFactory.createLinked(identity.id, templateId, POLICY));
    }
    return { identityId: identity.id, identityName: identity.name };
  };

  return {
    identityStore,
    authTemplateStore,
    kubernetesAuthStore,
    oidcAuthStore,
    ldapAuthStore,
    transactionRunner,
    linkIdentity
  };
};
