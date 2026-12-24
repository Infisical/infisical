import net from "node:net";

import dns from "node:dns/promises";
import { z } from "zod";

import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { getIpRange, isPrivateIp } from "@app/lib/ip/ipRange";
import { getDbConnectionHost } from "@app/lib/knex";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";
import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";

const getReservedIps = async () => {
  const appCfg = getConfig();
  const reservedHosts = [appCfg.DB_HOST || getDbConnectionHost(appCfg.DB_CONNECTION_URI)].concat(
    (appCfg.DB_READ_REPLICAS || []).map((el) => getDbConnectionHost(el.DB_CONNECTION_URI)),
    getDbConnectionHost(appCfg.REDIS_URL),
    getDbConnectionHost(appCfg.CLICKHOUSE_URL),
    getDbConnectionHost(appCfg.AUDIT_LOGS_DB_CONNECTION_URI)
  );

  const exclusiveIps: string[] = [];
  for await (const el of reservedHosts) {
    if (el) {
      if (net.isIP(el)) {
        exclusiveIps.push(el);
      } else {
        const resolvedIps = (await dns.lookup(el, { all: true })).map(({ address }) => address);
        exclusiveIps.push(...resolvedIps);
      }
    }
  }
  return exclusiveIps;
};

let cachedReservedIps: { ips: string[]; expiresAt: number } | null = null;

// Infisical's own hosts are configuration, not request state, so a caller on a hot path may reuse a recent lookup
// rather than resolve every one on the thread pool again.
const getReservedIpsCached = async (maxAgeMs: number) => {
  if (cachedReservedIps && cachedReservedIps.expiresAt > Date.now()) return cachedReservedIps.ips;
  const ips = await getReservedIps();
  cachedReservedIps = { ips, expiresAt: Date.now() + maxAgeMs };
  return ips;
};

// Unlike verifyHostInputValidity, allows private hosts: a gateway's listen address is private by design.
// A direct gateway lives on a private network, so private and unique-local space stays allowed.
// Everything else here would point the platform at itself or at its own link-local neighbours,
// including the cloud metadata endpoint on 169.254.0.0/16.
const UNDIALABLE_IP_RANGES = new Set([
  "unspecified",
  "broadcast",
  "multicast",
  "linkLocal",
  "loopback",
  "reserved",
  "ipv4Mapped"
]);

export const assertHostNotInfisicalInfrastructure = async ({ host }: { host: string }) => {
  const appCfg = getConfig();
  if (appCfg.isDevelopmentMode || appCfg.isTestMode) return;

  let hostIps: string[];
  if (net.isIP(host)) {
    hostIps = [host];
  } else {
    try {
      hostIps = (await dns.lookup(host, { all: true })).map(({ address }) => address);
    } catch {
      // A gateway is often registered before its DNS record exists.
      return;
    }
  }

  const undialable = hostIps.find((el) => UNDIALABLE_IP_RANGES.has(getIpRange(el)));
  if (undialable) {
    throw new BadRequestError({
      message: `The address ${undialable} cannot be dialed by Infisical. Use an address the Infisical instance can reach over your network.`
    });
  }

  const exclusiveIps = await getReservedIps();
  if (hostIps.some((el) => exclusiveIps.includes(el))) {
    throw new BadRequestError({
      message:
        "The host belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical."
    });
  }
};

export const verifyHostInputValidity = async ({
  host,
  isDynamicSecret,
  isGateway,
  preResolvedIps,
  reservedIpsMaxAgeMs
}: {
  host: string;
  isDynamicSecret: boolean;
  isGateway?: boolean;
  preResolvedIps?: string[];
  // Opt-in reuse of a recent lookup of Infisical's own hosts.
  reservedIpsMaxAgeMs?: number;
}) => {
  const appCfg = getConfig();

  if (appCfg.isDevelopmentMode || appCfg.isTestMode) return [host];

  if (isGateway) return [host];

  const exclusiveIps = reservedIpsMaxAgeMs ? await getReservedIpsCached(reservedIpsMaxAgeMs) : await getReservedIps();

  const normalizedHost = host.split(":")[0].toLowerCase();
  let inputHostIps: string[];
  if (preResolvedIps) {
    inputHostIps = preResolvedIps;
  } else {
    inputHostIps = [];
    if (net.isIP(host)) {
      inputHostIps.push(host);
    } else {
      if (!appCfg.DYNAMIC_SECRET_ALLOW_INTERNAL_IP && !appCfg.ALLOW_INTERNAL_IP_CONNECTIONS) {
        if (normalizedHost === "localhost" || normalizedHost === "host.docker.internal") {
          throw new BadRequestError({
            message: `Local host IP addresses (${normalizedHost}) are not allowed.${!appCfg.isCloud ? ` If you are self-hosting, you can allow local host IP addresses by setting the '${isDynamicSecret ? "'DYNAMIC_SECRET_ALLOW_INTERNAL_IP'" : "'ALLOW_INTERNAL_IP_CONNECTIONS'"}' environment variable to 'true' on your instance.` : ""}`
          });
        }
      }
      const resolvedIps = (await dns.lookup(host, { all: true })).map(({ address }) => address);
      inputHostIps.push(...resolvedIps);
    }

    if (!(appCfg.DYNAMIC_SECRET_ALLOW_INTERNAL_IP || appCfg.ALLOW_INTERNAL_IP_CONNECTIONS)) {
      const isInternalIp = inputHostIps.some((el) => isPrivateIp(el));
      if (isInternalIp)
        throw new BadRequestError({
          message: `Private IP addresses (${normalizedHost}) are not allowed.${!appCfg.isCloud ? ` If you are self-hosting, you can allow private IP addresses by setting the '${isDynamicSecret ? "'DYNAMIC_SECRET_ALLOW_INTERNAL_IP'" : "'ALLOW_INTERNAL_IP_CONNECTIONS'"}' environment variable to 'true' on your instance.` : ""}`
        });
    }
  }

  const isAppUsedIps = inputHostIps.some((el) => exclusiveIps.includes(el));
  if (isAppUsedIps)
    throw new BadRequestError({
      message: `The host ${host} belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.`
    });
  return inputHostIps;
};

const validateUsernameTemplateCharacters = characterValidator([
  CharacterType.AlphaNumeric,
  CharacterType.Underscore,
  CharacterType.Hyphen,
  CharacterType.OpenBrace,
  CharacterType.CloseBrace,
  CharacterType.CloseBracket,
  CharacterType.OpenBracket,
  CharacterType.Fullstop,
  CharacterType.SingleQuote,
  CharacterType.Spaces,
  CharacterType.Pipe,
  CharacterType.OpenParen,
  CharacterType.CloseParen,
  CharacterType.DoubleQuote
]);

export const DynamicSecretUsernameTemplateSchema = z
  .string()
  .trim()
  .max(255)
  .refine((el) => validateUsernameTemplateCharacters(el))
  .refine((el) =>
    isValidHandleBarTemplate(el, {
      allowedExpressions: (val) =>
        ["randomUsername", "unixTimestamp", "identity.name", "dynamicSecret.name", "dynamicSecret.type"].includes(val)
    })
  );
