/* eslint-disable class-methods-use-this */
import { z } from "zod";

import { TAiJudgeResult, TAiService, TGenerateStructuredOutputInput, TRunAiJudgeInput } from "../services/ai/service";

export const fakeJudgeResult = (overrides: Partial<TAiJudgeResult> = {}): TAiJudgeResult => ({
  approve: false,
  reason: "Not approved",
  model: "fake-model",
  toolCalls: [],
  error: null,
  ...overrides
});

// For features that run the org's model: records each call and answers with what the test set, a judge that doesn't
// approve by default.
export class FakeAiService implements TAiService {
  readonly judgeCalls: TRunAiJudgeInput[] = [];

  readonly structuredOutputCalls: TGenerateStructuredOutputInput<z.AnyZodObject>[] = [];

  private judge: (input: TRunAiJudgeInput) => Promise<TAiJudgeResult> = async () => fakeJudgeResult();

  private structuredOutput: (input: TGenerateStructuredOutputInput<z.AnyZodObject>) => Promise<unknown> = async () => {
    throw new Error("No structured output answer set; call answerStructuredOutput");
  };

  answerJudge(judge: (input: TRunAiJudgeInput) => Promise<TAiJudgeResult>): this {
    this.judge = judge;
    return this;
  }

  answerStructuredOutput(answer: (input: TGenerateStructuredOutputInput<z.AnyZodObject>) => Promise<unknown>): this {
    this.structuredOutput = answer;
    return this;
  }

  async runJudge(input: TRunAiJudgeInput): Promise<TAiJudgeResult> {
    this.judgeCalls.push(input);
    return this.judge(input);
  }

  async generateStructuredOutput<T extends z.AnyZodObject>(
    input: TGenerateStructuredOutputInput<T>
  ): Promise<z.infer<T>> {
    this.structuredOutputCalls.push(input as unknown as TGenerateStructuredOutputInput<z.AnyZodObject>);
    return (await this.structuredOutput(
      input as unknown as TGenerateStructuredOutputInput<z.AnyZodObject>
    )) as z.infer<T>;
  }
}
