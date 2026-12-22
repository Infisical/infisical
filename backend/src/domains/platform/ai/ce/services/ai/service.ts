import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  TAnthropicConnection,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import type { TOrgAiConfigRecord } from "../../models/org-ai-config";
import { TAiModelClient } from "../dependencies";
import { findOrgAiModel } from "../helpers/find-org-ai-model";
import { failedAiJudgeResult, runAiJudge } from "./ai-judge";
import { TAiModelCall } from "./model-call";
import { runAiStructuredOutput, TAiLookupTool } from "./structured-output";

const AI_JUDGE_TIMEOUT_MS = 90_000;
const AI_MESSAGE_TIMEOUT_MS = 30_000;
const AI_STRUCTURED_OUTPUT_TIMEOUT_MS = 60_000;
const NO_AI_MODEL_MESSAGE =
  "Your organization has no AI model set up. An admin can choose one under Organization Settings > General.";
const AI_MODEL_CHANGED_MESSAGE = "Your organization's AI model changed. Start a new session to use AI.";

export enum OrgAiAccess {
  Allowed = "allowed",
  NoModel = "no-model",
  NoAccess = "no-access"
}

export type TAiToolResult = { result: unknown; summary: string };

// Read-only lookup bound to one connection. The caller builds it from a connection it already loaded and authorized.
// The judge validates the model's input against inputSchema before calling run.
export type TAiTool<TInput extends z.AnyZodObject = z.AnyZodObject> = {
  name: string;
  description: string;
  inputSchema: TInput;
  connectionId: string;
  connectionName: string;
  run: (input: z.infer<TInput>, signal?: AbortSignal) => Promise<TAiToolResult>;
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
  tools: TAiTool[];
  deadline?: number;
};

export type TGenerateStructuredOutputInput<T extends z.AnyZodObject> = {
  actor: TActorContext;
  system: string;
  prompt: string;
  tool: TAiStructuredOutputTool<T>;
};

export type TGenerateStructuredOutputForOrgInput<T extends z.AnyZodObject> = {
  orgId: string;
  // The connection getOrgAiAccess checked for the caller
  connectionId: string;
  system: string;
  prompt: string;
  tool: TAiStructuredOutputTool<T>;
  lookups?: TAiLookupTool[];
  signal?: AbortSignal;
};

export type TAiService = {
  // No permission check. Null when AI is off or its connection stopped working.
  getOrgAiModel(orgId: string): Promise<TOrgAiConfigRecord | null>;
  // Never throws: a judge that can't decide returns a result that doesn't approve.
  runJudge(input: TRunAiJudgeInput): Promise<TAiJudgeResult>;
  // Throws a user-readable error when the org has no model or the model can't answer.
  generateStructuredOutput<T extends z.AnyZodObject>(input: TGenerateStructuredOutputInput<T>): Promise<z.infer<T>>;
  // Whether the actor may spend the org model's connection, for a feature that checks once and calls
  // generateStructuredOutputForOrg after
  getOrgAiAccess(actor: TActorContext): Promise<{ access: OrgAiAccess; connectionId?: string }>;
  // Like generateStructuredOutput, with no permission check. Refuses if the org's connection isn't connectionId.
  generateStructuredOutputForOrg<T extends z.AnyZodObject>(
    input: TGenerateStructuredOutputForOrgInput<T>
  ): Promise<z.infer<T>>;
};

export class AiService implements TAiService {
  constructor(
    private readonly organizationsService: TOrganizationsService,
    private readonly connectionAccessService: TConnectionAccessService,
    private readonly aiModelClient: TAiModelClient
  ) {}

  getOrgAiModel(orgId: string): Promise<TOrgAiConfigRecord | null> {
    return findOrgAiModel(this.organizationsService, this.connectionAccessService, orgId);
  }

  async runJudge({ orgId, instructions, request, tools, deadline }: TRunAiJudgeInput): Promise<TAiJudgeResult> {
    let connection: TAnthropicConnection;
    let model: string;
    try {
      const configured = await this.getOrgAiModel(orgId);
      if (!configured) return failedAiJudgeResult("The organization has no AI model set up");

      const raw = await this.connectionAccessService.reveal(configured.connectionId);
      if (!raw) return failedAiJudgeResult("The organization's AI connection is no longer available");
      connection = raw as TAnthropicConnection;
      model = configured.model;
    } catch (error) {
      logger.error(error, `Failed to load the organization's AI model [orgId=${orgId}]`);
      return failedAiJudgeResult("Couldn't load the organization's AI model");
    }

    const timeoutMs = Math.min(AI_JUDGE_TIMEOUT_MS, deadline ? deadline - Date.now() : AI_JUDGE_TIMEOUT_MS);
    return this.withModelCall(
      {
        connection,
        timeoutMs,
        messageTimeoutMs: AI_MESSAGE_TIMEOUT_MS,
        timeoutMessage: `The AI didn't decide within ${Math.round(timeoutMs / 1000)} seconds`,
        logMessage: `AI judge model call failed [orgId=${orgId}] [connectionId=${connection.id}]`,
        toUserMessage: (message) => message
      },
      (call, signal) => runAiJudge({ ...call, model, instructions, request, tools, signal })
    );
  }

