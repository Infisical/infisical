import { AxiosError, isAxiosError } from "axios";
import RE2 from "re2";

import {
  DependencyTimeoutError,
  DomainError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { PRIVATE_ADDRESS_REFUSED_MESSAGE } from "@app/lib/validator";

// The `name` of every use-time refusal, so API clients and alerts can tell "Azure refused the key" from a caller
// mistake. It clears by itself once an admin fixes the key: the request does not have to change.
export const EXTERNAL_KMS_REFUSED_ERROR_NAME = "ExternalKmsRefused";

export type TAzureKmsFailureReason =
  | "secret-expired"
  | "secret-invalid"
  | "app-not-found"
  | "tenant-not-found"
  | "credential-refused"
  | "entra-throttled"
  | "entra-unavailable"
  | "entra-unreachable"
  | "vault-token-rejected"
  | "vault-firewall"
  | "vault-public-access-disabled"
  | "vault-permission"
  | "vault-forbidden"
  | "key-not-found"
  | "key-type"
  | "key-managed"
  | "key-disabled"
  | "key-operations"
  | "key-expired"
  | "key-not-yet-valid"
  | "vault-bad-request"
  | "vault-throttled"
  | "vault-unavailable"
  | "vault-not-found"
  | "vault-unreachable"
  | "vault-private-address"
  | "timeout"
  | "unexpected-response"
  | "unexpected";

export type TAzureKmsFailureDetail = {
  status?: number;
  // Key Vault's error.code and error.innererror.code, or Entra's OAuth error and AADSTS code.
  code?: string;
  innerCode?: string;
  // x-ms-request-id for Key Vault, trace_id for Entra: what Microsoft and the vault's own logs find the call by.
  requestId?: string;
  correlationId?: string;
  // The provider's own sentence, already cut to one line and scrubbed of the credentials in use.
  upstreamMessage?: string;
  keyVersion?: string;
  keyExpiredAt?: Date;
  retryAfterSeconds?: number;
};

// What went wrong talking to Azure, before it is worded for whoever is asking. Never leaves the client: it is
// turned into a domain error by toAzureKmsDomainError. It never holds the request, which carries the bearer token
// and the client secret.
export class AzureKmsFailure extends Error {
  // Set once the failure has been logged, so one kept for a while by the token cache is logged once.
  logged = false;

  constructor(
    readonly reason: TAzureKmsFailureReason,
    readonly detail: TAzureKmsFailureDetail = {}
  ) {
    super(`Azure Key Vault KMS call failed [reason=${reason}]`);
    this.name = "AzureKmsFailure";
  }
}

export type TAzureKmsErrorContext = {
  operation: "validate" | "wrap" | "unwrap";
  // Validation is asked for by an admin who typed these values, so it names them. Use is any project reader, and
  // can be reached with bytes a caller chose, so it names none of them.
  audience: "admin" | "reader";
  vaultHost: string;
  keyName: string;
  tenantId: string;
  clientId: string;
  kmsId?: string;
  // Set when an update is proven by opening a data key a project already holds.
  openingExistingProjectKey?: boolean;
};

const UPSTREAM_MESSAGE_MAX_LENGTH = 300;
const CONTROL_CHARACTERS = new RE2("[\\x00-\\x1f\\x7f-\\x9f]", "g");
const LINE_BREAK = new RE2("\\r\\n|\\r|\\n");
const AADSTS_CODE = new RE2("AADSTS(\\d+)");

// One line, no control characters, capped, and without the credentials in use even if the provider echoed them.
export const scrubUpstreamText = (text: unknown, secrets: string[]): string | undefined => {
  if (typeof text !== "string") return undefined;
  let line = text.split(LINE_BREAK)[0].replace(CONTROL_CHARACTERS, " ").trim();
  secrets.forEach((secret) => {
    if (secret) line = line.split(secret).join("[REDACTED]");
  });
  if (!line) return undefined;
  return line.length > UPSTREAM_MESSAGE_MAX_LENGTH ? `${line.slice(0, UPSTREAM_MESSAGE_MAX_LENGTH)}...` : line;
};

const stringOf = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

// Codes and request IDs are shown to any project reader and logged as they come, so only what looks like one is
// kept: never a sentence, and never a credential the provider repeated.
const IDENTIFIER = new RE2("^[0-9A-Za-z_.:-]{1,128}$");
const identifierOf = (value: unknown, secrets: string[]): string | undefined => {
  const text = scrubUpstreamText(value, secrets);
  return text && IDENTIFIER.test(text) ? text : undefined;
};

const headerOf = (error: AxiosError, name: string): string | undefined => {
  const headers = error.response?.headers as Record<string, unknown> | undefined;
  return stringOf(headers?.[name]);
};

const retryAfterSecondsOf = (error: AxiosError): number | undefined => {
  const seconds = Number(headerOf(error, "retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
};

const NETWORK_TIMEOUT_CODES = new Set(["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"]);
const DNS_NOT_FOUND_CODES = new Set(["ENOTFOUND"]);
const UNRESOLVED_HOST_MESSAGE = "Could not resolve hostname to any IP address";

const codeOf = (error: unknown): string | undefined =>
  error instanceof Error ? stringOf((error as { code?: unknown }).code) : undefined;

// Entra answers that mean "this credential will keep being refused until someone changes it". Anything else it
// says (temporarily_unavailable, server_error, an error it adds later) counts as Entra being unavailable.
const ENTRA_REFUSALS = new Set([
  "invalid_client",
  "unauthorized_client",
  "invalid_request",
  "invalid_grant",
  "invalid_resource",
  "invalid_scope",
  "access_denied"
]);
const ENTRA_THROTTLING_CODES = new Set(["50196", "90055"]);
const ENTRA_TRANSIENT_CODES = new Set(["90033", "50033", "90024"]);
const ENTRA_REASON_BY_CODE = new Map<string, TAzureKmsFailureReason>([
  ["7000222", "secret-expired"],
  ["7000215", "secret-invalid"],
  ["700016", "app-not-found"],
  ["90002", "tenant-not-found"]
]);

export const toEntraFailure = (error: unknown, secrets: string[]): AzureKmsFailure => {
  if (error instanceof AzureKmsFailure) return error;
  if (!isAxiosError(error)) return new AzureKmsFailure("unexpected");
  if (!error.response) {
    return new AzureKmsFailure(NETWORK_TIMEOUT_CODES.has(error.code ?? "") ? "timeout" : "entra-unreachable");
  }

  const { status } = error.response;
  const body = (error.response.data ?? {}) as Record<string, unknown>;
  const description = stringOf(body.error_description);
  const aadsts = description ? AADSTS_CODE.exec(description)?.[1] : undefined;
  const detail: TAzureKmsFailureDetail = {
    status,
    code: identifierOf(body.error, secrets),
    innerCode: aadsts ? `AADSTS${aadsts}` : undefined,
    requestId: identifierOf(body.trace_id, secrets),
    correlationId: identifierOf(body.correlation_id, secrets),
    upstreamMessage: scrubUpstreamText(description, secrets),
    retryAfterSeconds: retryAfterSecondsOf(error)
  };

  if (status === 429 || (aadsts && ENTRA_THROTTLING_CODES.has(aadsts))) {
    return new AzureKmsFailure("entra-throttled", detail);
  }
  if (status >= 500 || (aadsts && ENTRA_TRANSIENT_CODES.has(aadsts))) {
    return new AzureKmsFailure("entra-unavailable", detail);
  }
  const knownRefusal = aadsts ? ENTRA_REASON_BY_CODE.get(aadsts) : undefined;
  if (knownRefusal) return new AzureKmsFailure(knownRefusal, detail);
  if (detail.code && ENTRA_REFUSALS.has(detail.code)) return new AzureKmsFailure("credential-refused", detail);
  return new AzureKmsFailure("entra-unavailable", detail);
};

// Maps, not object literals: the code comes from Azure's response, and "constructor" must not find a member.
const VAULT_REASON_BY_INNER_CODE = new Map<string, TAzureKmsFailureReason>([
  ["ForbiddenByFirewall", "vault-firewall"],
  ["ForbiddenByConnection", "vault-public-access-disabled"],
  ["ForbiddenByRbac", "vault-permission"],
  ["ForbiddenByPolicy", "vault-permission"],
  ["AccessDenied", "vault-permission"],
  ["KeyDisabled", "key-disabled"],
  ["KeyExpired", "key-expired"],
  ["KeyNotYetValid", "key-not-yet-valid"],
  ["KeyOperationForbidden", "key-operations"]
]);

const vaultReasonOf = (status: number, innerCode: string | undefined): TAzureKmsFailureReason => {
  if (status === 401) return "vault-token-rejected";
  if (status === 403) return (innerCode && VAULT_REASON_BY_INNER_CODE.get(innerCode)) || "vault-forbidden";
  if (status === 404) return "key-not-found";
  if (status === 429) return "vault-throttled";
  if (status >= 500) return "vault-unavailable";
  if (status >= 400) return "vault-bad-request";
  return "unexpected-response";
};

export const toVaultFailure = (error: unknown, secrets: string[], keyVersion?: string): AzureKmsFailure => {
  if (isAxiosError(error)) {
    if (!error.response) {
      if (NETWORK_TIMEOUT_CODES.has(error.code ?? "")) return new AzureKmsFailure("timeout", { keyVersion });
      const dnsNotFound = DNS_NOT_FOUND_CODES.has(error.code ?? "");
      return new AzureKmsFailure(dnsNotFound ? "vault-not-found" : "vault-unreachable", { keyVersion });
    }
    const { status } = error.response;
    const body = (error.response.data ?? {}) as { error?: Record<string, unknown> };
    const vaultError = typeof body === "object" && body.error && typeof body.error === "object" ? body.error : {};
    const innerError = vaultError.innererror as Record<string, unknown> | null | undefined;
    const innerCode = identifierOf(innerError?.code, secrets);
    return new AzureKmsFailure(vaultReasonOf(status, innerCode), {
      status,
      code: identifierOf(vaultError.code, secrets),
      innerCode,
      requestId: identifierOf(headerOf(error, "x-ms-request-id"), secrets),
      upstreamMessage: scrubUpstreamText(vaultError.message, secrets),
      keyVersion
    });
  }
  // The request helper resolves the vault's host before it sends anything, and refuses or fails with these.
  if (error instanceof Error && error.message === PRIVATE_ADDRESS_REFUSED_MESSAGE) {
    return new AzureKmsFailure("vault-private-address", { keyVersion });
  }
  if (
    DNS_NOT_FOUND_CODES.has(codeOf(error) ?? "") ||
    (error instanceof Error && error.message === UNRESOLVED_HOST_MESSAGE)
  ) {
    return new AzureKmsFailure("vault-not-found", { keyVersion });
  }
  if (codeOf(error) === "EAI_AGAIN") return new AzureKmsFailure("vault-unreachable", { keyVersion });
  return new AzureKmsFailure("unexpected", { keyVersion });
};

type TReasonWording = {
  // Azure answered and will keep answering this until someone changes the configuration.
  refused: boolean;
  // For the admin saving the configuration.
  admin: (ctx: TAzureKmsErrorContext, detail: TAzureKmsFailureDetail) => string;
  // For whoever reads or writes a secret: the cause, with no vault, key or app named.
  reader: string;
  // Who can fix it at use time. Defaults to an organization admin.
  fixedBy?: "instance-admin" | "waiting";
};

const ROLE_HINT =
  "Assign it the Key Vault Crypto Service Encryption User role on the key or the vault, or the Wrap Key and Unwrap Key key permissions in the vault's access policy. A new role assignment can take several minutes to apply.";

const keyOf = (ctx: TAzureKmsErrorContext, detail: TAzureKmsFailureDetail) =>
  detail.keyVersion ? `version '${detail.keyVersion}' of key '${ctx.keyName}'` : `key '${ctx.keyName}'`;

// Saving a configuration both wraps and unwraps, so the step comes from the failure: only an unwrap names a version.
const actionOf = (detail: TAzureKmsFailureDetail) => (detail.keyVersion ? "unwrap" : "wrap");

const WORDING: Record<TAzureKmsFailureReason, TReasonWording> = {
  "secret-expired": {
    refused: true,
    admin: (ctx) =>
      `The client secret of Azure app '${ctx.clientId}' has expired. Create a new client secret in Microsoft Entra ID and enter its value.`,
    reader: "the client secret Infisical signs in to Azure with has expired"
  },
  "secret-invalid": {
    refused: true,
    admin: (ctx) =>
      `Microsoft Entra ID rejected the client secret of Azure app '${ctx.clientId}'. Enter the secret's value, not its secret ID.`,
    reader: "Microsoft Entra ID rejected the client secret Infisical signs in to Azure with"
  },
  "app-not-found": {
    refused: true,
    admin: (ctx) =>
      `Azure app '${ctx.clientId}' was not found in tenant '${ctx.tenantId}'. Check the client ID and the tenant ID.`,
    reader: "the Azure app Infisical signs in as was not found"
  },
  "tenant-not-found": {
    refused: true,
    admin: (ctx) => `Microsoft Entra ID tenant '${ctx.tenantId}' was not found. Check the tenant ID.`,
    reader: "the Microsoft Entra ID tenant Infisical signs in to was not found"
  },
  "credential-refused": {
    refused: true,
    admin: (ctx) => `Microsoft Entra ID refused to sign in Azure app '${ctx.clientId}'.`,
    reader: "Microsoft Entra ID refused to sign Infisical in"
  },
  "entra-throttled": {
    refused: false,
    admin: (ctx) =>
      `Microsoft Entra ID is throttling sign-ins for Azure app '${ctx.clientId}'. Wait a minute and try again.`,
    reader: "Microsoft Entra ID is throttling Infisical's sign-ins",
    fixedBy: "waiting"
  },
  "entra-unavailable": {
    refused: false,
    admin: () => "Microsoft Entra ID could not issue an access token. Try again later.",
    reader: "Microsoft Entra ID could not issue an access token",
    fixedBy: "waiting"
  },
  "entra-unreachable": {
    refused: false,
    admin: () => "Infisical could not reach Microsoft Entra ID to sign in. Try again later.",
    reader: "Infisical could not reach Microsoft Entra ID",
    fixedBy: "waiting"
  },
  "vault-token-rejected": {
    refused: true,
    admin: (ctx) =>
      `Azure Key Vault '${ctx.vaultHost}' rejected the access token of Azure app '${ctx.clientId}'. Check that the vault belongs to tenant '${ctx.tenantId}'.`,
    reader: "Azure Key Vault rejected Infisical's access token"
  },
  "vault-firewall": {
    refused: true,
    admin: (ctx) =>
      `The firewall of Azure Key Vault '${ctx.vaultHost}' blocked Infisical. Allow Infisical's IP addresses in the vault's networking settings.`,
    reader: "the vault's firewall blocked Infisical"
  },
  "vault-public-access-disabled": {
    refused: true,
    admin: (ctx) =>
      `Public network access is disabled on Azure Key Vault '${ctx.vaultHost}'. Infisical Cloud reaches a vault only through its public endpoint. A self-hosted instance can use the vault's private endpoint when EXTERNAL_KMS_ALLOW_INTERNAL_IP is true.`,
    reader: "public network access is disabled on the vault"
  },
  "vault-permission": {
    refused: true,
    admin: (ctx, detail) =>
      `Azure app '${ctx.clientId}' is not allowed to ${actionOf(detail)} with ${keyOf(ctx, detail)} in Azure Key Vault '${ctx.vaultHost}'. ${ROLE_HINT}`,
    reader: "the Azure app Infisical signs in as is not allowed to use the key"
  },
  "vault-forbidden": {
    refused: true,
    admin: (ctx, detail) =>
      `Azure Key Vault '${ctx.vaultHost}' refused to ${actionOf(detail)} with ${keyOf(ctx, detail)}. Check that the key version is enabled and not expired, that the key allows the wrapKey and unwrapKey operations, that the vault's firewall allows Infisical, and that Azure app '${ctx.clientId}' holds the Key Vault Crypto Service Encryption User role.`,
    reader: "Azure Key Vault refused the request"
  },
  "key-not-found": {
    refused: true,
    admin: (ctx, detail) =>
      `Azure Key Vault '${ctx.vaultHost}' has no ${keyOf(ctx, detail)}. Check the key name, and that the key was not deleted.`,
    reader: "the key, or the version of it that wrapped this project's key, was not found in the vault"
  },
  "key-type": {
    refused: true,
    admin: (ctx) =>
      `Key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' is not an RSA key. Use an RSA or RSA-HSM key of 2048 bits or more.`,
    reader: "the key is not an RSA key"
  },
  "key-managed": {
    refused: true,
    admin: (ctx) =>
      `Key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' belongs to a certificate, which replaces it on renewal. Create a key for Infisical instead.`,
    reader: "the key belongs to a certificate"
  },
  "key-disabled": {
    refused: true,
    admin: (ctx, detail) =>
      detail.keyVersion
        ? `Version '${detail.keyVersion}' of key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' is disabled. Enable that version.`
        : `The current version of key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' is disabled. Enable it, or create a new version.`,
    reader: "the key version is disabled"
  },
  "key-operations": {
    refused: true,
    admin: (ctx) =>
      `Key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.`,
    reader: "the key does not permit the wrapKey and unwrapKey operations"
  },
  "key-expired": {
    refused: true,
    admin: (ctx, detail) =>
      `The current version of key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' expired${detail.keyExpiredAt ? ` on ${detail.keyExpiredAt.toISOString().slice(0, 10)}` : ""}, and Azure Key Vault does not wrap with an expired version. Create a new version of the key (rotate it), then try again.`,
    reader: "the current version of the key has expired"
  },
  "key-not-yet-valid": {
    refused: true,
    admin: (ctx) =>
      `The current version of key '${ctx.keyName}' in Azure Key Vault '${ctx.vaultHost}' is not active yet, and Azure Key Vault does not wrap with a version before its activation date. Set the activation date to now or earlier, or create a new version.`,
    reader: "the current version of the key is not active yet"
  },
  "vault-bad-request": {
    refused: true,
    admin: (ctx, detail) =>
      detail.keyVersion
        ? `Azure Key Vault '${ctx.vaultHost}' could not unwrap with ${keyOf(ctx, detail)}: that version did not wrap this data, so the vault may hold a different key under this name.`
        : `Azure Key Vault '${ctx.vaultHost}' rejected the request to wrap with ${keyOf(ctx, detail)}.`,
    reader: "Azure Key Vault rejected the request"
  },
  "vault-throttled": {
    refused: false,
    admin: (ctx) => `Azure Key Vault '${ctx.vaultHost}' is throttling requests. Try again shortly.`,
    reader: "Azure Key Vault is throttling requests to the vault",
    fixedBy: "waiting"
  },
  "vault-unavailable": {
    refused: false,
    admin: (ctx) => `Azure Key Vault '${ctx.vaultHost}' is unavailable. Try again later.`,
    reader: "Azure Key Vault is unavailable",
    fixedBy: "waiting"
  },
  "vault-not-found": {
    refused: true,
    admin: (ctx) => `Azure Key Vault '${ctx.vaultHost}' was not found. Check the vault name.`,
    reader: "the vault's address could not be found"
  },
  "vault-unreachable": {
    refused: false,
    admin: (ctx) => `Infisical could not reach Azure Key Vault '${ctx.vaultHost}'. Try again later.`,
    reader: "Infisical could not reach the vault",
    fixedBy: "waiting"
  },
  "vault-private-address": {
    refused: true,
    admin: (ctx) =>
      `Azure Key Vault '${ctx.vaultHost}' resolves to a private address. Infisical Cloud can't reach a vault through a private endpoint. On a self-hosted instance, set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true.`,
    reader: "the vault resolves to a private address, which this Infisical instance does not connect to",
    fixedBy: "instance-admin"
  },
  timeout: {
    refused: false,
    admin: (ctx) => `Azure did not answer in time for key '${ctx.keyName}' in vault '${ctx.vaultHost}'. Try again.`,
    reader: "Azure did not answer in time",
    fixedBy: "waiting"
  },
  "unexpected-response": {
    refused: false,
    admin: (ctx) => `Azure Key Vault '${ctx.vaultHost}' returned a response Infisical did not expect.`,
    reader: "Azure Key Vault returned a response Infisical did not expect",
    fixedBy: "waiting"
  },
  unexpected: {
    refused: false,
    admin: (ctx) => `Infisical could not use Azure Key Vault '${ctx.vaultHost}'.`,
    reader: "the request to Azure failed",
    fixedBy: "waiting"
  }
};

const adminMessage = (failure: AzureKmsFailure, ctx: TAzureKmsErrorContext): string => {
  const parts = [WORDING[failure.reason].admin(ctx, failure.detail)];
  // Only when it was the unwrap that failed: a refused sign-in has nothing to do with which vault holds the key.
  if (ctx.openingExistingProjectKey && failure.detail.keyVersion) {
    parts.push(
      "Infisical checked this by opening the key of a project that already uses this KMS, which this configuration must be able to do. If the vault changed, restore the original key into it from a backup."
    );
  }
  if (failure.detail.upstreamMessage) parts.push(`Azure said: "${failure.detail.upstreamMessage}"`);
  return parts.join(" ");
};

const readerMessage = (failure: AzureKmsFailure, ctx: TAzureKmsErrorContext): string => {
  const wording = WORDING[failure.reason];
  const kms = ctx.kmsId ? `the external KMS with ID '${ctx.kmsId}'` : "this project's external KMS";
  let fix = `An organization admin must check ${kms} under Organization Settings > Encryption.`;
  if (wording.fixedBy === "instance-admin") {
    fix =
      "An instance administrator must set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true to use a vault's private endpoint.";
  } else if (wording.fixedBy === "waiting") {
    fix = `Try again shortly. If it continues, an organization admin should check ${kms} under Organization Settings > Encryption.`;
  }

  const { detail } = failure;
  const facts = [
    detail.code ? `Azure error ${[detail.code, detail.innerCode].filter(Boolean).join(" / ")}` : undefined,
    detail.keyVersion ? `key version ${detail.keyVersion}` : undefined,
    detail.requestId ? `request ID ${detail.requestId}` : undefined
  ].filter(Boolean);
  const action = ctx.operation === "wrap" ? "wrap" : "unwrap";
  return `Azure Key Vault could not ${action} this project's encryption key: ${wording.reader}. ${fix}${
    facts.length ? ` (${facts.join(", ")})` : ""
  }`;
};

// The log keeps what the user is not shown. Never the caught error: it carries the token and the client secret.
const scrubbedCause = (failure: AzureKmsFailure, ctx: TAzureKmsErrorContext) =>
  new Error(
    [
      `Azure Key Vault KMS ${ctx.operation} failed`,
      `[reason=${failure.reason}]`,
      failure.detail.status ? `[status=${failure.detail.status}]` : "",
      failure.detail.code ? `[code=${failure.detail.code}]` : "",
      failure.detail.innerCode ? `[innerCode=${failure.detail.innerCode}]` : "",
      failure.detail.requestId ? `[requestId=${failure.detail.requestId}]` : ""
    ]
      .filter(Boolean)
      .join(" ")
  );

// A provider that answered and refused is the caller's to fix when the caller is configuring it (400) and a state
// that blocks a valid request when the caller is only using it (409, named ExternalKmsRefused). One that did not
// answer is an ExternalSystemError (500), or a DependencyTimeoutError (504) when it ran out of time. At use time a
// vault whose address no longer resolves counts as not answering: it resolved when the configuration was saved.
export const toAzureKmsDomainError = (failure: AzureKmsFailure, ctx: TAzureKmsErrorContext): DomainError => {
  const cause = scrubbedCause(failure, ctx);
  if (failure.reason === "timeout") {
    const message = ctx.audience === "admin" ? adminMessage(failure, ctx) : readerMessage(failure, ctx);
    return new DependencyTimeoutError({ message, cause });
  }
  if (ctx.audience === "admin") {
    const message = adminMessage(failure, ctx);
    return WORDING[failure.reason].refused
      ? new RuleViolationError({ message, cause })
      : new ExternalSystemError({ message, cause });
  }
  const message = readerMessage(failure, ctx);
  const refused = WORDING[failure.reason].refused && failure.reason !== "vault-not-found";
  return refused
    ? new StateConflictError({ message, cause, name: EXTERNAL_KMS_REFUSED_ERROR_NAME })
    : new ExternalSystemError({ message, cause });
};

// How long the token cache answers with a sign-in failure instead of asking Entra again: a refused credential stays
// refused until someone saves another one, and a throttled tenant is not helped by one more request per secret read.
const REFUSED_CREDENTIAL_HOLD_MS = 30_000;
const THROTTLED_DEFAULT_HOLD_MS = 15_000;
const THROTTLED_MAX_HOLD_MS = 60_000;
const HELD_SIGN_IN_REFUSALS = new Set<TAzureKmsFailureReason>([
  "secret-expired",
  "secret-invalid",
  "app-not-found",
  "tenant-not-found",
  "credential-refused"
]);

// Entra said this credential is no good. A token it issued earlier is not kept in use past that.
export const isRefusedSignIn = (error: unknown): boolean =>
  error instanceof AzureKmsFailure && HELD_SIGN_IN_REFUSALS.has(error.reason);

export const signInFailureHoldMs = (error: unknown): number => {
  if (!(error instanceof AzureKmsFailure)) return 0;
  if (HELD_SIGN_IN_REFUSALS.has(error.reason)) return REFUSED_CREDENTIAL_HOLD_MS;
  if (error.reason === "entra-throttled") {
    const retryAfterMs = (error.detail.retryAfterSeconds ?? 0) * 1000;
    return retryAfterMs > 0 ? Math.min(retryAfterMs, THROTTLED_MAX_HOLD_MS) : THROTTLED_DEFAULT_HOLD_MS;
  }
  return 0;
};
