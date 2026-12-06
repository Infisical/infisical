import { TAliCloudCaller } from "../models/alicloud-auth";
import { TAliCloudSignedRequest, TAliCloudStsClient } from "../services/dependencies";

// Answers every request with the caller a test set, or throws the error it set.
export class FakeAliCloudStsClient implements TAliCloudStsClient {
  readonly requests: { identityId: string; signedRequest: TAliCloudSignedRequest }[] = [];

  constructor(
    public caller: TAliCloudCaller = { arn: "acs:ram::1234567890123456:role/app" },
    public error?: Error
  ) {}

  async getCallerIdentity(input: {
    identityId: string;
    signedRequest: TAliCloudSignedRequest;
  }): Promise<TAliCloudCaller> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.caller;
  }
}
