import { TGetAgentVaultMcpAuthorizationRequestDTO } from "@app/hooks/api/agentVault/types";

export type TAuthorizeSearch = {
  client_id?: string;
  redirect_uri?: string;
  scope?: string;
  resource?: string;
  orgId?: string;
};

// Null when the link lacks what the server needs to check the app, which the page explains instead of asking.
export const toAuthorizationRequestParams = (
  search: TAuthorizeSearch
): TGetAgentVaultMcpAuthorizationRequestDTO | null => {
  if (!search.client_id || !search.redirect_uri || !search.resource) return null;
  return {
    clientId: search.client_id,
    redirectUri: search.redirect_uri,
    scope: search.scope,
    resource: search.resource,
    orgId: search.orgId
  };
};