  async generateStructuredOutput<T extends z.AnyZodObject>({
    actor,
    system,
    prompt,
    tool
  }: TGenerateStructuredOutputInput<T>): Promise<z.infer<T>> {
    const orgId = actor.org.id;
    const configured = await this.getOrgAiModel(orgId);
    if (!configured) throw new RuleViolationError({ message: NO_AI_MODEL_MESSAGE });

    // The request spends the connection's key for this actor, so they need the Connect permission on it
    const connection = await this.connectionAccessService.connect<TAnthropicConnection>(
      AppConnectionProvider.Anthropic,
      configured.connectionId,
      actor
    );
    const { model } = configured;
    const { data, error } = await this.withModelCall(
      {
        connection,
        timeoutMs: AI_STRUCTURED_OUTPUT_TIMEOUT_MS,
        messageTimeoutMs: AI_STRUCTURED_OUTPUT_TIMEOUT_MS,
        timeoutMessage: `The AI model didn't answer within ${AI_STRUCTURED_OUTPUT_TIMEOUT_MS / 1000} seconds. Try again.`,
        logMessage: `AI structured output call failed [orgId=${orgId}] [connectionId=${connection.id}]`,
        toUserMessage: (message) => `The AI model request failed: ${message}`
      },
      (call) => runAiStructuredOutput({ ...call, model, system, prompt, tool })
    );
    if (error !== null) throw new RuleViolationError({ message: error });
    return data;
  }

  async getOrgAiAccess(actor: TActorContext): Promise<{ access: OrgAiAccess; connectionId?: string }> {
    const configured = await this.getOrgAiModel(actor.org.id);
    if (!configured) return { access: OrgAiAccess.NoModel };
    try {
      await this.connectionAccessService.connect<TAnthropicConnection>(
        AppConnectionProvider.Anthropic,
        configured.connectionId,
        actor
      );
      return { access: OrgAiAccess.Allowed, connectionId: configured.connectionId };
    } catch (error) {
      if (error instanceof PermissionDeniedError) {
        return { access: OrgAiAccess.NoAccess, connectionId: configured.connectionId };
      }
      throw error;
    }
  }

  async generateStructuredOutputForOrg<T extends z.AnyZodObject>({
    orgId,
    connectionId,
    system,
    prompt,
    tool,
    lookups,
    signal: callerSignal
  }: TGenerateStructuredOutputForOrgInput<T>): Promise<z.infer<T>> {
    const configured = await this.getOrgAiModel(orgId);
    if (!configured) throw new RuleViolationError({ message: NO_AI_MODEL_MESSAGE });
    if (configured.connectionId !== connectionId) throw new RuleViolationError({ message: AI_MODEL_CHANGED_MESSAGE });

    const raw = await this.connectionAccessService.reveal(configured.connectionId);
    if (!raw) throw new RuleViolationError({ message: NO_AI_MODEL_MESSAGE });
    const connection = raw as TAnthropicConnection;
    const { model } = configured;
    const { data, error } = await this.withModelCall(
      {
        connection,
        timeoutMs: AI_STRUCTURED_OUTPUT_TIMEOUT_MS,
        messageTimeoutMs: AI_STRUCTURED_OUTPUT_TIMEOUT_MS,
        timeoutMessage: `The AI model didn't answer within ${AI_STRUCTURED_OUTPUT_TIMEOUT_MS / 1000} seconds. Try again.`,
        logMessage: `AI structured output call failed [orgId=${orgId}] [connectionId=${connection.id}]`,
        toUserMessage: (message) => `The AI model request failed: ${message}`,
        callerSignal
      },
      (call, signal) => runAiStructuredOutput({ ...call, model, system, prompt, tool, lookups, signal })
    );
    if (error !== null) throw new RuleViolationError({ message: error });
    return data;
  }

  // Aborts after timeoutMs. Failed calls get logged; the user sees timeoutMessage if we aborted, else the client's error.
  private async withModelCall<T>(
    {
      connection,
      timeoutMs,
      messageTimeoutMs,
      timeoutMessage,
      logMessage,
      toUserMessage,
      callerSignal
    }: {
      connection: TAnthropicConnection;
      timeoutMs: number;
      messageTimeoutMs: number;
      timeoutMessage: string;
      logMessage: string;
      toUserMessage: (message: string) => string;
      callerSignal?: AbortSignal;
    },
    run: (call: TAiModelCall, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 0));
    const { signal } = controller;
    const onCallerAbort = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      return await run(
        {
          sendMessage: (body) =>
            this.aiModelClient.createMessage(connection, body, { signal, timeoutMs: messageTimeoutMs }),
          describeError: (error) => {
            if (callerSignal?.aborted) return "The request to the AI model was stopped.";
            if (signal.aborted) return timeoutMessage;
            const { message, code, status } = this.aiModelClient.describeError(error);
            logger.warn({ message, code, status }, logMessage);
            return toUserMessage(message);
          }
        },
        signal
      );
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
