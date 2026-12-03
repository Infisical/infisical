import { TableName, TSignupOnboardingResponses } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TOnboardingAnswers } from "../models/onboarding-answers";
import { TOnboardingResponseStore } from "../services/dependencies";

const toAnswers = ({
  userId,
  orgId,
  selectedProducts,
  isExploring,
  launchDestination,
  attributionSource
}: TSignupOnboardingResponses) => ({
  userId,
  orgId,
  ...(selectedProducts ? { selectedProducts } : {}),
  ...(isExploring !== null && isExploring !== undefined ? { isExploring } : {}),
  ...(launchDestination ? { launchDestination } : {}),
  ...(attributionSource ? { attributionSource } : {})
});

// The onboarding answers of a signup, one row per user and org.
export class OnboardingResponseStore implements TOnboardingResponseStore {
  constructor(private readonly connection: TStoreConnection) {}

  async merge({ userId, orgId, answers }: { userId: string; orgId: string; answers: TOnboardingAnswers }) {
    try {
      await this.connection
        .writer()(TableName.SignupOnboardingResponse)
        .insert({ userId, orgId, ...answers })
        .onConflict(["userId", "orgId"])
        .merge(Object.keys(answers) as (keyof TOnboardingAnswers)[]);
    } catch (error) {
      throw new DatabaseError({ error, name: "Merge signup onboarding response" });
    }
  }

  async find({ userId, orgId }: { userId: string; orgId: string }, options?: TReadOptions) {
    try {
      const row = (await this.connection
        .reader(options)(TableName.SignupOnboardingResponse)
        .where({ userId, orgId })
        .first()) as TSignupOnboardingResponses | undefined;
      return row ? toAnswers(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find signup onboarding response" });
    }
  }
}
