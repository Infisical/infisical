import { AxiosError, AxiosHeaders, RawAxiosHeaders } from "axios";
import RE2 from "re2";

import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { TOciCaller } from "../../models/oci-auth";
import { TOciIdentityClient, TOciSignedHeaders } from "../../services/dependencies";

const LOGGABLE_IDENTIFIER_REGEX = new RE2("^[A-Za-z0-9._:/-]{1,128}$");

// OCI error messages can echo caller input, so only values shaped like OCI's own codes and request IDs are logged.
const toLoggableIdentifier = (value: unknown) =>
  typeof value === "string" && LOGGABLE_IDENTIFIER_REGEX.test(value) ? value : undefined;

export const getOciErrorForLog = (err: AxiosError) => {
  const data = err.response?.data as { code?: unknown } | undefined;
  return {
    status: err.response?.status,
    code: err.code,
    ociErrorCode: toLoggableIdentifier(data?.code),
    ociRequestId: err.response
      ? toLoggableIdentifier(AxiosHeaders.from(err.response.headers as RawAxiosHeaders).get("opc-request-id"))
      : undefined
  };
};

export class OciIdentityClient implements TOciIdentityClient {
  // eslint-disable-next-line class-methods-use-this
  async getUser({
    identityId,
    userOcid,
    headers
  }: {
    identityId: string;
    userOcid: string;
    headers: TOciSignedHeaders;
  }): Promise<TOciCaller> {
    const { data } = await request
      .get<{ compartmentId: string; name: string }>(`https://${headers.host}/20160918/users/${userOcid}`, { headers })
      .catch((err: AxiosError) => {
        logger.error(
          getOciErrorForLog(err),
          `OciIdentityLogin: Failed to authenticate with Oracle Cloud [identityId=${identityId}] [status=${err.response?.status}]`
        );
        throw err;
      });
    return { compartmentId: data.compartmentId, name: data.name };
  }
}
