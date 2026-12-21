/* eslint-disable class-methods-use-this */
import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";

import { TOrgAiConfigRecord } from "../models/org-ai-config";
import {
  OrgAiAccess,
  TAiJudgeResult,
  TAiService,
  TGenerateStructuredOutputForOrgInput,
  TGenerateStructuredOutputInput,
  TRunAiJudgeInput
} from "../services/ai/service";

export const fakeJudgeResult = (overrides: Partial<TAiJudgeResult> = {}): TAiJudgeResult => ({
  approve: false,
  reason: "Not approved",
  model: "fake-model",
  toolCalls: [],
  error: null,
  ...overrides
});

// Records calls and answers with what the test set. The judge doesn't approve by default, and an org missing from
// `models` has AI off.
export class FakeAiService implements TAiService {
  readonly models = new Map<string, TOrgAiConfigRecord>();

  readonly modelLookups: string[] = [];

  readonly judgeCalls: TRunAiJudgeInput[] = [];

  // Orgs missing here are Allowed when they have a model
  readonly deniedOrgs = new Set<string>();

  private judge: (input: TRunAiJudgeInput) => Promise<TAiJudgeResult> = async () => fakeJudgeResult();

  private structuredOutput: (input: TGenerateStructuredOutputInput<z.AnyZodObject>) => Promise<unknown> = async () => {
    throw new Error("No structured output answer set; call answerStructuredOutput");
  };

  setModel(orgId: string, model: TOrgAiConfigRecord): this {
    this.models.set(orgId, model);
    return this;
  }

  answerJudge(judge: (input: TRunAiJudgeInput) => Promise<TAiJudgeResult>): this {
    this.judge = judge;
    return this;
  }

  answerStructuredOutput(answer: (input: TGenerateStructuredOutputInput<z.AnyZodObject>) => Promise<unknown>): this {
    this.structuredOutput = answer;
    return this;
  }

  async getOrgAiModel(orgId: string): Promise<TOrgAiConfigRecord | null> {
    this.modelLookups.push(orgId);
    return this.models.get(orgId) ?? null;
  }

  async runJudge(input: TRunAiJudgeInput): Promise<TAiJudgeResult> {
    this.judgeCalls.push(input);
    return this.judge(input);
  }

  async generateStructuredOutput<T extends z.AnyZodObject>(
    input: TGenerateStructuredOutputInput<T>
  ): Promise<z.infer<T>> {
    return (await this.structuredOutput(
      input as unknown as TGenerateStructuredOutputInput<z.AnyZodObject>
    )) as z.infer<T>;
  }

  async getOrgAiAccess(actor: TActorContext): Promise<{ access: OrgAiAccess; connectionId?: string }> {
    const model = this.models.get(actor.org.id);
    if (!model) return { access: OrgAiAccess.NoModel };
    const access = this.deniedOrgs.has(actor.org.id) ? OrgAiAccess.NoAccess : OrgAiAccess.Allowed;
    return { access, connectionId: model.connectionId };
  }

  async generateStructuredOutputForOrg<T extends z.AnyZodObject>(
    input: TGenerateStructuredOutputForOrgInput<T>
  ): Promise<z.infer<T>> {
    return (await this.structuredOutput(
      input as unknown as TGenerateStructuredOutputInput<z.AnyZodObject>
    )) as z.infer<T>;
  }
}
