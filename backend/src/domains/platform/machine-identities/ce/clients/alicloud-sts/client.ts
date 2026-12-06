import { AxiosError } from "axios";
import RE2 from "re2";

import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { TAliCloudCaller } from "../../models/alicloud-auth";
import { TAliCloudSignedRequest, TAliCloudStsClient } from "../../services/dependencies";

const LOGGABLE_IDENTIFIER_REGEX = new RE2("^[A-Za-z0-9._:/-]{1,128}$");

// The STS error body echoes caller input, so only values shaped like Alibaba's own codes and request IDs are logged.
const toLoggableIdentifier = (value: unknown) =>
  typeof value === "string" && LOGGABLE_IDENTIFIER_REGEX.test(value) ? value : undefined;

export const getAliCloudErrorForLog = (err: AxiosError) => {
  const data = err.response?.data as { Code?: unknown; RequestId?: unknown } | undefined;
  return {
    status: err.response?.status,
    code: err.code,
    aliCloudErrorCode: toLoggableIdentifier(data?.Code),
    aliCloudRequestId: toLoggableIdentifier(data?.RequestId)
  };
};

export class AliCloudStsClient implements TAliCloudStsClient {
  // eslint-disable-next-line class-methods-use-this
  async getCallerIdentity({
    identityId,
    signedRequest
  }: {
    identityId: string;
    signedRequest: TAliCloudSignedRequest;
  }): Promise<TAliCloudCaller> {
    const requestUrl = new URL("https://sts.aliyuncs.com");
    // Named one by one so nothing but the signed parameters reaches STS.
    const params: TAliCloudSignedRequest = {
      Action: signedRequest.Action,
      Format: signedRequest.Format,
      Version: signedRequest.Version,
      AccessKeyId: signedRequest.AccessKeyId,
      SignatureMethod: signedRequest.SignatureMethod,
      Timestamp: signedRequest.Timestamp,
      SignatureVersion: signedRequest.SignatureVersion,
      SignatureNonce: signedRequest.SignatureNonce,
      Signature: signedRequest.Signature
    };
    for (const [key, value] of Object.entries(params)) {
      requestUrl.searchParams.set(key, value);
    }

    const { data } = await request.get<{ Arn: string }>(requestUrl.toString()).catch((err: AxiosError) => {
      logger.error(
        getAliCloudErrorForLog(err),
        `AliCloudIdentityLogin: Failed to authenticate with Alibaba Cloud [identityId=${identityId}] [status=${err.response?.status}]`
      );
      throw err;
    });
    return { arn: data.Arn };
  }
}
