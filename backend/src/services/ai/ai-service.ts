import { ForbiddenError } from "@casl/ability";
import { isAxiosError } from "axios";
import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  AnthropicClient,
  anthropicErrorMessage,
  TAnthropicConnection,
  TConnectionAccessService,
  AppConnectionProvider
} from "@app/domains/platform/app-connections/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { runAiJudge } from "./ai-judge-fns";
import { runAiStructuredOutput, TAiLookupTool, TAiStructuredOutputTool } from "./ai-structured-output-fns";
import { OrgAiAccess, TAiJudgeResult, TAiRequestContext, TAiTool } from "./ai-types";

const AI_JUDGE_TIMEOUT_MS = 90_000;
const AI_MESSAGE_TIMEOUT_MS = 30_000;
const AI_STRUCTURED_OUTPUT_TIMEOUT_MS = 60_000;

type TAiServiceFactoryDep = {
  orgDAL: Pick<TOrgDALFactory, "findById" | "updateById">;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "connect" | "reveal">;
  orgPermissionService: TOrgPermissionService;
};

export type TAiServiceFactory = ReturnType<typeof aiServiceFactory>;

export const aiServiceFactory = ({ orgDAL, connectionAccessService, orgPermissionService }: TAiServiceFactoryDep) => {
  // The org's model with its connection, or null when AI features are off
  const getOrgAiModel = async (orgId: string) => {
    const org = await orgDAL.findById(orgId);
    if (!org?.aiConnectionId || !org.aiModel) return null;

    const connection = await connectionAccessService.findById(org.aiConnectionId);
    if (!connection || connection.orgId !== orgId || connection.app !== AppConnectionProvider.Anthropic) return null;

    return { connectionId: connection.id, connectionName: connection.name, model: org.aiModel };
  };

  const getOrgAiConfig = async (actor: TActorContext) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Settings });

    return getOrgAiModel(actor.org.id);
  };

  const updateOrgAiConfig = async (
    { connectionId, model }: { connectionId: string | null; model: string | null },
    actor: TActorContext
  ) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings });

    if (!connectionId) {
      await orgDAL.updateById(actor.org.id, { aiConnectionId: null, aiModel: null });
      return null;
    }

    if (!model) {
      throw new BadRequestError({ message: "Choose a model for the AI connection" });
    }

    const raw = await connectionAccessService.findById(connectionId);
    if (!raw || raw.orgId !== actor.org.id) {
      throw new NotFoundError({ message: `Could not find App Connection with ID '${connectionId}'` });
    }
    if (raw.projectId) {
      throw new BadRequestError({
        message: `App Connection '${raw.name}' belongs to a project. The organization's AI model needs an organization-level Anthropic connection.`
      });
    }

    const connection = await connectionAccessService.connect<TAnthropicConnection>(
      AppConnectionProvider.Anthropic,
      connectionId,
      actor
    );

    let models: { id: string }[];
    try {
      models = await new AnthropicClient(connection).listModels();
    } catch (error) {
      throw new BadRequestError({
        message: `Couldn't check the model with Anthropic: ${anthropicErrorMessage(error)}`
      });
    }
    if (!models.some((candidate) => candidate.id === model)) {
      throw new BadRequestError({
        message: `Anthropic connection '${connection.name}' doesn't have access to model '${model}'`
      });
    }

    await orgDAL.updateById(actor.org.id, { aiConnectionId: connectionId, aiModel: model });
    return { connectionId, connectionName: connection.name, model };
  };

  // Never throws: a judge that can't decide returns a result that doesn't approve
  const runJudge = async ({
    orgId,
    instructions,
    request,
    tools,
    deadline
  }: {
    orgId: string;
    instructions: string;
    request: TAiRequestContext;
    tools: TAiTool[];
    deadline?: number;
  }): Promise<TAiJudgeResult> => {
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
      const configured = await getOrgAiModel(orgId);
      if (!configured) return fail("The organization has no AI model set up");

      const raw = await connectionAccessService.reveal(configured.connectionId);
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
          new AnthropicClient(connection).createMessage(body, {
            signal: controller.signal,
            timeoutMs: AI_MESSAGE_TIMEOUT_MS
          }),
        describeError: (error) => {
          if (controller.signal.aborted) return `The AI didn't decide within ${Math.round(timeoutMs / 1000)} seconds`;
          logger.warn(
            {
              message: anthropicErrorMessage(error),
              code: isAxiosError(error) ? error.code : undefined,
              status: isAxiosError(error) ? error.response?.status : undefined
            },
            `AI judge model call failed [orgId=${orgId}] [connectionId=${connection.id}]`
          );
          return anthropicErrorMessage(error);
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
  };

  const NO_AI_MODEL_MESSAGE =
    "Your organization has no AI model set up. An admin can choose one under Organization Settings > General.";
  const AI_MODEL_CHANGED_MESSAGE = "Your organization's AI model changed. Start a new session to use AI.";

  const $runStructuredOutput = async <T extends z.AnyZodObject>({
    orgId,
    connection,
    model,
    system,
    prompt,
    tool,
    lookups,
    signal
  }: {
    orgId: string;
    connection: TAnthropicConnection;
    model: string;
    system: string;
    prompt: string;
    tool: TAiStructuredOutputTool<T>;
    lookups?: TAiLookupTool[];
    signal?: AbortSignal;
  }): Promise<z.infer<T>> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_STRUCTURED_OUTPUT_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      const { data, error } = await runAiStructuredOutput({
        sendMessage: (body) =>
          new AnthropicClient(connection).createMessage(body, {
            signal: controller.signal,
            timeoutMs: AI_STRUCTURED_OUTPUT_TIMEOUT_MS
          }),
        describeError: (err) => {
          if (signal?.aborted) return "The request to the AI model was stopped.";
          if (controller.signal.aborted) {
            return `The AI model didn't answer within ${AI_STRUCTURED_OUTPUT_TIMEOUT_MS / 1000} seconds. Try again.`;
          }
          logger.warn(
            {
              message: anthropicErrorMessage(err),
              code: isAxiosError(err) ? err.code : undefined,
              status: isAxiosError(err) ? err.response?.status : undefined
            },
            `AI structured output call failed [orgId=${orgId}] [connectionId=${connection.id}]`
          );
          return `The AI model request failed: ${anthropicErrorMessage(err)}`;
        },
        model,
        system,
        prompt,
        tool,
        lookups,
        signal: controller.signal
      });
      if (error !== null) throw new BadRequestError({ message: error });
      return data;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  };

  // One answer from the org's model in the shape of `tool.schema`, for the actor who asked. Throws an error the user can
  // act on when the org has no model or the model can't answer.
  const generateStructuredOutput = async <T extends z.AnyZodObject>({
    actor,
    system,
    prompt,
    tool
  }: {
    actor: TActorContext;
    system: string;
    prompt: string;
    tool: TAiStructuredOutputTool<T>;
  }): Promise<z.infer<T>> => {
    const orgId = actor.org.id;
    const configured = await getOrgAiModel(orgId);
    if (!configured) throw new BadRequestError({ message: NO_AI_MODEL_MESSAGE });

    // The request spends the connection's key for this actor, so they need the Connect permission on it
    const connection = await connectionAccessService.connect<TAnthropicConnection>(
      AppConnectionProvider.Anthropic,
      configured.connectionId,
      actor
    );
    return $runStructuredOutput({ orgId, connection, model: configured.model, system, prompt, tool });
  };

  // Like generateStructuredOutput, for a feature that already checked getOrgAiAccess for its caller
  const generateStructuredOutputForOrg = async <T extends z.AnyZodObject>({
    orgId,
    connectionId,
    system,
    prompt,
    tool,
    lookups,
    signal
  }: {
    orgId: string;
    connectionId: string;
    system: string;
    prompt: string;
    tool: TAiStructuredOutputTool<T>;
    lookups?: TAiLookupTool[];
    signal?: AbortSignal;
  }): Promise<z.infer<T>> => {
    const configured = await getOrgAiModel(orgId);
    if (!configured) throw new BadRequestError({ message: NO_AI_MODEL_MESSAGE });
    if (configured.connectionId !== connectionId) throw new BadRequestError({ message: AI_MODEL_CHANGED_MESSAGE });

    const raw = await connectionAccessService.reveal(configured.connectionId);
    if (!raw) throw new BadRequestError({ message: NO_AI_MODEL_MESSAGE });
    const connection = raw as TAnthropicConnection;
    return $runStructuredOutput({ orgId, connection, model: configured.model, system, prompt, tool, lookups, signal });
  };

  // Whether the actor may spend the org model's connection, for a feature that checks once and calls
  // generateStructuredOutputForOrg after
  const getOrgAiAccess = async (actor: TActorContext): Promise<{ access: OrgAiAccess; connectionId?: string }> => {
    const configured = await getOrgAiModel(actor.org.id);
    if (!configured) return { access: OrgAiAccess.NoModel };
    try {
      await connectionAccessService.connect<TAnthropicConnection>(
        AppConnectionProvider.Anthropic,
        configured.connectionId,
        actor
      );
      return { access: OrgAiAccess.Allowed, connectionId: configured.connectionId };
    } catch (error) {
      if (error instanceof ForbiddenError || error instanceof ForbiddenRequestError) {
        return { access: OrgAiAccess.NoAccess, connectionId: configured.connectionId };
      }
      throw error;
    }
  };

  return {
    getOrgAiModel,
    getOrgAiAccess,
    getOrgAiConfig,
    updateOrgAiConfig,
    runJudge,
    generateStructuredOutput,
    generateStructuredOutputForOrg
  };
};
