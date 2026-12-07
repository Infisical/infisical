import { safeRequest } from "@app/lib/validator";

import { TOidcDiscoveryClient } from "../../services/dependencies";

export class OidcDiscoveryClient implements TOidcDiscoveryClient {
  // eslint-disable-next-line class-methods-use-this
  async fetchDiscoveryDocument({
    discoveryUrl,
    caCert
  }: {
    discoveryUrl: string;
    caCert?: string;
  }): Promise<{ jwks_uri?: string }> {
    const { data } = await safeRequest.get<{ jwks_uri?: string }>(`${discoveryUrl}/.well-known/openid-configuration`, {
      ca: caCert
    });
    return data;
  }
}
