import https from "https";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { removeTrailingSlash } from "@app/lib/fn";
import { DiscriminativePick } from "@app/lib/types";
import { validateSsrfUrl } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OVHConnectionMethod } from "../../models/providers/ovh/ovh-connection-enums";
import { TOvhConnection, TOvhConnectionConfig } from "../../models/providers/ovh/ovh-connection-types";

export const ovhConnectionOption = () => {
  return {
    name: "OVHcloud" as const,
    app: AppConnectionProvider.OVH as const,
    methods: Object.values(OVHConnectionMethod) as [OVHConnectionMethod.Certificate, OVHConnectionMethod.Token]
  };
};

export type TOvhRequestOptions = {
  httpsAgent?: https.Agent;
  headers?: Record<string, string>;
};

const normalizeOvhOkmsDomain = (okmsDomain: string) => {
  const normalized = removeTrailingSlash(okmsDomain.trim());

  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new RuleViolationError({
      message: "OVHcloud KMS domain must be a valid URL "
    });
  }

  if (url.protocol !== "https:") {
    throw new RuleViolationError({ message: "OVHcloud KMS domain must use https" });
  }

  return normalized;
};

/** Authenticates to OVHcloud KMS (OKMS) as one connection, with a client certificate or a token. */
export class OvhClient {
  constructor(
    private readonly connection: DiscriminativePick<TOvhConnection, "method" | "credentials"> | TOvhConnectionConfig
  ) {}

  requestOptions(): TOvhRequestOptions {
    const { connection } = this;

    switch (connection.method) {
      case OVHConnectionMethod.Certificate: {
        const { privateKey, certificate } = connection.credentials;

        return {
          httpsAgent: new https.Agent({
            key: privateKey,
            cert: certificate
          })
        };
      }
      case OVHConnectionMethod.Token: {
        const { token } = connection.credentials;

        return {
          headers: {
            Authorization: `Bearer ${token}`
          }
        };
      }
      default:
        throw new RuleViolationError({
          message: `Unhandled OVHcloud connection method: ${(connection as { method: string }).method}`
        });
    }
  }

  async validateCredentials() {
    const okmsDomain = normalizeOvhOkmsDomain(this.connection.credentials.okmsDomain);
    const { okmsId } = this.connection.credentials;

    await validateSsrfUrl(okmsDomain);

    const { httpsAgent, headers } = this.requestOptions();

    try {
      await request.get(`${okmsDomain}/api/${encodeURIComponent(okmsId)}/v1/servicekey`, {
        httpsAgent,
        headers,
        timeout: 15000,
        validateStatus: (status) => status === 200
      });
    } catch (err) {
      throw new RuleViolationError({
        message: `Unable to validate OVH connection: ${err instanceof Error ? err.message : "unknown error"}`
      });
    }

    return {
      ...this.connection.credentials,
      okmsDomain
    };
  }
}
