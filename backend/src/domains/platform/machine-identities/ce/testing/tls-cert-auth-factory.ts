import { TlsCertAuth } from "../models/tls-cert-auth";
import { TAuthMethodModelFactory } from "./auth-method-store-contract";

export const tlsCertAuthFactory: TAuthMethodModelFactory<TlsCertAuth> = {
  create: (identityId, policy) =>
    TlsCertAuth.create({
      identityId,
      policy,
      encryptedCaCertificate: Buffer.from("encrypted-ca"),
      allowedCommonNames: "client-a,client-b",
      allowedSubjectAltNames: ["DNS:client.example.com", "URI:spiffe://example.org/workload"],
      verifyClientCertificateChain: false,
      bindAccessTokenToCertificate: false
    }),
  change: (tlsCertAuth, policy) => {
    tlsCertAuth.update(
      {
        encryptedCaCertificate: Buffer.from("rotated-ca"),
        allowedCommonNames: null,
        allowedSubjectAltNames: null,
        verifyClientCertificateChain: true,
        bindAccessTokenToCertificate: true
      },
      policy
    );
  }
};
