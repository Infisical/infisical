import { TGcpIdentity, TGcpTokenClient, TLoginErrorContext } from "../services/dependencies";

type TVerifyInput = { type: "gce" | "iam"; jwt: string; audience: string; errorContext: TLoginErrorContext };

// Answers every token with `identity`, or throws `failure` when it is set. Records what it was asked.
export class FakeGcpTokenClient implements TGcpTokenClient {
  identity: TGcpIdentity = { email: "gateway@my-project.iam.gserviceaccount.com" };

  failure: Error | null = null;

  readonly calls: TVerifyInput[] = [];

  async verify(input: TVerifyInput): Promise<TGcpIdentity> {
    this.calls.push(input);
    if (this.failure) throw this.failure;
    return structuredClone(this.identity);
  }
}
