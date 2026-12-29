import { Client, errors, generators } from "openid-client";

import { TOidcAuthRequest } from "./oidc-login-session";

type TCallbackParams = ReturnType<Client["callbackParams"]>;

export const buildOidcAuthorizationRedirect = ({
  client,
  supportsPKCE,
  scope
}: {
  client: Client;
  supportsPKCE: boolean;
  scope: string;
}) => {
  const [responseType = "code"] = client.metadata.response_types ?? [];
  const [redirectUri] = client.metadata.redirect_uris ?? [];
  const state = generators.state();
  const nonce = responseType.includes("id_token") ? generators.nonce() : undefined;
  const codeVerifier = supportsPKCE && responseType.includes("code") ? generators.codeVerifier() : undefined;

  const authorizationUrl = client.authorizationUrl({
    prompt: "login",
    scope,
    response_type: responseType,
    redirect_uri: redirectUri,
    state,
    ...(nonce ? { nonce } : {}),
    ...(codeVerifier ? { code_challenge: generators.codeChallenge(codeVerifier), code_challenge_method: "S256" } : {})
  });

  const authRequest: TOidcAuthRequest = {
    state,
    responseType,
    ...(nonce ? { nonce } : {}),
    ...(codeVerifier ? { codeVerifier } : {})
  };
  return { authorizationUrl, authRequest };
};

export const hasAuthorizationResponse = (params: TCallbackParams) => {
  const names = Object.keys(params);
  return names.length > 1 || (names.length === 1 && names[0] !== "iss");
};

export const exchangeOidcCallback = ({
  client,
  callbackParams,
  authRequest
}: {
  client: Client;
  callbackParams: TCallbackParams;
  authRequest: TOidcAuthRequest;
}) => {
  const [redirectUri] = client.metadata.redirect_uris ?? [];
  return client.callback(redirectUri, callbackParams, {
    state: authRequest.state,
    nonce: authRequest.nonce,
    code_verifier: authRequest.codeVerifier,
    response_type: authRequest.responseType
  });
};

export const isTemporaryProviderFailure = (error: unknown): error is Error => {
  // openid-client gives a timeout no code or response, so its message is the only way to recognize one.
  if (error instanceof errors.RPError) return error.message.startsWith("outgoing request timed out");
  if (!(error instanceof errors.OPError) || !error.response) return false;
  const { statusCode = 0 } = error.response;
  return statusCode >= 500 || statusCode === 429 || error.error === "temporarily_unavailable";
};

export const isOidcProtocolFailure = (error: unknown): error is Error => {
  if (error instanceof errors.RPError) return true;
  if (error instanceof errors.OPError) {
    return typeof error.error === "string" && error.error !== "server_error" && !error.error.startsWith("invalid");
  }
  return false;
};
