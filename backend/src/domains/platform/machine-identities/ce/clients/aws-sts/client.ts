import { withStsEndpointOverride } from "@app/lib/aws/endpoint";
import { request } from "@app/lib/config/request";
import { parseSignedGetCallerIdentityRequest } from "@app/lib/credential-checks/aws";

import { TAwsStsCaller, TAwsStsClient } from "../../services/dependencies";

type TGetCallerIdentityResponse = {
  GetCallerIdentityResponse: {
    GetCallerIdentityResult: { Account: string; Arn: string; UserId: string };
    ResponseMetadata: { RequestId: string };
  };
};

// Errors pass through as legacy let them: the parser's 400 says what is wrong with the signed request, and an STS
// refusal is the HTTP client's error.
export class AwsStsClient implements TAwsStsClient {
  // eslint-disable-next-line class-methods-use-this
  async getCallerIdentity(input: {
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<TAwsStsCaller> {
    // An operator-set endpoint (AWS_ENDPOINT_URL_STS / AWS_ENDPOINT_URL) replaces the AWS one; the caller's input
    // never selects it
    const { url, headers, body } = withStsEndpointOverride(parseSignedGetCallerIdentityRequest(input));
    const { data } = await request<TGetCallerIdentityResponse>({ method: "POST", url, headers, data: body });
    const { Account, Arn, UserId } = data.GetCallerIdentityResponse.GetCallerIdentityResult;
    return { accountId: Account, arn: Arn, userId: UserId };
  }
}
