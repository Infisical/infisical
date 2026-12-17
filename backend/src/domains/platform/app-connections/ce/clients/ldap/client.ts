import { isIP } from "node:net";

import ldap from "@infisical/ldapjs";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { withCache } from "@app/lib/cache/with-cache";
import { getConfig } from "@app/lib/config/env";
import {
  buildDomainBaseDN,
  buildSidEqualityFilter,
  escapeLdapFilterValue,
  getLdapAttribute,
  getLdapAttributeBuffer,
  getLdapAttributeBuffers,
  netbiosFromDomainFqdn,
  searchLdap,
  TLdapSearchOptions
} from "@app/lib/ldap/ldap-search-fns";
import { logger } from "@app/lib/logger";
import { DistinguishedNameRegex, UserPrincipalNameRegex } from "@app/lib/regex";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { blockLocalAndPrivateIpAddresses, buildSsrfSafeUrl } from "@app/lib/validator";
import { sidBufferToString } from "@app/lib/windows-sid/windows-sid-fns";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { LdapConnectionMethod, LdapProvider } from "../../models/providers/ldap/ldap-connection-enums";
import { TLdapConnectionConfig } from "../../models/providers/ldap/ldap-connection-types";
import {
  DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT,
  DIRECTORY_MACHINE_LIST_MAX_LIMIT
} from "../../models/providers/ldap/ldap-directory-limits";
import { resolveRequestGatewayId } from "../shared-gateway/gateway-request";
import {
  isLdapReferral,
  isLdapReferralError,
  LdapReferralError,
  LdapTargetConfigurationError,
  mapDirectorySearchError
} from "./errors";

const LDAP_TIMEOUT = 15_000;

/**
 * Extracts the domain from the DC components of a Distinguished Name.
 * e.g. "dc=us,dc=test,dc=com" → "us.test.com"
 */
export const extractDomainFromDN = (dn: string): string | null => {
  if (!dn) return null;

  const dcComponents = dn
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.toLowerCase().startsWith("dc="))
    .map((part) => part.substring(3).toLowerCase());

  return dcComponents.length > 0 ? dcComponents.join(".") : null;
};

export type TDirectoryMachine = {
  hostname: string;
};

type TDirectoryComputer = {
  dnsHostName: string | null;
  isDisabled: boolean | null;
  samAccountName: string;
};

type TDirectoryGroup = {
  sid: string;
  name: string;
};

const LDAP_SEARCH_TIME_LIMIT_SECONDS = 15;
const DIRECTORY_GROUP_LIST_LIMIT = 50;
const USER_ACCOUNT_CONTROL_ACCOUNT_DISABLED = 0x2;
const SECURITY_GROUP_FILTER = "(objectCategory=group)(groupType:1.2.840.113556.1.4.803:=2147483648)";

type TBindIdentity = {
  domainFqdn: string;
  accountName: string | null;
};

export const parseLdapBindIdentity = (dn: string): TBindIdentity => {
  const trimmed = dn.trim();

  if (UserPrincipalNameRegex.test(trimmed)) {
    const separator = trimmed.lastIndexOf("@");
    return {
      domainFqdn: trimmed.slice(separator + 1).toLowerCase(),
      accountName: trimmed.slice(0, separator)
    };
  }

  const domainFqdn = extractDomainFromDN(trimmed);
  if (!domainFqdn) {
    throw new LdapTargetConfigurationError({
      message:
        "Unable to determine the domain from the LDAP connection's DN. Use a distinguished name containing DC components, or a user principal name like user@domain.com"
    });
  }

  return { domainFqdn, accountName: null };
};

type TLdapHostLogin = {
  username: string;
  isGuessed: boolean;
};

export const assertLdapProviderIsSupported = (
  provider: string | undefined,
  connectionName: string,
  requirement = "Certificate syncs read machine and account attributes that only Active Directory provides, so they require an Active Directory connection."
) => {
  if (provider !== undefined && provider !== LdapProvider.ActiveDirectory) {
    throw new RuleViolationError({
      message: `The LDAP connection '${connectionName}' uses the '${provider}' provider. ${requirement}`
    });
  }
};

export const readAccountDisabledFlag = (userAccountControl: string) => {
  const flags = Number(userAccountControl);
  if (!userAccountControl.trim() || !Number.isSafeInteger(flags)) return null;
  // eslint-disable-next-line no-bitwise
  return (flags & USER_ACCOUNT_CONTROL_ACCOUNT_DISABLED) !== 0;
};

