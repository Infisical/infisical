import { FastifyRequest } from "fastify";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";

export const OIDC_SESSION_COOKIE = "oidc-session";
const LEGACY_SESSION_COOKIE = "sessionId";

export type TOidcSession = FastifyRequest["session"];

export type TOidcIdentifierType = "domain" | "orgSlug";

export type TOidcAuthRequest = {
  state: string;
  nonce?: string;
  codeVerifier?: string;
  responseType: string;
};

export type TOidcPendingContext = {
  identifier: string;
  identifierType: TOidcIdentifierType;
  callbackPort?: string;
};

export type TOidcPendingLogin = TOidcPendingContext & { authRequest: TOidcAuthRequest };

type TLegacyAuthRequest = {
  state?: string;
  nonce?: string;
  code_verifier?: string;
  response_type?: string;
};

export const EXPIRED_OIDC_SESSION_MESSAGE =
  "Your OIDC login session has expired or was not started. Start the login again.";

export const expiredOidcSessionError = () => new RuleViolationError({ message: EXPIRED_OIDC_SESSION_MESSAGE });

export const oidcProviderUnavailableError = (cause: Error) =>
  new ExternalSystemError({
    name: "OidcProviderUnavailable",
    message:
      "Your identity provider is temporarily unavailable. Refresh this page to try again, or start the login again.",
    cause
  });

// A login started on a pod of the previous release comes back with only that release's cookie.
export const adoptLegacySessionCookie = async (req: FastifyRequest) => {
  const legacySessionId = req.cookies[LEGACY_SESSION_COOKIE];
  if (!req.cookies[OIDC_SESSION_COOKIE] && legacySessionId) req.cookies[OIDC_SESSION_COOKIE] = legacySessionId;
};

const legacyKeyFor = (issuer: string) => {
  try {
    const { hostname } = new URL(issuer);
    return hostname ? `oidc:${hostname}` : undefined;
  } catch {
    return undefined;
  }
};

export const savePendingOidcLogin = async (req: FastifyRequest, pending: TOidcPendingLogin) => {
  await req.session.regenerate();
  req.session.set("oidcIdentifier", pending.identifier);
  req.session.set("oidcIdentifierType", pending.identifierType);
  if (pending.callbackPort) req.session.set("callbackPort", pending.callbackPort);
  req.session.set("oidcAuthRequest", pending.authRequest);
  await req.session.save();
};

export const readPendingOidcContext = (session: TOidcSession): TOidcPendingContext => {
  const identifier = session.get("oidcIdentifier");
  if (!identifier) throw expiredOidcSessionError();
  const callbackPort = session.get("callbackPort");
  return {
    identifier,
    identifierType: session.get("oidcIdentifierType") === "orgSlug" ? "orgSlug" : "domain",
    ...(callbackPort ? { callbackPort } : {})
  };
};

export const readOidcAuthRequest = (session: TOidcSession, issuer: string): TOidcAuthRequest | undefined => {
  const stored = session.get("oidcAuthRequest");
  if (stored?.state) return stored;

  const legacyKey = legacyKeyFor(issuer);
  const legacy = legacyKey ? (Reflect.get(session, legacyKey) as TLegacyAuthRequest | undefined) : undefined;
  if (!legacy?.state) return undefined;
  return {
    state: legacy.state,
    responseType: legacy.response_type ?? "code",
    ...(legacy.nonce ? { nonce: legacy.nonce } : {}),
    ...(legacy.code_verifier ? { codeVerifier: legacy.code_verifier } : {})
  };
};

export const saveOidcFailureMessage = async (session: TOidcSession, issuer: string, message: string) => {
  session.set("oidcAuthRequest", undefined);
  const legacyKey = legacyKeyFor(issuer);
  if (legacyKey) Reflect.deleteProperty(session, legacyKey);
  session.set("messages", [...(session.get("messages") ?? []), message]);
  await session.save();
};

export const consumeOidcFailureMessages = async (session: TOidcSession) => {
  const messages = session.get("messages");
  await session.destroy();
  return messages;
};
