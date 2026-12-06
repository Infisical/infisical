import { createPrivateKey, X509Certificate } from "node:crypto";
import { isIP } from "node:net";

import ldapjs from "@infisical/ldapjs";

import { RuleViolationError } from "@app/domains/lib/errors";
import type { TEnvConfig } from "@app/lib/config/env";
import { logger } from "@app/lib/logger";
import { stripIpv6Brackets } from "@app/lib/tls";
import { buildSsrfSafeUrl, PRIVATE_ADDRESS_REFUSED_MESSAGE } from "@app/lib/validator";

import { TLdapClient, TLdapGroup, TLdapServer, TLdapTlsOptions } from "../../services/dependencies";
import { assertUrlAllowed, isRefusedRequest } from "./errors";
import { extractCnFromDn, isValidLdapFilter } from "./helpers";

export type TLdapClientEnv = Pick<TEnvConfig, "isCloud">;

export class LdapClient implements TLdapClient {
  constructor(private readonly envConfig: TLdapClientEnv) {}

  // eslint-disable-next-line class-methods-use-this
  assertUrlAllowed(url: string): Promise<void> {
    return assertUrlAllowed(url);
  }

  // eslint-disable-next-line class-methods-use-this
  isValidFilter(filter: string): boolean {
    return isValidLdapFilter(filter);
  }

  // eslint-disable-next-line class-methods-use-this
  buildTlsOptions(
    server: Pick<TLdapServer, "url" | "caCert" | "clientCertificate" | "clientKeyCertificate">
  ): TLdapTlsOptions | undefined {
    const tlsOptions: { ca?: string[]; cert?: string; key?: string; servername?: string } = {};

    if (server.caCert) {
      try {
        // eslint-disable-next-line no-new
        new X509Certificate(server.caCert);
      } catch {
        throw new RuleViolationError({
          message: "Invalid CA Certificate. Expected a PEM-encoded X.509 certificate."
        });
      }
      tlsOptions.ca = [server.caCert];
    }
    if (server.clientCertificate) {
      try {
        // eslint-disable-next-line no-new
        new X509Certificate(server.clientCertificate);
      } catch {
        throw new RuleViolationError({
          message: "Invalid Client Certificate. Expected a PEM-encoded X.509 certificate."
        });
      }
      tlsOptions.cert = server.clientCertificate;
    }
    if (server.clientKeyCertificate) {
      try {
        createPrivateKey(server.clientKeyCertificate);
      } catch {
        throw new RuleViolationError({
          message: "Invalid Client Private Key. Expected a PEM-encoded private key."
        });
      }
      tlsOptions.key = server.clientKeyCertificate;
    }

    if (Object.keys(tlsOptions).length === 0) return undefined;

    // SNI is required for mTLS against multi-tenant directories (e.g. Google Workspace Secure LDAP)
    // because @infisical/ldapjs does not propagate it from the URL. Scoped to mTLS only to avoid
    // changing TLS handshake behavior for existing non-mTLS configs.
    if (server.clientCertificate || server.clientKeyCertificate) {
      try {
        const { hostname } = new URL(server.url);
        if (!isIP(stripIpv6Brackets(hostname))) tlsOptions.servername = hostname;
      } catch {
        // Malformed URL: the connection itself will surface the error.
      }
    }

    return tlsOptions;
  }

  // ldapjs resolves the URL's host itself when it connects, so validating the URL beforehand does not stop a
  // DNS answer that changes in between from sending the connection to an internal address. Connect to the
  // validated IP instead.
  async pinTarget(url: string, tlsOptions: TLdapTlsOptions | undefined) {
    let pinned: Awaited<ReturnType<typeof buildSsrfSafeUrl>>;
    try {
      pinned = await buildSsrfSafeUrl(url);
    } catch (error) {
      // Logins check the address too now, not only config saves, so a self-hosted LDAP server on a private IP
      // that was saved before the save check existed starts failing here; say how to allow it
      if (isRefusedRequest(error) && error.message === PRIVATE_ADDRESS_REFUSED_MESSAGE) {
        throw new RuleViolationError({
          message: `The LDAP server URL resolves to a private or local IP address, which is not allowed.${
            this.envConfig.isCloud
              ? ""
              : " If you are self-hosting and the LDAP server is on your internal network, set the ALLOW_INTERNAL_IP_CONNECTIONS environment variable to true."
          }`,
          cause: error
        });
      }
      throw error;
    }
    const { url: pinnedUrl, checkServerIdentity } = pinned;
    return {
      url: pinnedUrl,
      tlsOptions: checkServerIdentity ? { ...tlsOptions, checkServerIdentity } : tlsOptions
    };
  }

  async testConnection(server: TLdapServer): Promise<boolean> {
    let target: Awaited<ReturnType<LdapClient["pinTarget"]>>;
    try {
      target = await this.pinTarget(server.url, this.buildTlsOptions(server));
    } catch (error) {
      if (isRefusedRequest(error)) throw error;
      // an unresolvable host fails the same way the connection itself would
      return false;
    }
    const { url, tlsOptions } = target;
    return new Promise((resolve) => {
      const ldapClient = ldapjs.createClient({
        url,
        bindDN: server.bindDN,
        bindCredentials: server.bindPass,
        ...(tlsOptions ? { tlsOptions } : {})
      });

      ldapClient.on("error", (err) => {
        logger.error(err, "LDAP client error");
        resolve(false);
      });

      ldapClient.bind(server.bindDN, server.bindPass, (err) => {
        if (err) {
          logger.error("Error binding to LDAP");
          logger.error(err);
          ldapClient.unbind();
          resolve(false);
        } else {
          logger.info("Successfully connected and bound to LDAP.");
          ldapClient.unbind();
          resolve(true);
        }
      });
    });
  }

  async searchGroups(server: TLdapServer, { filter, base }: { filter: string; base: string }): Promise<TLdapGroup[]> {
    const { url, tlsOptions } = await this.pinTarget(server.url, this.buildTlsOptions(server));
    return new Promise((resolve, reject) => {
      const ldapClient = ldapjs.createClient({
        url,
        bindDN: server.bindDN,
        bindCredentials: server.bindPass,
        ...(tlsOptions ? { tlsOptions } : {})
      });

      ldapClient.search(
        base,
        {
          filter,
          scope: "sub"
        },
        (err, res) => {
          if (err) {
            ldapClient.unbind();
            return reject(err);
          }

          const groups: TLdapGroup[] = [];

          res.on("searchEntry", (entry) => {
            const dn = entry.dn.toString();
            const cn = extractCnFromDn(dn);

            if (cn !== undefined) {
              groups.push({ dn, cn });
            }
          });
          res.on("error", (error) => {
            ldapClient.unbind();
            reject(error);
          });
          res.on("end", () => {
            ldapClient.unbind();
            resolve(groups);
          });
        }
      );
    });
  }
}
