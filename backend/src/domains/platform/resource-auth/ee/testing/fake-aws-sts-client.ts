import { TAwsStsClient, TLoginErrorContext } from "../services/dependencies";

type TGetCallerIdentityInput = {
  iamHttpRequestMethod: string;
  iamRequestBody: string;
  iamRequestHeaders: string;
  errorContext: TLoginErrorContext;
};

// Answers every request with `caller`, or throws `failure` when it is set. Records what it was asked.
export class FakeAwsStsClient implements TAwsStsClient {
  caller = { account: "123456789012", arn: "arn:aws:iam::123456789012:role/gateway" };

  failure: Error | null = null;

  readonly calls: TGetCallerIdentityInput[] = [];

  async getCallerIdentity(input: TGetCallerIdentityInput): Promise<{ account: string; arn: string }> {
    this.calls.push(input);
    if (this.failure) throw this.failure;
    return { ...this.caller };
  }
}