export const ldapConnectionOption = () => {
  return {
    name: "LDAP" as const,
    app: AppConnectionProvider.LDAP as const,
    methods: Object.values(LdapConnectionMethod) as [LdapConnectionMethod.SimpleBind]
  };
};

/** Builds an LDAP connection config from a connection read for another product (a PKI sync's destination). */
export const toLdapConnectionConfig = (connection: {
  method?: string;
  credentials: Record<string, unknown>;
  gatewayId?: string;
  gatewayPoolId?: string | null;
  orgId: string;
}) =>
  ({
    app: AppConnectionProvider.LDAP,
    method: connection.method,
    credentials: connection.credentials,
    gatewayId: connection.gatewayId,
    gatewayPoolId: connection.gatewayPoolId,
    orgId: connection.orgId
  }) as unknown as TLdapConnectionConfig;

const MAX_REFERRAL_HOPS = 10;

const encodeActiveDirectoryPassword = (password: string) => Buffer.from(`"${password}"`, "utf16le");

/** An Active Directory password change: delete the current `unicodePwd` value and add the new one. */
export const activeDirectoryPasswordChange = (currentPassword: string, newPassword: string): ldap.Change[] => [
  new ldap.Change({
    operation: "delete",
    modification: {
      type: "unicodePwd",
      values: [encodeActiveDirectoryPassword(currentPassword)]
    }
  }),
  new ldap.Change({
    operation: "add",
    modification: {
      type: "unicodePwd",
      values: [encodeActiveDirectoryPassword(newPassword)]
    }
  })
];

/** An Active Directory password reset: replace `unicodePwd` without the current value, which needs reset rights. */
export const activeDirectoryPasswordReset = (newPassword: string): ldap.Change =>
  new ldap.Change({
    operation: "replace",
    modification: {
      type: "unicodePwd",
      values: [encodeActiveDirectoryPassword(newPassword)]
    }
  });

type TReferralTarget = { target: string; source: string };

/**
 * Callbacks `modifyPassword` calls as it works, so each rotation logs its own lines. A referral passed to them has
 * `referralSource` set to where it came from.
 */
export type TLdapPasswordModifyTrace = {
  onSearchReferral?: (referral: LdapReferralError, details: { searchBase: string; upn: string }) => void;
  onResolveDnError?: (error: Error) => void;
  onModifyAttempt?: (details: { url: string; bindDn: string }) => void;
  onSearchReferralCaptured?: (referral: LdapReferralError, details: { url: string }) => void;
  onDnResolved?: (details: { resolvedDn: string; url: string }) => void;
  onModifyReferralCaptured?: (referral: LdapReferralError, details: { userDn: string; url: string }) => void;
  onModifyError?: (error: Error, details: { userDn: string; url: string }) => void;
  onModifySucceeded?: (details: { url: string }) => void;
  onSucceededAfterReferrals?: (details: { totalHops: number; finalUrl: string | undefined }) => void;
  onModifyFailed?: (error: Error, details: { hop: number; lastUrl: string; referredUrl: string | undefined }) => void;
  onMaxReferralHops?: (referral: LdapReferralError, details: { maxHops: number; lastUrl: string }) => void;
  onReferral?: (
    referral: LdapReferralError,
    details: { hop: number; resolved: TReferralTarget | null; currentUrl: string }
  ) => void;
  onReferralLoop?: (
    referral: LdapReferralError,
    details: { referredUrl: string; visitedUrls: string[]; resolved: TReferralTarget }
  ) => void;
  onFollowReferral?: (
    referral: LdapReferralError,
    details: { hop: number; resolved: TReferralTarget; referredUrl: string }
  ) => void;
};

