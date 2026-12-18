import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  TAnthropicConnection,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";
import { logger } from "@app/lib/logger";

import { TAiModelClient } from "../dependencies";
import { TOrgAiConfigService } from "../org-ai-config/service";
import { runAiJudge } from "./ai-judge";
import { runAiStructuredOutput } from "./structured-output";

const AI_JUDGE_TIMEOUT_MS = 90_000;
const AI_MESSAGE_TIMEOUT_MS = 30_000;
const AI_STRUCTURED_OUTPUT_TIMEOUT_MS = 60_000;

export type TAiToolResult = { result: unknown; summary: string };

// A read-only lookup bound to one connection, ready to hand to a model. The caller builds it from a connection it
// already loaded and authorized; the AI judge only runs it.
export type TAiTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  connectionId: string;
  connectionName: string;
  run: (input: unknown, signal?: AbortSignal) => Promise<TAiToolResult>;
};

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

  async runJudge({ orgId, instructions, request, tools, deadline }: TRunAiJudgeInput): Promise<TAiJudgeResult> {
    const fail = (error: string, model = ""): TAiJudgeResult => ({
      approve: false,
      reason: error,
      model,
      toolCalls: [],
      error
    });

    let connection: TAnthropicConnection;
    let model: string;
    try {
      const configured = await this.orgAiConfigService.getOrgAiModel(orgId);
      if (!configured) return fail("The organization has no AI model set up");

      const raw = await this.connectionAccessService.reveal(configured.connectionId);
      if (!raw) return fail("The organization's AI connection is no longer available");
      connection = raw as TAnthropicConnection;
      model = configured.model;
    } catch (error) {
      logger.error(error, `Failed to load the organization's AI model [orgId=${orgId}]`);
      return fail("Couldn't load the organization's AI model");
    }

    const controller = new AbortController();
    const timeoutMs = Math.min(AI_JUDGE_TIMEOUT_MS, deadline ? deadline - Date.now() : AI_JUDGE_TIMEOUT_MS);
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 0));
    try {
      return await runAiJudge({
        sendMessage: (body) =>
          this.aiModelClient.createMessage(connection, body, {
            signal: controller.signal,
            timeoutMs: AI_MESSAGE_TIMEOUT_MS
          }),
        describeError: (error) => {
          if (controller.signal.aborted) return `The AI didn't decide within ${Math.round(timeoutMs / 1000)} seconds`;
          const described = this.aiModelClient.describeError(error);
          logger.warn(
            {
              message: described.message,
              code: described.code,
              status: described.status
            },
            `AI judge model call failed [orgId=${orgId}] [connectionId=${connection.id}]`
          );
          return described.message;
        },
        model,
        instructions,
        request,
        tools,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async generateStructuredOutput<T extends z.AnyZodObject>({
    actor,
    system,
    prompt,
    tool
  }: TGenerateStructuredOutputInput<T>): Promise<z.infer<T>> {
    const orgId = actor.org.id;
    const configured = await this.orgAiConfigService.getOrgAiModel(orgId);
    if (!configured) {
      throw new RuleViolationError({
        message:
          "Your organization has no AI model set up. An admin can choose one under Organization Settings > General."
      });
    }

    // The request spends the connection's key for this actor, so they need the Connect permission on it
    const connection = await this.connectionAccessService.connect<TAnthropicConnection>(
      AppConnectionProvider.Anthropic,
      configured.connectionId,
      actor
    );
    const { model } = configured;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_STRUCTURED_OUTPUT_TIMEOUT_MS);
    try {
      const { data, error } = await runAiStructuredOutput({
        sendMessage: (body) =>
          this.aiModelClient.createMessage(connection, body, {
            signal: controller.signal,
            timeoutMs: AI_STRUCTURED_OUTPUT_TIMEOUT_MS
          }),
        describeError: (err) => {
          if (controller.signal.aborted) {
            return `The AI model didn't answer within ${AI_STRUCTURED_OUTPUT_TIMEOUT_MS / 1000} seconds. Try again.`;
          }
          const described = this.aiModelClient.describeError(err);
          logger.warn(
            {
              message: described.message,
              code: described.code,
              status: described.status
            },
            `AI structured output call failed [orgId=${orgId}] [connectionId=${connection.id}]`
          );
          return `The AI model request failed: ${described.message}`;
        },
        model,
        system,
        prompt,
        tool
      });
      if (error !== null) throw new RuleViolationError({ message: error });
      return data;
    } finally {
      clearTimeout(timer);
    }
  }
}
