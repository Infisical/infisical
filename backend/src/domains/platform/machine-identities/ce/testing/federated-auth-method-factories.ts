import { JwtAuth, JwtConfigurationType } from "../models/jwt-auth";
import { KubernetesAuth, KubernetesTokenReviewMode } from "../models/kubernetes-auth";
import { OidcAuth } from "../models/oidc-auth";
import { SpiffeAuth, SpiffeTrustBundleProfile } from "../models/spiffe-auth";
import { TAuthMethodModelFactory } from "./auth-method-store-contract";

export const jwtAuthFactory: TAuthMethodModelFactory<JwtAuth> = {
  create: (identityId, policy) =>
    JwtAuth.create({
      identityId,
      policy,
      configurationType: JwtConfigurationType.STATIC,
      jwksUrl: "",
      encryptedJwksCaCert: Buffer.from("ca-cert-blob"),
      encryptedPublicKeys: Buffer.from("public-keys-blob"),
      boundIssuer: "https://issuer.example.com",
      boundAudiences: "aud-a, aud-b",
      boundClaims: { "repository.owner": "acme" },
      boundSubject: ""
    }),
  change: (jwtAuth, policy) =>
    jwtAuth.update(
      { boundSubject: "repo:acme/*", boundClaims: { team: "platform" }, encryptedPublicKeys: Buffer.from("rotated") },
      policy
    )
};

export const oidcAuthFactory: TAuthMethodModelFactory<OidcAuth> = {
  create: (identityId, policy) =>
    OidcAuth.create({
      identityId,
      policy,
      templateId: null,
      oidcDiscoveryUrl: "https://token.actions.githubusercontent.com",
      encryptedCaCertificate: Buffer.from("ca-cert-blob"),
      boundIssuer: "https://token.actions.githubusercontent.com",
      boundAudiences: "",
      boundClaims: { repository: "acme/*" },
      claimMetadataMapping: { repo: "repository" },
      boundSubject: ""
    }),
  change: (oidcAuth, policy) =>
    oidcAuth.update({ boundSubject: "repo:acme/app:*", claimMetadataMapping: { ref: "ref" } }, policy)
};

export const spiffeAuthFactory: TAuthMethodModelFactory<SpiffeAuth> = {
  create: (identityId, policy) =>
    SpiffeAuth.create({
      identityId,
      policy,
      trustDomain: "example.org",
      allowedSpiffeIds: "spiffe://example.org/ns/*/sa/api",
      allowedAudiences: "infisical",
      configurationType: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE,
      encryptedCaBundleJwks: null,
      bundleEndpointUrl: "https://spire.example.org/bundle",
      encryptedBundleEndpointCaCert: Buffer.from("ca-cert-blob"),
      bundleRefreshHintSeconds: 300
    }),
  change: (spiffeAuth, policy) =>
    spiffeAuth.update(
      {
        configurationType: SpiffeTrustBundleProfile.STATIC,
        encryptedCaBundleJwks: Buffer.from("bundle-blob"),
        bundleEndpointUrl: null,
        encryptedBundleEndpointCaCert: null,
        allowedSpiffeIds: "spiffe://example.org/batch"
      },
      policy
    )
};

export const kubernetesAuthFactory: TAuthMethodModelFactory<KubernetesAuth> = {
  create: (identityId, policy) =>
    KubernetesAuth.create({
      identityId,
      policy,
      kubernetesHost: "https://k8s.example.com:6443",
      tokenReviewMode: KubernetesTokenReviewMode.Api,
      allowedNamespaces: "default",
      allowedNames: "api",
      allowedAudience: "",
      encryptedKubernetesTokenReviewerJwt: Buffer.from("reviewer-jwt-blob"),
      encryptedKubernetesCaCertificate: Buffer.from("ca-cert-blob"),
      gatewayV2Id: null,
      gatewayPoolId: null,
      verifyTlsCertificate: true,
      templateId: null,
      isTokenReviewerJwtTemplateSourced: false
    }),
  change: (kubernetesAuth, policy) =>
    kubernetesAuth.update(
      {
        allowedNamespaces: "default, kube-*",
        allowedAudience: "infisical",
        encryptedKubernetesTokenReviewerJwt: null,
        verifyTlsCertificate: false
      },
      policy
    )
};
