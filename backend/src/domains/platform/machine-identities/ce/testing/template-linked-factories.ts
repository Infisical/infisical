import { KubernetesAuth, KubernetesTokenReviewMode } from "../models/kubernetes-auth";
import { LdapAuth } from "../models/ldap-auth";
import { OidcAuth } from "../models/oidc-auth";
import { TKubernetesTemplatePatch, TLdapTemplatePatch, TOidcTemplatePatch } from "../services/dependencies";
import { kubernetesAuthFactory, oidcAuthFactory } from "./federated-auth-method-factories";
import { ldapAuthFactory } from "./ldap-auth-factory";
import { TTemplateLinkedModelFactory } from "./template-linked-config-store-contract";

export const kubernetesTemplateLinkedFactory: TTemplateLinkedModelFactory<KubernetesAuth, TKubernetesTemplatePatch> = {
  createLinked: (identityId, templateId, policy) => {
    const config = kubernetesAuthFactory.create(identityId, policy);
    config.update({ templateId }, policy);
    return config;
  },
  // The gateway columns stay null so Postgres needs no gateway rows.
  patch: {
    kubernetesHost: "https://k8s-2.example.com:6443",
    tokenReviewMode: KubernetesTokenReviewMode.Gateway,
    allowedAudience: "template-audience",
    verifyTlsCertificate: false,
    encryptedKubernetesCaCertificate: Buffer.from("template-ca"),
    encryptedKubernetesTokenReviewerJwt: Buffer.from("template-reviewer-jwt"),
    isTokenReviewerJwtTemplateSourced: true,
    gatewayId: null,
    gatewayV2Id: null,
    gatewayPoolId: null
  }
};

export const oidcTemplateLinkedFactory: TTemplateLinkedModelFactory<OidcAuth, TOidcTemplatePatch> = {
  createLinked: (identityId, templateId, policy) => {
    const config = oidcAuthFactory.create(identityId, policy);
    config.update({ templateId }, policy);
    return config;
  },
  patch: {
    oidcDiscoveryUrl: "https://idp.example.com",
    boundIssuer: "https://idp.example.com",
    boundAudiences: "infisical",
    encryptedCaCertificate: null
  }
};

export const ldapTemplateLinkedFactory: TTemplateLinkedModelFactory<LdapAuth, TLdapTemplatePatch> = {
  createLinked: (identityId, templateId, policy) => {
    const config = ldapAuthFactory.create(identityId, policy);
    config.update({ templateId, lockout: {} }, policy);
    return config;
  },
  patch: {
    url: "ldaps://ldap-template.example.com:636",
    searchBase: "ou=services,dc=example,dc=com",
    encryptedBindDN: Buffer.from("template-bind-dn"),
    encryptedBindPass: Buffer.from("template-bind-pass"),
    encryptedLdapCaCertificate: Buffer.from("template-ca")
  }
};
