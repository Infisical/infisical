import { RuleViolationError } from "@app/domains/lib/errors";
import { validateIamIdentity, validateIdTokenIdentity } from "@app/lib/credential-checks/gcp";

import { TGcpCaller } from "../../models/gcp-auth";
import { TGcpIdentityClient } from "../../services/dependencies";

// The validators' refusals pass through as legacy let them: their 401 messages say what is wrong with the token.
export class GcpIdentityClient implements TGcpIdentityClient {
  // eslint-disable-next-line class-methods-use-this
  async verifyToken({ type, audience, jwt }: { type: string; audience: string; jwt: string }): Promise<TGcpCaller> {
    switch (type) {
      case "gce":
        return validateIdTokenIdentity({ audience, jwt });
      case "iam":
        return validateIamIdentity({ audience, jwt });
      default:
        throw new RuleViolationError({ message: "Invalid GCP Auth type" });
    }
  }
}
