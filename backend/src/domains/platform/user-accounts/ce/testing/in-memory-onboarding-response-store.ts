import { TOnboardingAnswers } from "../models/onboarding-answers";
import { TOnboardingResponseStore } from "../services/dependencies";

type TRow = TOnboardingAnswers & { userId: string; orgId: string };

export class InMemoryOnboardingResponseStore implements TOnboardingResponseStore {
  private readonly rows = new Map<string, TRow>();

  async merge({ userId, orgId, answers }: { userId: string; orgId: string; answers: TOnboardingAnswers }) {
    const key = `${userId}:${orgId}`;
    this.rows.set(key, { ...(this.rows.get(key) ?? { userId, orgId }), ...answers });
  }

  async find({ userId, orgId }: { userId: string; orgId: string }) {
    const row = this.rows.get(`${userId}:${orgId}`);
    return row ? { ...row } : null;
  }
}
