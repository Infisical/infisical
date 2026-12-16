import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { IdentityStore } from "../../ce/data-access/identity-store";
import { KubernetesAuthStore } from "../../ce/data-access/kubernetes-auth-store";
import { LdapAuthStore } from "../../ce/data-access/ldap-auth-store";
import { OidcAuthStore } from "../../ce/data-access/oidc-auth-store";
import { AccessTokenPolicy } from "../../ce/models/access-token-policy";
import { Identity } from "../../ce/models/identity";
import {
  kubernetesTemplateLinkedFactory,
  ldapTemplateLinkedFactory,
  oidcTemplateLinkedFactory
} from "../../ce/testing/template-linked-factories";
import { describeAuthTemplateStoreContract } from "../testing/auth-template-store-contract";
import { AuthTemplateStore } from "./auth-template-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

describe("AuthTemplateStore", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const linkIdentity = async ({
    orgId,
    templateId,
    authMethod
  }: {
    orgId: string;
    templateId: string;
    authMethod: string;
  }) => {
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId });
    await new IdentityStore(connection()).insert(identity);
    if (authMethod === "kubernetes") {
      await new KubernetesAuthStore(connection()).insert(
        kubernetesTemplateLinkedFactory.createLinked(identity.id, templateId, POLICY)
      );
    } else if (authMethod === "oidc") {
      await new OidcAuthStore(connection()).insert(
        oidcTemplateLinkedFactory.createLinked(identity.id, templateId, POLICY)
      );
    } else {
      await new LdapAuthStore(connection()).insert(
        ldapTemplateLinkedFactory.createLinked(identity.id, templateId, POLICY)
      );
    }
    return { identityId: identity.id, identityName: identity.name };
  };

  describeAuthTemplateStoreContract("AuthTemplateStore contract: postgres", async () => ({
    store: new AuthTemplateStore(connection()),
    newOrgId: async () => (await h.factories.organization()).id,
    linkIdentity
  }));
});