export type TLdapClientDeps = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export class LdapClient {
  constructor(
    private readonly connection: TLdapConnectionConfig,
    private readonly deps: TLdapClientDeps
  ) {}

  /**
   * Extracts the hostname from an LDAP referral URL.
   * e.g. "ldap://dc2.americas.test.com:389/CN=user,DC=americas,DC=test,DC=com" → "dc2.americas.test.com"
   */
  private static extractHostFromReferralUrl(referralUrl: string): string | null {
    try {
      const url = new URL(referralUrl);
      return url.hostname || null;
    } catch {
      return null;
    }
  }

  private static parseLdapUrl(url: string): { protocol: string; host: string; port: number } {
    const urlObj = new URL(url);
    const isSSL = urlObj.protocol === "ldaps:";
    const defaultPort = isSSL ? 636 : 389;

    return {
      protocol: urlObj.protocol.replace(":", ""),
      host: urlObj.hostname,
      port: urlObj.port ? parseInt(urlObj.port, 10) : defaultPort
    };
  }

  private static constructLdapUrl(protocol: string, host: string, port: number): string {
    return `${protocol}://${host}:${port}`;
  }

  /**
   * Normalizes an LDAP URL to always include an explicit port.
   * e.g. "ldaps://dc1.test.com" → "ldaps://dc1.test.com:636"
   */
  private static normalizeLdapUrl(url: string): string {
    const { protocol, host, port } = LdapClient.parseLdapUrl(url);
    return LdapClient.constructLdapUrl(protocol, host, port);
  }

  /**
   * Extracts the root domain (last two labels) from a hostname.
   * e.g. "dc1.test.com" → "test.com", "americas.infisical.local" → "infisical.local"
   * Returns null for IPs or single-label hostnames where a suffix check isn't meaningful.
   */
  private static getRootDomain(hostname: string): string | null {
    const parts = hostname.split(".");
    if (parts.length < 2) return null;
    if (isIP(hostname) !== 0) return null;
    return parts.slice(-2).join(".").toLowerCase();
  }

  /**
   * Constructs a new LDAP URL targeting a different domain/host,
   * preserving the protocol and port from the original URL.
   *
   * Validates that the target domain shares the same root domain as the original
   * host to prevent credential forwarding to attacker-controlled servers via
   * a crafted referral response.
   */
  private static buildReferralUrl(originalUrl: string, targetDomain: string): string {
    const { protocol, host, port } = LdapClient.parseLdapUrl(originalUrl);

    if (isIP(targetDomain) !== 0) {
      throw new Error(
        `Referral target '${targetDomain}' is an IP address — legitimate AD referrals use FQDNs. Refusing to forward credentials`
      );
    }

    const originalRoot = LdapClient.getRootDomain(host);
    const targetRoot = LdapClient.getRootDomain(targetDomain);

    if (!originalRoot) {
      throw new Error(
        `Cannot validate referral domain boundary — original LDAP URL '${host}' is not a FQDN. Refusing to forward credentials to '${targetDomain}'`
      );
    } else if (!targetRoot || originalRoot !== targetRoot) {
      throw new Error(
        `Referral domain '${targetDomain}' is outside the trust boundary of '${host}' — refusing to forward credentials`
      );
    }

    return LdapClient.constructLdapUrl(protocol, targetDomain, port);
  }

  private static setupLdapClientHandlers<T>(
    client: ldap.Client,
    dn: string,
    password: string,
    onSuccess: (client: ldap.Client) => T | Promise<T>
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const handleError = (errorType: string, err: Error) => {
        logger.error(err, errorType);
        client.destroy();
        reject(new Error(`${errorType.replace("LDAP ", "")} - ${err.message}`));
      };

      client.on("error", (err: Error) => handleError("LDAP Error", err));
      client.on("connectError", (err: Error) => handleError("LDAP Connection Error", err));
      client.on("connectRefused", (err: Error) => handleError("LDAP Connection Refused", err));
      client.on("connectTimeout", (err: Error) => handleError("LDAP Connection Timeout", err));

      client.on("connect", () => {
        client.bind(dn, password, (err) => {
          if (err) {
            logger.error(err, "LDAP Bind Error");
            client.destroy();
            reject(new Error(`Bind Error: ${err.message}`));
            return;
          }

          try {
            const result = onSuccess(client);
            if (result instanceof Promise) {
              result.then((value) => resolve(value)).catch(reject);
            } else {
              resolve(result);
            }
          } catch (error) {
            reject(error);
          }
        });
      });
    });
  }

  private static searchDirectory(
    client: ldap.Client,
    baseDN: string,
    options: Pick<TLdapSearchOptions, "filter" | "attributes" | "scope" | "sizeLimit">
  ) {
    return searchLdap(client, {
      ...options,
      baseDN,
      timeLimitSeconds: LDAP_SEARCH_TIME_LIMIT_SECONDS,
      acceptSizeLimitExceeded: true,
      mapError: mapDirectorySearchError(LDAP_SEARCH_TIME_LIMIT_SECONDS)
    });
  }

  private static async readNetbiosDomainName(client: ldap.Client, baseDN: string): Promise<string | null> {
    const entries = await LdapClient.searchDirectory(client, `CN=Partitions,CN=Configuration,${baseDN}`, {
      filter: `(&(objectClass=crossRef)(nETBIOSName=*)(nCName=${escapeLdapFilterValue(baseDN)}))`,
      attributes: ["nETBIOSName"],
      sizeLimit: 1
    });

    return entries.length ? getLdapAttribute(entries[0], "nETBIOSName") || null : null;
  }

  private static async readDefaultNamingContext(client: ldap.Client): Promise<string | null> {
    const entries = await LdapClient.searchDirectory(client, "", {
      filter: "(objectClass=*)",
      attributes: ["defaultNamingContext"],
      scope: "base",
      sizeLimit: 1
    });

    return entries.length ? getLdapAttribute(entries[0], "defaultNamingContext") || null : null;
  }

  private static netbiosFromBaseDN(baseDN: string): string {
    return baseDN.split(",")[0]?.split("=")[1]?.toUpperCase() || "";
  }

  private static async readAccountName(client: ldap.Client, dn: string): Promise<string | null> {
    const entries = await LdapClient.searchDirectory(client, dn, {
      filter: "(objectClass=*)",
      attributes: ["sAMAccountName"],
      scope: "base",
      sizeLimit: 1
    });

    return entries.length ? getLdapAttribute(entries[0], "sAMAccountName") || null : null;
  }

  private static async readAccountNameByUpn(client: ldap.Client, baseDN: string, upn: string): Promise<string | null> {
    const entries = await LdapClient.searchDirectory(client, baseDN, {
      filter: `(&(objectCategory=person)(userPrincipalName=${escapeLdapFilterValue(upn)}))`,
      attributes: ["sAMAccountName"],
      sizeLimit: 1
    });

    return entries.length ? getLdapAttribute(entries[0], "sAMAccountName") || null : null;
  }

  private static buildHostLoginFingerprint(config: TLdapConnectionConfig) {
    return [
      config.orgId,
      config.credentials.dn.trim().toLowerCase(),
      config.credentials.url.trim().toLowerCase(),
      config.gatewayId ?? "",
      config.gatewayPoolId ?? ""
    ].join("|");
  }

  private static toDirectoryGroup(entry: ldap.SearchEntry): TDirectoryGroup[] {
    const sid = getLdapAttributeBuffer(entry, "objectSid");
    return sid ? [{ sid: sidBufferToString(sid), name: getLdapAttribute(entry, "cn") }] : [];
  }

  private static resolveReferralTarget(referralErr: LdapReferralError): TReferralTarget | null {
    if (referralErr.referrals.length > 0) {
      const target = LdapClient.extractHostFromReferralUrl(referralErr.referrals[0]);
      if (target) return { target, source: "referral URL" };
    }

    const domainFromDn = extractDomainFromDN(referralErr.dn);
    if (domainFromDn) return { target: domainFromDn, source: "matched DN" };

    return null;
  }

  private static async resolveUserDn(
    client: ldap.Client,
    dn: string,
    trace: TLdapPasswordModifyTrace
  ): Promise<string> {
    if (DistinguishedNameRegex.test(dn)) return dn;

    const opts: ldap.SearchOptions = {
      filter: `(userPrincipalName=${dn})`,
      scope: "sub",
      attributes: ["dn"]
    };

    const searchBase = dn
      .split("@")[1]
      .split(".")
      .map((dc) => `dc=${dc}`)
      .join(",");

    return new Promise((resolve, reject) => {
      const handleSearchError = (error: Error) => {
        if (isLdapReferral(error)) {
          const ldapErr = error as Partial<LdapReferralError> & Error;
          // Search referrals from AD often have an empty matchedDN.
          // Set dn to the search base so extractDomainFromDN has a fallback.
          if (!ldapErr.dn) {
            (ldapErr as { dn: string }).dn = searchBase;
          }
          if (!Array.isArray((ldapErr as { referrals?: unknown }).referrals)) {
            (ldapErr as { referrals: string[] }).referrals = [];
          }
          (ldapErr as { referralSource: string }).referralSource = "search";
          trace.onSearchReferral?.(ldapErr as LdapReferralError, { searchBase, upn: dn });
          reject(error);
          return;
        }

        trace.onResolveDnError?.(error);
        reject(new Error(`Provider Resolve DN Error: ${error.message}`));
      };

      client.search(searchBase, opts, (err, res) => {
        if (err) {
          handleSearchError(err);
          return;
        }

        let userDn: string | null = null;

        res.on("searchEntry", (entry) => {
          userDn = entry.objectName;
        });

        res.on("error", (error) => {
          handleSearchError(error);
        });

        res.on("end", () => {
          if (userDn) {
            resolve(userDn);
          } else {
            reject(new Error(`Unable to resolve DN for ${dn}.`));
          }
        });
      });
    });
  }

  /** Binds directly to the directory, without a gateway. The caller destroys the client. */
  async connect() {
    const { url, dn, password, sslCertificate, sslRejectUnauthorized = true } = this.connection.credentials;

    // ldapjs resolves the host itself when it connects, so connect to the validated IP or a DNS answer that
    // changes after validation could send the connection to an internal address
    const { url: pinnedUrl, checkServerIdentity } = await buildSsrfSafeUrl(url);

    const isSSL = url.startsWith("ldaps");

    const client = ldap.createClient({
      url: pinnedUrl,
      timeout: LDAP_TIMEOUT,
      connectTimeout: LDAP_TIMEOUT,
      tlsOptions: isSSL
        ? {
            rejectUnauthorized: sslRejectUnauthorized,
            ca: sslCertificate ? [sslCertificate] : undefined,
            ...(checkServerIdentity ? { checkServerIdentity } : {})
          }
        : undefined
    });

    return LdapClient.setupLdapClientHandlers<ldap.Client>(client, dn, password, (ldapClient) => ldapClient);
  }

  async execute<T>(operation: (client: ldap.Client) => Promise<T>): Promise<T> {
    const { gatewayConnectionService } = this.deps;
    const { credentials } = this.connection;
    const { protocol, host, port } = LdapClient.parseLdapUrl(credentials.url);
    const appCfg = getConfig();
    const gatewayId = await resolveRequestGatewayId("LDAP", this.connection, this.deps);

    if (gatewayId) {
      await blockLocalAndPrivateIpAddresses(credentials.url, true);
      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost: host,
        targetPort: port
      });

      if (!platformConnectionDetails) {
        throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
      }

      return gatewayConnectionService.withProxy(
        async (proxyPort) => {
          const proxyUrl = LdapClient.constructLdapUrl(protocol, "localhost", proxyPort);
          const isSSL = protocol === "ldaps";

          const client = ldap.createClient({
            url: proxyUrl,
            timeout: LDAP_TIMEOUT,
            connectTimeout: LDAP_TIMEOUT,
            tlsOptions: isSSL
              ? {
                  rejectUnauthorized: credentials.sslRejectUnauthorized,
                  ca: credentials.sslCertificate ? [credentials.sslCertificate] : undefined,
                  ...getTlsServerNameOptions(host),
                  // bypass hostname verification for development
                  ...(appCfg.isDevelopmentMode ? { checkServerIdentity: () => undefined } : {})
                }
              : undefined
          });

          return LdapClient.setupLdapClientHandlers<T>(
            client,
            credentials.dn,
            credentials.password,
            async (ldapClient) => {
              try {
                return await operation(ldapClient);
              } finally {
                ldapClient.destroy();
              }
            }
          );
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );
    }

    // Non-gateway path: connect() validates the address
    const client = await this.connect();
    try {
      return await operation(client);
    } finally {
      client.destroy();
    }
  }

  async validateCredentials() {
    try {
      await this.execute(async (client) => {
        // this shouldn't occur as handle connection error events in client but here as fallback
        if (!client.connected) {
          throw new RuleViolationError({ message: "Unable to connect to LDAP server" });
        }
      });

      return this.connection.credentials;
    } catch (error) {
      throw new RuleViolationError({
        message: `Unable to validate connection: ${
          (error as Error)?.message?.replaceAll(this.connection.credentials.password, "********************") ??
          "verify credentials"
        }`
      });
    }
  }

  /**
   * Applies `changes` to the entry `dn` names (a DN, or a UPN resolved to one), binding with this connection's
   * credentials and following Active Directory referrals to the domain controller that holds the entry. Returns the
   * URL of that domain controller when a referral was followed. `errorSeparator` goes between the parts of the
   * errors it throws, which differ between the two rotations that call it.
   */
  async modifyPassword({
    dn,
    changes,
    errorSeparator,
    trace = {}
  }: {
    dn: string;
    changes: ldap.Change[] | ldap.Change;
    errorSeparator: string;
    trace?: TLdapPasswordModifyTrace;
  }): Promise<string | undefined> {
    const { credentials } = this.connection;

    let referredUrl: string | undefined;
    let currentConfig = this.connection;
    const visitedUrls = new Set<string>();

    for (let hop = 0; hop <= MAX_REFERRAL_HOPS; hop += 1) {
      const currentUrl = currentConfig.credentials.url;
      visitedUrls.add(LdapClient.normalizeLdapUrl(currentUrl));
      try {
        // eslint-disable-next-line no-await-in-loop
        await new LdapClient(currentConfig, this.deps).modifyEntry(dn, changes, trace);
        if (hop > 0) trace.onSucceededAfterReferrals?.({ totalHops: hop, finalUrl: referredUrl });
        return referredUrl;
      } catch (caughtErr) {
        if (!isLdapReferralError(caughtErr)) {
          const errObj = caughtErr instanceof Error ? caughtErr : new Error(String(caughtErr));
          const prefix = referredUrl
            ? `Provider Modify Error: Referral chase to ${referredUrl} failed`
            : "Provider Modify Error";
          trace.onModifyFailed?.(errObj, { hop, lastUrl: currentUrl, referredUrl });
          throw new Error(`${prefix} ${errorSeparator} ${errObj.message}`);
        }

        if (hop === MAX_REFERRAL_HOPS) {
          trace.onMaxReferralHops?.(caughtErr, { maxHops: MAX_REFERRAL_HOPS, lastUrl: currentUrl });
          throw new Error(
            `Provider Modify Error: Maximum referral hops (${MAX_REFERRAL_HOPS}) exceeded ${errorSeparator} last referral DN: ${caughtErr.dn}`
          );
        }

        const resolved = LdapClient.resolveReferralTarget(caughtErr);
        trace.onReferral?.(caughtErr, { hop: hop + 1, resolved, currentUrl });

        if (!resolved) {
          throw new Error(
            `Provider Modify Error: Referral received but could not determine target ${errorSeparator} referralUrls: [${caughtErr.referrals.join(", ")}], matchedDN: ${caughtErr.dn}`
          );
        }

        referredUrl = LdapClient.buildReferralUrl(credentials.url, resolved.target);

        if (visitedUrls.has(referredUrl)) {
          trace.onReferralLoop?.(caughtErr, { referredUrl, visitedUrls: [...visitedUrls], resolved });
          throw new Error(
            `Provider Modify Error: Referral chase loop detected ${errorSeparator} referred URL ${referredUrl} was already visited`
          );
        }

        trace.onFollowReferral?.(caughtErr, { hop: hop + 1, resolved, referredUrl });

        currentConfig = { ...this.connection, credentials: { ...credentials, url: referredUrl } };
      }
    }

    return referredUrl;
  }

  /** Looks up the login a PKI sync uses on `host` with this connection's password, from the directory. */
  async resolveHostCredentials(
    { host, connectionName }: { host: string | undefined; connectionName: string },
    keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">
  ): Promise<{ host: string; username: string; password: string }> {
    if (!host) {
      throw new LdapTargetConfigurationError({
        message: `This sync uses the LDAP connection "${connectionName}", so it needs a target host. Set the target host on the sync to the machine it should deliver to.`
      });
    }

    assertLdapProviderIsSupported((this.connection.credentials as { provider?: string }).provider, connectionName);

    const username = await this.resolveHostLogin(keyStore);

    return { host, username, password: this.connection.credentials.password };
  }

  async listMachines({
    search,
    limit = DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT
  }: {
    search?: string;
    limit?: number;
  }): Promise<TDirectoryMachine[]> {
    const escapedSearch = search ? escapeLdapFilterValue(search) : undefined;
    const entries = await this.searchDomain({
      filter: escapedSearch
        ? `(&(objectCategory=computer)(|(cn=${escapedSearch}*)(dNSHostName=${escapedSearch}*)))`
        : "(objectCategory=computer)",
      attributes: ["cn", "dNSHostName"],
      sizeLimit: Math.min(limit, DIRECTORY_MACHINE_LIST_MAX_LIMIT)
    });

    return entries
      .map((entry) => ({ hostname: getLdapAttribute(entry, "dNSHostName") || getLdapAttribute(entry, "cn") }))
      .filter(({ hostname }) => hostname);
  }

  async findComputerBySid(sid: string): Promise<TDirectoryComputer | null> {
    const [entry] = await this.searchDomain({
      filter: new ldap.AndFilter({
        filters: [
          new ldap.EqualityFilter({ attribute: "objectCategory", value: "computer" }),
          buildSidEqualityFilter(sid)
        ]
      }),
      attributes: ["dNSHostName", "userAccountControl", "sAMAccountName"],
      sizeLimit: 1
    });
    if (!entry) return null;

    return {
      dnsHostName: getLdapAttribute(entry, "dNSHostName") || null,
      isDisabled: readAccountDisabledFlag(getLdapAttribute(entry, "userAccountControl")),
      samAccountName: getLdapAttribute(entry, "sAMAccountName")
    };
  }

  async searchGroups(search?: string): Promise<{ groups: TDirectoryGroup[]; isTruncated: boolean }> {
    const escapedSearch = search ? escapeLdapFilterValue(search) : undefined;
    const entries = await this.searchDomain({
      filter: escapedSearch
        ? `(&${SECURITY_GROUP_FILTER}(|(cn=*${escapedSearch}*)(sAMAccountName=*${escapedSearch}*)))`
        : `(&${SECURITY_GROUP_FILTER})`,
      attributes: ["cn", "objectSid"],
      sizeLimit: DIRECTORY_GROUP_LIST_LIMIT + 1
    });

    return {
      groups: entries.slice(0, DIRECTORY_GROUP_LIST_LIMIT).flatMap((entry) => LdapClient.toDirectoryGroup(entry)),
      isTruncated: entries.length > DIRECTORY_GROUP_LIST_LIMIT
    };
  }

  async resolveSecurityGroupNames(sids: string[]): Promise<Record<string, string | null>> {
    const entries = await this.searchDomain({
      filter: new ldap.AndFilter({
        filters: [
          ldap.parseFilter(`(&${SECURITY_GROUP_FILTER})`),
          new ldap.OrFilter({ filters: sids.map(buildSidEqualityFilter) })
        ]
      }),
      attributes: ["cn", "objectSid"],
      sizeLimit: sids.length
    });
    const namesBySid = new Map(
      entries.flatMap((entry) => LdapClient.toDirectoryGroup(entry)).map((group) => [group.sid, group.name])
    );

    return Object.fromEntries(sids.map((sid) => [sid, namesBySid.get(sid) ?? null]));
  }

  async readComputerGroupSids(sid: string): Promise<string[] | null> {
    const { domainFqdn } = parseLdapBindIdentity(this.connection.credentials.dn);

    return this.execute(async (client) => {
      const baseDN =
        (await LdapClient.readDefaultNamingContext(client).catch((err: unknown) => {
          logger.warn({ err }, `Unable to read the directory's naming context [domain=${domainFqdn}]`);
          return null;
        })) ?? buildDomainBaseDN(domainFqdn);

      const [computer] = await LdapClient.searchDirectory(client, baseDN, {
        filter: new ldap.AndFilter({
          filters: [
            new ldap.EqualityFilter({ attribute: "objectCategory", value: "computer" }),
            buildSidEqualityFilter(sid)
          ]
        }),
        attributes: ["distinguishedName"],
        sizeLimit: 1
      });
      const distinguishedName = computer ? getLdapAttribute(computer, "distinguishedName") : "";
      if (!distinguishedName) return null;

      const [groups] = await LdapClient.searchDirectory(client, distinguishedName, {
        filter: "(objectClass=*)",
        attributes: ["tokenGroups"],
        scope: "base",
        sizeLimit: 1
      });
      return groups ? getLdapAttributeBuffers(groups, "tokenGroups").map(sidBufferToString) : [];
    });
  }

  private async modifyEntry(dn: string, changes: ldap.Change[] | ldap.Change, trace: TLdapPasswordModifyTrace) {
    const { url, dn: bindDn } = this.connection.credentials;
    trace.onModifyAttempt?.({ url, bindDn });

    // The gateway proxy (gatewayConnectionService.withProxy) wraps all errors into a generic
    // BadRequestError, destroying the ldapjs error metadata (name, code, dn,
    // referrals) that the referral chase loop needs. We capture the raw
    // referral error here so we can re-throw it after the proxy's catch block.
    let capturedReferralError: LdapReferralError | undefined;

    try {
      await this.execute(async (client) => {
        let userDn: string;
        try {
          userDn = await LdapClient.resolveUserDn(client, dn, trace);
        } catch (getDnErr) {
          if (isLdapReferralError(getDnErr)) {
            trace.onSearchReferralCaptured?.(getDnErr, { url });
            capturedReferralError = getDnErr;
          }
          throw getDnErr;
        }

        trace.onDnResolved?.({ resolvedDn: userDn, url });

        await new Promise<void>((resolve, reject) => {
          client.modify(userDn, changes, (err) => {
            if (err) {
              if (isLdapReferral(err)) {
                const ldapErr = err as Partial<LdapReferralError> & Error;
                if (!Array.isArray((ldapErr as { referrals?: unknown }).referrals)) {
                  (ldapErr as { referrals: string[] }).referrals = [];
                }
                if (typeof ldapErr.dn !== "string") {
                  (ldapErr as { dn: string }).dn = "";
                }
                (ldapErr as { referralSource: string }).referralSource = "modify";
                trace.onModifyReferralCaptured?.(ldapErr as LdapReferralError, { userDn, url });
                capturedReferralError = ldapErr as LdapReferralError;
              } else {
                trace.onModifyError?.(err, { userDn, url });
              }
              reject(err);
            } else {
              resolve();
            }
          });
        });
      });
    } catch (proxyErr) {
      if (capturedReferralError) {
        throw capturedReferralError;
      }
      throw proxyErr;
    }

    trace.onModifySucceeded?.({ url });
  }

  private async resolveHostLogin(keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">): Promise<string> {
    const { username } = await withCache<TLdapHostLogin>({
      keyStore,
      key: KeyStorePrefixes.LdapHostLogin(LdapClient.buildHostLoginFingerprint(this.connection)),
      ttlSeconds: (result) =>
        result.isGuessed ? KeyStoreTtls.LdapGuessedHostLoginInSeconds : KeyStoreTtls.LdapHostLoginInSeconds,
      fetcher: () => this.resolveHostLoginFromDirectory()
    });

    return username;
  }

  private async resolveHostLoginFromDirectory(): Promise<TLdapHostLogin> {
    const { credentials } = this.connection;
    const { domainFqdn, accountName } = parseLdapBindIdentity(credentials.dn);
    const fallbackBaseDN = buildDomainBaseDN(domainFqdn);

    const resolved = await this.execute(async (client) => {
      const baseDN =
        (await LdapClient.readDefaultNamingContext(client).catch((err: unknown) => {
          logger.warn({ err }, `Unable to read the directory's naming context [domain=${domainFqdn}]`);
          return null;
        })) ?? fallbackBaseDN;

      const [resolvedAccountName, netbiosDomainName] = await Promise.all([
        accountName
          ? LdapClient.readAccountNameByUpn(client, baseDN, credentials.dn).catch((err: unknown) => {
              logger.warn(
                { err },
                `Unable to read the account name for the bind UPN, using its local part [domain=${domainFqdn}]`
              );
              return null;
            })
          : LdapClient.readAccountName(client, credentials.dn).catch((err: unknown) => {
              logger.warn({ err }, `Unable to read the account name from the directory [domain=${domainFqdn}]`);
              return null;
            }),
        LdapClient.readNetbiosDomainName(client, baseDN).catch((err: unknown) => {
          logger.warn({ err }, `Unable to read the NetBIOS domain name from the directory [domain=${domainFqdn}]`);
          return null;
        })
      ]);
      return { netbiosDomainName, resolvedAccountName, baseDN };
    });

    const loginAccountName = resolved.resolvedAccountName ?? accountName;

    if (!loginAccountName) {
      throw new LdapTargetConfigurationError({
        message: `Unable to read the account name of "${credentials.dn}" from the directory. Set the LDAP connection's DN to a user principal name like user@${domainFqdn} instead`
      });
    }

    return {
      username: `${resolved.netbiosDomainName ?? LdapClient.netbiosFromBaseDN(resolved.baseDN) ?? netbiosFromDomainFqdn(domainFqdn)}\\${loginAccountName}`,
      isGuessed: !resolved.netbiosDomainName || !resolved.resolvedAccountName
    };
  }

  private async searchDomain(options: Pick<TLdapSearchOptions, "filter" | "attributes" | "sizeLimit">) {
    const { domainFqdn } = parseLdapBindIdentity(this.connection.credentials.dn);
    const fallbackBaseDN = buildDomainBaseDN(domainFqdn);

    return this.execute(async (client) => {
      const baseDN =
        (await LdapClient.readDefaultNamingContext(client).catch((err: unknown) => {
          logger.warn({ err }, `Unable to read the directory's naming context [domain=${domainFqdn}]`);
          return null;
        })) ?? fallbackBaseDN;

      return LdapClient.searchDirectory(client, baseDN, options);
    });
  }
}
