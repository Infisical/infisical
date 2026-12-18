import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto";

import { TAzureCaller } from "../../models/azure-auth";
import { TAzureIdentityClient } from "../../services/dependencies";

type TAzureJwksResponse = {
  keys: { kid: string; x5c: string[] }[];
};

type TDecodedAzureJwt = {
  header: { kid: string };
  payload: { aud: string };
};

// The JWT library's and the HTTP client's errors pass through, as legacy let them.
export class AzureIdentityClient implements TAzureIdentityClient {
  // eslint-disable-next-line class-methods-use-this
  async verifyToken({
    tenantId,
    resource,
    jwt
  }: {
    tenantId: string;
    resource: string;
    jwt: string;
  }): Promise<TAzureCaller> {
    const decodedJwt = crypto.jwt().decode(jwt, { complete: true }) as TDecodedAzureJwt;
    const { kid } = decodedJwt.header;

    const { data } = await request.get<TAzureJwksResponse>(
      `https://login.microsoftonline.com/${tenantId}/discovery/keys`
    );
    const signingKey = data.keys.find((key) => key.kid === kid);
    if (!signingKey) throw new AuthenticationRefusedError({ message: "Invalid signing key" });

    const publicKey = `-----BEGIN CERTIFICATE-----\n${signingKey.x5c[0]}\n-----END CERTIFICATE-----`;

    // A custom resource (https://management.azure.com&client_id=value, say) is issued with no trailing slash on its
    // audience, while the stored resource may have one.
    const audience = !decodedJwt.payload.aud.endsWith("/") && resource.endsWith("/") ? resource.slice(0, -1) : resource;

    return crypto.jwt().verify(jwt, publicKey, {
      audience,
      issuer: `https://sts.windows.net/${tenantId}/`
    }) as TAzureCaller;
  }
}
