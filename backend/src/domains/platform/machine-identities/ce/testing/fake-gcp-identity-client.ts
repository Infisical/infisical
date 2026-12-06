import { TGcpCaller } from "../models/gcp-auth";
import { TGcpIdentityClient } from "../services/dependencies";

// Answers every token with the caller a test set, or throws the error it set.
export class FakeGcpIdentityClient implements TGcpIdentityClient {
  readonly requests: { type: string; audience: string; jwt: string }[] = [];

  constructor(
    public caller: TGcpCaller = { email: "app@my-project.iam.gserviceaccount.com" },
    public error?: Error
  ) {}

  async verifyToken(input: { type: string; audience: string; jwt: string }): Promise<TGcpCaller> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.caller;
  }
}
