import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { AuthorizationClient } from "../../models/authorization-client";
import { PublicOauthClient } from "../../models/public-oauth-client";
import { TClientMetadataDocumentClient, TOauthClientStore } from "../dependencies";

// The client an authorization request names. A public client's document isn't cached: the user is in the flow, so a
// changed document takes effect at once, and the token endpoint never needs it.
export const findAuthorizationClient = async (
  oauthClientStore: TOauthClientStore,
  clientMetadataDocumentClient: TClientMetadataDocumentClient,
  clientId: string
): Promise<AuthorizationClient> => {
  if (PublicOauthClient.isMetadataDocumentUrl(clientId)) return clientMetadataDocumentClient.fetch(clientId);

  const client = await oauthClientStore.findByClientId(clientId);
  if (!client) throw new AuthenticationRefusedError({ message: "OAuth client not found" });
  return client;
};
