/* eslint-disable max-classes-per-file */
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

import { ClientMetadata, custom, Issuer } from "openid-client";

import { DomainError, RuleViolationError } from "@app/domains/lib/errors";
import type { TEnvConfig } from "@app/lib/config/env";
import { isPrivateIp } from "@app/lib/ip/ipRange";
import { logger } from "@app/lib/logger";
import { buildOidcDiscoveryDocumentUrl } from "@app/lib/oauth";
import { stripIpv6Brackets } from "@app/lib/tls";
import { PRIVATE_ADDRESS_REFUSED_MESSAGE, ssrfSafeLookup, validateAndPinUrl } from "@app/lib/validator";

import { TOidcClient } from "../../services/dependencies";
import { assertUrlAllowed, isRefusedRequest } from "../ldap/errors";

export type TOidcClientEnv = Pick<TEnvConfig, "isDevelopmentMode" | "ALLOW_INTERNAL_IP_CONNECTIONS">;

export class OidcClient implements TOidcClient {
  // Dedicated agents without keep-alive. A pooled socket is reused without a lookup, and the shared global agent
  // pools by host and port, so it could hand openid-client a socket that other code opened to the same host
  // after DNS had moved to an internal address.
  private readonly httpAgent = new http.Agent({ keepAlive: false });

  private readonly httpsAgent = new https.Agent({ keepAlive: false });

  // Issuer.discover runs its request with the options hook of the class it is called on; a subclass keeps the
  // hook off the Issuer class every other caller shares.
  private readonly issuerClass: Pick<typeof Issuer, "discover">;

  constructor(private readonly envConfig: TOidcClientEnv) {
    const httpOptions = (url: URL) => this.httpOptions(url);
    this.issuerClass = class SsrfSafeIssuer extends Issuer {
      static [custom.http_options] = httpOptions;
    };
  }

  // openid-client makes its own HTTP requests and resolves each host again when it connects, so a check made
  // before the request cannot stop a DNS answer that changes in between. The lookup it is given checks the
  // addresses the socket actually connects to. Node skips the lookup for an IP literal host, so an internal one
  // is refused here, on the URL actually requested, whatever produced it.
  private httpOptions(url: URL) {
    const host = stripIpv6Brackets(url.hostname);
    if (
      !this.envConfig.isDevelopmentMode &&
      !this.envConfig.ALLOW_INTERNAL_IP_CONNECTIONS &&
      isIP(host) &&
      isPrivateIp(host)
    ) {
      throw new RuleViolationError({ message: PRIVATE_ADDRESS_REFUSED_MESSAGE });
    }
    return {
      agent: url.protocol === "https:" ? this.httpsAgent : this.httpAgent,
      lookup: ssrfSafeLookup
    };
  }

  // eslint-disable-next-line class-methods-use-this
  assertUrlAllowed(url: string): Promise<void> {
    return assertUrlAllowed(url);
  }

  // Issuer.discover builds the well-known URL with the legacy url.parse, which can read a host differently from
  // the WHATWG parser the checks use (http://127.0.0.1%61.example is 127.0.0.1a.example to one and 127.0.0.1 to the
  // other). Given a URL that already names /.well-known/, it requests that URL unchanged, through the WHATWG
  // parser, so build it here and check exactly what will be requested.
  async discoverIssuer(discoveryUrl: string, orgId: string) {
    const discoveryDocumentUrl = buildOidcDiscoveryDocumentUrl(discoveryUrl);

    try {
      await validateAndPinUrl(discoveryDocumentUrl);
      return await this.issuerClass.discover(discoveryDocumentUrl);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (isRefusedRequest(err)) throw new RuleViolationError({ message: err.message, cause: err });
      const { host } = new URL(discoveryDocumentUrl);
      const { name, code, response } = err as { name?: string; code?: string; response?: { statusCode?: number } };
      logger.warn(
        { orgId, host, errorName: name, errorCode: code, statusCode: response?.statusCode },
        `OIDC discovery failed [orgId=${orgId}] [host=${host}]`
      );
      throw new RuleViolationError({
        message:
          "Infisical could not reach your organization's OIDC provider. It may be offline. Try again later, or ask your organization admin to check the OIDC configuration."
      });
    }
  }

  // Checks every endpoint the login flow calls and installs the lookup hook on the issuer (JWKS) and the client
  // (token, userinfo). A discovered issuer names its own endpoints, so saving the config never checked them.
  async secureIssuer(issuer: Issuer) {
    const { jwks_uri: jwksUri, token_endpoint: tokenEndpoint, userinfo_endpoint: userinfoEndpoint } = issuer.metadata;
    for (const endpoint of [jwksUri, tokenEndpoint, userinfoEndpoint]) {
      // eslint-disable-next-line no-await-in-loop
      if (endpoint) await validateAndPinUrl(endpoint);
    }
    // eslint-disable-next-line no-param-reassign
    issuer[custom.http_options] = (url: URL) => this.httpOptions(url);
  }

  createClient(issuer: Issuer, metadata: ClientMetadata) {
    const client = new issuer.Client(metadata);
    client[custom.http_options] = (url: URL) => this.httpOptions(url);
    return client;
  }
}
