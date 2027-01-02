import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { withStsEndpointOverride } from "@app/lib/aws/endpoint";
import { request } from "@app/lib/config/request";
import { parseSignedGetCallerIdentityRequest } from "@app/lib/credential-checks/aws";
import { logger } from "@app/lib/logger";

import { LoginFailureReason } from "../../../ce/models/auth-method";
import { TAwsStsClient, TLoginErrorContext } from "../../services/dependencies";

type TGetCallerIdentityResponse = {
  GetCallerIdentityResponse: {
    GetCallerIdentityResult: { Account: string; Arn: string; UserId: string };
    ResponseMetadata: { RequestId: string };
  };
};

// The parser refuses with the HTTP layer's BadRequestError, which a domain cannot import. Its message says what is
// wrong with the request, so it is kept; anything else is an unexpected parse failure.
const isParserRefusal = (error: unknown): error is Error => error instanceof Error && error.name === "BadRequest";

export class AwsStsClient implements TAwsStsClient {
  // eslint-disable-next-line class-methods-use-this
  async getCallerIdentity({
    iamHttpRequestMethod,
    iamRequestBody,
    iamRequestHeaders,
    errorContext
  }: {
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
    errorContext: TLoginErrorContext;
  }): Promise<{ account: string; arn: string }> {
    let signedRequest: ReturnType<typeof parseSignedGetCallerIdentityRequest>;
    try {
      signedRequest = parseSignedGetCallerIdentityRequest({ iamHttpRequestMethod, iamRequestBody, iamRequestHeaders });
    } catch (err) {
      throw new AuthenticationRefusedError({
        message: isParserRefusal(err) ? err.message : "Malformed signed STS request",
        details: { reasonCode: LoginFailureReason.AwsMalformedRequest, ...errorContext }
      });
    }
    // An operator-set endpoint (AWS_ENDPOINT_URL_STS / AWS_ENDPOINT_URL) replaces the AWS one; the caller's input
    // never selects it
    const { url, headers, body } = withStsEndpointOverride(signedRequest);

    let stsResponse: { data: TGetCallerIdentityResponse };
    try {
      stsResponse = await request({ method: "POST", url, headers, data: body });
    } catch (err) {
      logger.error(err, `Resource AWS Auth Login: STS verification failed [resourceId=${errorContext.resourceId}]`);
      throw new AuthenticationRefusedError({
        message: "STS verification failed",
        details: { reasonCode: LoginFailureReason.AwsStsRequestFailed, ...errorContext }
      });
    }

    const { Account, Arn } = stsResponse.data.GetCallerIdentityResponse.GetCallerIdentityResult;
    return { account: Account, arn: Arn };
  }
}
