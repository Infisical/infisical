import { JwksClient as JwksRsaClient } from "jwks-rsa";

import { buildSsrfSafeJwksFetcher } from "@app/lib/validator";

import { TJwksClient, TJwksKeySet } from "../../services/dependencies";

// jwks-rsa over the SSRF safe fetcher, which pins the endpoint's address and never goes through a proxy.
export class JwksClient implements TJwksClient {
  // eslint-disable-next-line class-methods-use-this
  async open({ jwksUri, caCert }: { jwksUri: string; caCert?: string }): Promise<TJwksKeySet> {
    const client = new JwksRsaClient({ jwksUri, fetcher: await buildSsrfSafeJwksFetcher(jwksUri, { ca: caCert }) });
    return {
      getSigningKey: async (kid) => (await client.getSigningKey(kid)).getPublicKey(),
      getSigningKeys: async () => (await client.getSigningKeys()).map((key) => key.getPublicKey())
    };
  }
}
