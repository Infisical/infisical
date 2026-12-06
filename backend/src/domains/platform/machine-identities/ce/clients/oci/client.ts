import { AxiosError, AxiosHeaders, RawAxiosHeaders } from "axios";

import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { TOciCaller } from "../../models/oci-auth";
import { TOciIdentityClient, TOciSignedHeaders } from "../../services/dependencies";
import { toLoggableIdentifier } from "../outbound/loggable-identifier";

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
