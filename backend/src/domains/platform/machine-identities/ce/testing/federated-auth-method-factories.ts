import { JwtAuth, JwtConfigurationType } from "../models/jwt-auth";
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
