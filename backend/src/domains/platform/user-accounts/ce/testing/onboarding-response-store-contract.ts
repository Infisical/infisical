import { randomUUID } from "node:crypto";

import { TOnboardingResponseStore } from "../services/dependencies";
import { InMemoryOnboardingResponseStore } from "./in-memory-onboarding-response-store";

// Responses hang off users and orgs, so each backend creates its own.
export type TOnboardingResponseStoreFixture = {
  onboardingResponseStore: TOnboardingResponseStore;
  newUser: () => Promise<string>;
  newOrg: () => Promise<string>;
};

export const inMemoryOnboardingResponseStoreFixture = async (): Promise<TOnboardingResponseStoreFixture> => ({
  onboardingResponseStore: new InMemoryOnboardingResponseStore(),
  newUser: async () => randomUUID(),
  newOrg: async () => randomUUID()
});

export const describeOnboardingResponseStoreContract = (
  name: string,
  setup: () => Promise<TOnboardingResponseStoreFixture>
) => {
  describe(`OnboardingResponseStore contract: ${name}`, () => {
    test("should merge answers given across requests into one row, keeping those not given again", async () => {
      // Setup
      const { onboardingResponseStore, newUser, newOrg } = await setup();
      const [userId, orgId] = await Promise.all([newUser(), newOrg()]);

      // Action
      await onboardingResponseStore.merge({
        userId,
        orgId,
        answers: { selectedProducts: ["kms"], isExploring: false, attributionSource: "a friend" }
      });
      await onboardingResponseStore.merge({ userId, orgId, answers: { launchDestination: "kms" } });
      await onboardingResponseStore.merge({
        userId,
        orgId,
        answers: { selectedProducts: [], isExploring: true }
      });

      // Assert
      expect(await onboardingResponseStore.find({ userId, orgId })).toEqual({
        userId,
        orgId,
        selectedProducts: [],
        isExploring: true,
        launchDestination: "kms",
        attributionSource: "a friend"
      });
    });

    test("should keep each org's answers of one user apart", async () => {
      // Setup
      const { onboardingResponseStore, newUser, newOrg } = await setup();
      const [userId, orgId, otherOrgId] = await Promise.all([newUser(), newOrg(), newOrg()]);

      // Action
      await onboardingResponseStore.merge({ userId, orgId, answers: { attributionSource: "search" } });

      // Assert
      expect(await onboardingResponseStore.find({ userId, orgId })).toMatchObject({ attributionSource: "search" });
      expect(await onboardingResponseStore.find({ userId, orgId: otherOrgId })).toBeNull();
    });
  });
};
