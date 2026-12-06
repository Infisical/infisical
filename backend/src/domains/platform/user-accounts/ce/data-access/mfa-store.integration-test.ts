import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeMfaStoreContract } from "../testing/mfa-store-contract";
import { RecoveryCodeStore } from "./recovery-code-store";
import { TotpFactorStore } from "./totp-factor-store";
import { UserStore } from "./user-store";
import { WebAuthnCredentialStore } from "./webauthn-credential-store";

describe("MFA stores", () => {
  const h = setupIntegration();

  describeMfaStoreContract("postgres", async () => {
    const connection = poolStoreConnection(h.db);
    return {
      userStore: new UserStore(connection),
      totpFactorStore: new TotpFactorStore(connection),
      webAuthnCredentialStore: new WebAuthnCredentialStore(connection),
      recoveryCodeStore: new RecoveryCodeStore(connection),
      newUser: async (overrides) => (await h.factories.user(overrides)).id
    };
  });
});
