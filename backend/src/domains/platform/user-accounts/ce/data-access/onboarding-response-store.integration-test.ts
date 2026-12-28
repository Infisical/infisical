import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOnboardingResponseStoreContract } from "../testing/onboarding-response-store-contract";
import { OnboardingResponseStore } from "./onboarding-response-store";

describe("OnboardingResponseStore", () => {
  const h = setupIntegration();

  describeOnboardingResponseStoreContract("postgres", async () => ({
    onboardingResponseStore: new OnboardingResponseStore(poolStoreConnection(h.db)),
    newUser: async () => (await h.factories.user()).id,
    newOrg: async () => (await h.factories.organization()).id
  }));
});
