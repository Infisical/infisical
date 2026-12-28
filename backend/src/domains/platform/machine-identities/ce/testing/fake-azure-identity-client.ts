import { TAzureCaller } from "../models/azure-auth";
import { TAzureIdentityClient } from "../services/dependencies";

// Answers every token with the caller a test set, or throws the error it set.
export class FakeAzureIdentityClient implements TAzureIdentityClient {
  readonly requests: { tenantId: string; resource: string; jwt: string }[] = [];

  constructor(
    public caller: TAzureCaller = { tid: "tenant-1", oid: "principal-1" },
    public error?: Error
  ) {}

  async verifyToken(input: { tenantId: string; resource: string; jwt: string }): Promise<TAzureCaller> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.caller;
  }
}
