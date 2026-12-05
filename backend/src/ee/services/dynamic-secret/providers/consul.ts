import { isAxiosError } from "axios";
import { z } from "zod";

import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { sanitizeString } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { verifyHostInputValidity } from "../dynamic-secret-fns";
import { DynamicSecretConsulSchema, TDynamicProviderFns, TDynamicProviderValidateMetadata } from "./models";
import { generateUsername } from "./templateUtils";

const CONSUL_DESCRIPTION_MAX_LENGTH = 256;
const REQUEST_TIMEOUT_MS = 30_000;
// Consul ACL responses are a few KB. A cap keeps a hostile endpoint from making the backend buffer a huge body.
const CONSUL_MAX_RESPONSE_BYTES = 1024 * 1024;
// Consul error bodies are short. Cap what an upstream response can put into an error message.
const UPSTREAM_MESSAGE_MAX_LENGTH = 500;

type TConsulInputs = z.infer<typeof DynamicSecretConsulSchema>;

type TConsulToken = {
  AccessorID?: string;
  SecretID?: string;
};

// Consul rejects an ExpirationTTL below acl.token_min_expiration_ttl, which defaults to 1m.
const CONSUL_MIN_EXPIRATION_TTL_SECONDS = 60;
// The lease's expireAt is set before create() runs, so a 1m lease reaches Consul a little short of 60s.
const LEASE_START_GRACE_SECONDS = 10;

const expirationTtl = (expireAt: number) => {
  const remainingMs = expireAt - Date.now();
  const seconds = Number.isFinite(remainingMs) ? Math.ceil(remainingMs / 1000) : 0;
  if (seconds < CONSUL_MIN_EXPIRATION_TTL_SECONDS - LEASE_START_GRACE_SECONDS) {
    throw new BadRequestError({
      message: "Consul ACL tokens need a lease TTL of at least 1 minute (1m). Choose a longer TTL."
    });
  }
  // Consul parses ExpirationTTL with time.ParseDuration, which has no day unit.
  return `${Math.max(CONSUL_MIN_EXPIRATION_TTL_SECONDS, seconds)}s`;
};

const baseUrl = (url: string) => {
  let value = url;
  while (value.endsWith("/")) value = value.slice(0, -1);
  return value;
};

// new URL() keeps the brackets around an IPv6 literal. The host check needs the bare address.
const hostFromUrl = (url: string) => {
  const { hostname } = new URL(url);
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
};

// Two spellings of the same cluster (case, default port, trailing slash) compare equal.
const clusterOrigin = (url: unknown) => {
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim();
  }
};

const scopeValue = (value: unknown) => (typeof value === "string" ? value.trim() : "");

// Revocation deletes each lease's token from the cluster and scope these fields name.
const LEASE_TARGET_FIELDS = [
  { field: "url", label: "Consul URL", normalize: clusterOrigin },
  { field: "namespace", label: "namespace", normalize: scopeValue },
  { field: "partition", label: "admin partition", normalize: scopeValue }
] as const;

// sanitizeString only redacts whole words, so a UUID token split on hyphens would survive it.
const redactMessage = (message: string, tokens: Array<string | undefined>) => {
  const uniqueTokens = [...new Set(tokens.filter((token): token is string => Boolean(token)))].sort(
    (left, right) => right.length - left.length
  );
  const replaced = uniqueTokens.reduce(
    (text, token) => text.split(token).join("[REDACTED]").split(encodeURIComponent(token)).join("[REDACTED]"),
    message
  );
  const sanitized = sanitizeString({ unsanitizedString: replaced, tokens: uniqueTokens });
  // Truncate after redaction so a cut never leaves part of a token behind.
  return sanitized.length > UPSTREAM_MESSAGE_MAX_LENGTH
    ? `${sanitized.slice(0, UPSTREAM_MESSAGE_MAX_LENGTH)}...`
    : sanitized;
};

const textMessage = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);

const messageFromBody = (data: unknown): string | undefined => {
  const direct = textMessage(data);
  if (direct) return direct;
  if (!data || typeof data !== "object") return undefined;

  const record = data as { Message?: unknown; message?: unknown; error?: unknown; Errors?: unknown };
  const named = textMessage(record.Message) ?? textMessage(record.message) ?? textMessage(record.error);
  if (named) return named;

  if (Array.isArray(record.Errors)) {
    const parts = record.Errors.flatMap((item) => {
      const itemText = textMessage(item);
      if (itemText) return [itemText];
      if (!item || typeof item !== "object") return [];
      const error = item as { Message?: unknown; message?: unknown };
      const message = textMessage(error.Message) ?? textMessage(error.message);
      return message ? [message] : [];
    });
    if (parts.length) return parts.join(" ");
  }

  return JSON.stringify(data);
};

