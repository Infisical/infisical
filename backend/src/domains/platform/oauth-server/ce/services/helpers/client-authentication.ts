import { OauthClient } from "../../models/oauth-client";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../../models/oauth-grant-refused-error";
import { TOauthClientStore } from "../dependencies";

// Missing ones are refused as RFC 6749 `invalid_client`; a public client sends only its ID.
export type TClientCredentials = { clientId?: string; clientSecret?: string };

export const authenticateOauthClient = async (
  oauthClientStore: TOauthClientStore,
  { clientId, clientSecret }: TClientCredentials
): Promise<OauthClient> => {
  if (!clientId || !clientSecret) {
    throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidClient, "Missing OAuth client credentials.");
  }

  const client = await oauthClientStore.findByClientId(clientId);
  if (!client || !(await client.verifySecret(clientSecret))) {
    throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidClient, "Invalid OAuth client credentials.");
  }

  return client;
};
