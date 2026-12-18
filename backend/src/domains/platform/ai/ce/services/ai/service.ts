import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";

import { TAiTool } from "../../models/ai-tool";
import { TAiModelClient } from "../dependencies";
import { TOrgAiConfigService } from "../org-ai-config/service";

export type TAiJudgeToolCall = {
  tool: string;
  connectionId: string | null;
  connectionName: string | null;
  input: unknown;
  summary: string | null;
  error: string | null;
  // Kept in stored evidence for audit, never returned by the API
  result?: unknown;
};

export type TAiJudgeResult = {
  approve: boolean;
  reason: string;
  model: string;
  toolCalls: TAiJudgeToolCall[];
  // Set when the AI couldn't decide, which never approves
  error: string | null;
};

export type TAiRequestContext = {
  policyType: string;
  policyName: string;
  requester: { name: string | null; email: string | null };
  justification: string | null;
  duration: string | null;
  details: unknown;
  inputs: { label: string; value: string; connectionName: string | null }[];
};

export type TAiStructuredOutputTool<T extends z.AnyZodObject> = {
  name: string;
  description: string;
  schema: T;
};

export type TRunAiJudgeInput = {
  orgId: string;
  instructions: string;
  request: TAiRequestContext;
  // Built by the caller from connections it already loaded and authorized.
  tools: TAiTool[];
  deadline?: number;
};

export type TGenerateStructuredOutputInput<T extends z.AnyZodObject> = {
  actor: TActorContext;
  system: string;
  prompt: string;
  tool: TAiStructuredOutputTool<T>;
};

export type TAiService = {
  // Never throws: a judge that can't decide returns a result that doesn't approve.
  runJudge(input: TRunAiJudgeInput): Promise<TAiJudgeResult>;
  // One answer from the org's model in the shape of `tool.schema`, for the actor who asked. Throws an error the user
  // can act on when the org has no model or the model can't answer.
  generateStructuredOutput<T extends z.AnyZodObject>(input: TGenerateStructuredOutputInput<T>): Promise<z.infer<T>>;
};

export class AiService implements TAiService {
  constructor(
    private readonly orgAiConfigService: TOrgAiConfigService,
    private readonly connectionAccessService: TConnectionAccessService,
    private readonly aiModelClient: TAiModelClient
  ) {}

  async runJudge(_input: TRunAiJudgeInput): Promise<TAiJudgeResult> {
    throw new Error("Not implemented");
  }

  async generateStructuredOutput<T extends z.AnyZodObject>(
    _input: TGenerateStructuredOutputInput<T>
  ): Promise<z.infer<T>> {
    throw new Error("Not implemented");
  }
}