const upstreamMessage = (err: unknown) => {
  if (!isAxiosError(err)) return (err as Error)?.message || "Unknown error";
  return messageFromBody(err.response?.data) || err.message || "Unknown error";
};

const secretFromError = (err: unknown) => {
  if (!isAxiosError(err) || !err.response?.data || typeof err.response.data !== "object") return undefined;
  const secretId = (err.response.data as TConsulToken).SecretID;
  return typeof secretId === "string" ? secretId : undefined;
};

const isAlreadyRevoked = (err: unknown) => {
  if (!isAxiosError(err)) return false;
  const status = err.response?.status;
  if (status === 404) return true;
  // Older Consul releases answer 403, not 404, when the accessor is already gone.
  return status === 403 && upstreamMessage(err).toLowerCase().includes("acl not found");
};

export const ConsulProvider = (): TDynamicProviderFns => {
  // Checks the host on every use. This applies DYNAMIC_SECRET_ALLOW_INTERNAL_IP and refuses Infisical's own
  // database and Redis hosts. safeRequest then validates the host again and connects only to the addresses it approved.
  const $validateInputs = async (inputs: unknown) => {
    const providerInputs = await DynamicSecretConsulSchema.parseAsync(inputs);
    await verifyHostInputValidity({
      host: hostFromUrl(providerInputs.url),
      isDynamicSecret: true
    });
    return providerInputs;
  };

  const validateProviderInputs = async (
    inputs: object,
    { previousInputs, hasActiveLeases }: TDynamicProviderValidateMetadata
  ) => {
    const providerInputs = await $validateInputs(inputs);
    if (!hasActiveLeases || !previousInputs) return providerInputs;

    // A lease is revoked against the current target. Moving it would delete from the wrong cluster or scope,
    // where Consul answers 404 and the lease is dropped while its token keeps working until it expires.
    const previous = previousInputs as Record<string, unknown>;
    const current = providerInputs as Record<string, unknown>;
    const changed = LEASE_TARGET_FIELDS.find(
      ({ field, normalize }) => normalize(previous[field]) !== normalize(current[field])
    );
    if (changed) {
      throw new BadRequestError({
        message: `The ${changed.label} can't be changed while this dynamic secret has active leases, because revoking them needs the current value. Revoke the active leases first, then make the change.`
      });
    }
    return providerInputs;
  };

  const $url = (providerInputs: TConsulInputs, path: string) => `${baseUrl(providerInputs.url)}${path}`;

  const $requestConfig = (providerInputs: TConsulInputs) => {
    const headers: Record<string, string> = {
      "X-Consul-Token": providerInputs.token,
      "Content-Type": "application/json"
    };
    if (providerInputs.namespace) headers["X-Consul-Namespace"] = providerInputs.namespace;
    if (providerInputs.partition) headers["X-Consul-Partition"] = providerInputs.partition;

    // Enterprise scope is also sent as query params. Older agents read `ns` and `partition`
    // and ignore the partition header.
    const params: Record<string, string> = {};
    if (providerInputs.namespace) params.ns = providerInputs.namespace;
    if (providerInputs.partition) params.partition = providerInputs.partition;

    return {
      headers,
      ...(Object.keys(params).length ? { params } : {}),
      timeout: REQUEST_TIMEOUT_MS,
      maxContentLength: CONSUL_MAX_RESPONSE_BYTES,
      maxBodyLength: CONSUL_MAX_RESPONSE_BYTES,
      ca: providerInputs.ca,
      rejectUnauthorized: providerInputs.sslRejectUnauthorized,
      // Self-hosted instances reach internal clusters through DYNAMIC_SECRET_ALLOW_INTERNAL_IP, which safeRequest
      // does not read. The host check above already applied it; otherwise safeRequest allows public addresses
      // only (or internal ones under ALLOW_INTERNAL_IP_CONNECTIONS) and pins the connection to them.
      allowPrivateIps: getConfig().DYNAMIC_SECRET_ALLOW_INTERNAL_IP
    };
  };

  const $deleteToken = (providerInputs: TConsulInputs, accessorId: string) =>
    safeRequest.delete(
      $url(providerInputs, `/v1/acl/token/${encodeURIComponent(accessorId)}`),
      $requestConfig(providerInputs)
    );

  const $tokens = (providerInputs: TConsulInputs, ...extra: Array<string | undefined>) => [
    providerInputs.token,
    providerInputs.url,
    baseUrl(providerInputs.url),
    ...extra
  ];

  const $toBadRequest = (err: unknown, prefix: string, providerInputs: TConsulInputs, extraTokens: string[] = []) => {
    const message = redactMessage(upstreamMessage(err), $tokens(providerInputs, secretFromError(err), ...extraTokens));
    return new BadRequestError({ message: `${prefix}: ${message}` });
  };

  const validateConnection = async (inputs: unknown) => {
    const providerInputs = await $validateInputs(inputs);
    try {
      await safeRequest.get($url(providerInputs, "/v1/acl/token/self"), $requestConfig(providerInputs));
      return true;
    } catch (err) {
      const error = $toBadRequest(err, "Failed to connect with provider", providerInputs);
      logger.error(error.message);
      throw error;
    }
  };

  const create = async ({
    inputs,
    expireAt,
    usernameTemplate,
    identity,
    dynamicSecret
  }: Parameters<TDynamicProviderFns["create"]>[0]) => {
    const providerInputs = await $validateInputs(inputs);
    const ttl = expirationTtl(expireAt);
    const description = (
      await generateUsername(usernameTemplate, {
        decryptedDynamicSecretInputs: inputs,
        dynamicSecret,
        identity
      })
    ).slice(0, CONSUL_DESCRIPTION_MAX_LENGTH);

    const body: Record<string, unknown> = {
      Description: description,
      Local: providerInputs.local,
      // Consul deletes the token at this TTL even when lease revocation never runs.
      ExpirationTTL: ttl
    };
    if (providerInputs.policies.length) body.Policies = providerInputs.policies.map((name) => ({ Name: name }));
    if (providerInputs.roles.length) body.Roles = providerInputs.roles.map((name) => ({ Name: name }));
    if (providerInputs.serviceIdentities.length) {
      body.ServiceIdentities = providerInputs.serviceIdentities.map((serviceIdentity) => ({
        ServiceName: serviceIdentity.serviceName,
        ...(serviceIdentity.datacenters?.length ? { Datacenters: serviceIdentity.datacenters } : {})
      }));
    }
    if (providerInputs.nodeIdentities.length) {
      body.NodeIdentities = providerInputs.nodeIdentities.map((nodeIdentity) => ({
        NodeName: nodeIdentity.nodeName,
        Datacenter: nodeIdentity.datacenter
      }));
    }
    if (providerInputs.namespace) body.Namespace = providerInputs.namespace;
    if (providerInputs.partition) body.Partition = providerInputs.partition;

    let token: TConsulToken;
    try {
      ({ data: token } = await safeRequest.put<TConsulToken>($url(providerInputs, "/v1/acl/token"), body, {
        ...$requestConfig(providerInputs),
        // A retried create can mint a token whose response never arrives, which nothing would revoke.
        "axios-retry": { retries: 0 }
      }));
    } catch (err) {
      const error = $toBadRequest(err, "Failed to create lease from provider", providerInputs, [description]);
      logger.error(error.message);
      throw error;
    }

    if (!token?.AccessorID || !token.SecretID) {
      if (token?.AccessorID) {
        const accessorId = token.AccessorID;
        await $deleteToken(providerInputs, accessorId).catch((err: unknown) => {
          logger.error(
            $toBadRequest(
              err,
              `Failed to delete incomplete Consul token with accessor ID ${accessorId}`,
              providerInputs
            ).message
          );
        });
      }
      throw new BadRequestError({
        message: redactMessage(
          "Failed to create lease from provider: Consul didn't return an accessor ID and a token.",
          $tokens(providerInputs, token?.SecretID, token?.AccessorID, description)
        )
      });
    }

    return {
      entityId: token.AccessorID,
      data: { CONSUL_ACCESSOR_ID: token.AccessorID, CONSUL_TOKEN: token.SecretID }
    };
  };

  const revoke = async (inputs: unknown, entityId: string) => {
    const providerInputs = await $validateInputs(inputs);
    try {
      await $deleteToken(providerInputs, entityId);
      return { entityId };
    } catch (err) {
      if (isAlreadyRevoked(err)) return { entityId };
      // The accessor ID is not a credential. Keep it in the message so operators can find the token.
      const error = $toBadRequest(
        err,
        `Failed to revoke lease from provider (Consul accessor ID ${entityId})`,
        providerInputs
      );
      logger.error(error.message);
      throw error;
    }
  };

  const renew = async (_inputs: unknown, entityId: string) => {
    // Consul cannot change ExpirationTTL after a token is created. The token still expires at the
    // TTL from create, and Infisical deletes it when the lease ends, same as a provider with no renew API.
    return { entityId };
  };

  return {
    validateProviderInputs,
    validateConnection,
    create,
    revoke,
    renew
  };
};
