import { TAwsStsCaller, TAwsStsClient } from "../services/dependencies";

// Answers every request with the caller a test set, or throws the error it set.
export class FakeAwsStsClient implements TAwsStsClient {
  readonly requests: { iamHttpRequestMethod: string; iamRequestBody: string; iamRequestHeaders: string }[] = [];

  constructor(
    public caller: TAwsStsCaller = {
      accountId: "123456789012",
      arn: "arn:aws:iam::123456789012:role/app",
      userId: "AROAEXAMPLE:session"
    },
    public error?: Error
  ) {}

  async getCallerIdentity(input: {
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<TAwsStsCaller> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.caller;
  }
}
