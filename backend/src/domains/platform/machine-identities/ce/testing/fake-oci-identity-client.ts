import { TOciCaller } from "../models/oci-auth";
import { TOciIdentityClient, TOciSignedHeaders } from "../services/dependencies";

// Answers every request with the user a test set, or throws the error it set.
export class FakeOciIdentityClient implements TOciIdentityClient {
  readonly requests: { identityId: string; userOcid: string; headers: TOciSignedHeaders }[] = [];

  constructor(
    public caller: TOciCaller = { compartmentId: "ocid1.tenancy.oc1..aaaaaaaatenancy", name: "app@example.com" },
    public error?: Error
  ) {}

  async getUser(input: { identityId: string; userOcid: string; headers: TOciSignedHeaders }): Promise<TOciCaller> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.caller;
  }
}
