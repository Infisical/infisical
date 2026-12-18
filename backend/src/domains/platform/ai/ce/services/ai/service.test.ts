import { z } from "zod";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TAnthropicContentBlock, TAnthropicMessageResponse } from "@app/domains/platform/app-connections/ce/module";

import { buildAi } from "../../testing/build-ai";
import { AI_JUDGE_DECISION_TOOL } from "../helpers/ai-judge";
import { TAiRequestContext } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const request: TAiRequestContext = {
  policyType: "pam-access",
  policyName: "Production databases",
  requester: { name: "Ada", email: "ada@example.com" },
  justification: "Incident INC-1",
  duration: "1h",
  details: {},
  inputs: []
};

const reply = (content: TAnthropicContentBlock[]): TAnthropicMessageResponse => ({
  id: "msg",
  model: "claude-test",
  stop_reason: "tool_use",
  content
});

const structuredTool = {
  name: "set_color",
  description: "Set the color",
  schema: z.object({ color: z.string() })
};

const arrange = async (options: Parameters<typeof buildAi>[0] = {}) => {
  const built = buildAi(options);
  const actor = await built.member();
  const connection = built.addConnection(actor.org.id, { name: "claude" });
  const configure = () =>
    built.setAiSettings(actor.org.id, {
      connectionId: connection.id,
      model: "claude-test"
    });
  return { ...built, actor, connection, configure };
};

describe("AiService.runJudge", () => {
  test("should return a failure instead of throwing when the org has no model", async () => {
    // Setup
    const { aiService, actor, aiModelClient } = await arrange();

    // Action
    const result = await aiService.runJudge({
      orgId: actor.org.id,
      instructions: "Approve",
      request,
      tools: []
    });

    // Assert
    expect(result).toEqual({
      approve: false,
      reason: "The organization has no AI model set up",
      model: "",
      toolCalls: [],
      error: "The organization has no AI model set up"
    });
    expect(aiModelClient.messages).toEqual([]);
  });

  test("should return the model's decision, sent through the org's connection", async () => {
    // Setup
    const { aiService, actor, aiModelClient, connection, configure } = await arrange();
    await configure();
    aiModelClient.respond(
      reply([
        {
          type: "tool_use",
          id: "a",
          name: AI_JUDGE_DECISION_TOOL,
          input: { approve: true, reason: "Fits" }
        }
      ])
    );

    // Action
    const result = await aiService.runJudge({
      orgId: actor.org.id,
      instructions: "Approve",
      request,
      tools: []
    });

    // Assert
    expect(result).toEqual({
      approve: true,
      reason: "Fits",
      model: "claude-test",
      toolCalls: [],
      error: null
    });
    expect(aiModelClient.messages).toHaveLength(1);
    expect(aiModelClient.messages[0]).toMatchObject({
      connectionId: connection.id,
      timeoutMs: 30_000
    });
  });

  test("should not approve when the model call fails", async () => {
    // Setup
    const { aiService, actor, aiModelClient, configure } = await arrange();
    await configure();
    aiModelClient.respond(new Error("Anthropic is down"));

    // Action
    const result = await aiService.runJudge({
      orgId: actor.org.id,
      instructions: "Approve",
      request,
      tools: []
    });

    // Assert
    expect(result).toMatchObject({
      approve: false,
      error: "Anthropic is down",
      model: "claude-test"
    });
  });

  test("should not approve when the model call hangs past the deadline", async () => {
    // Setup
    vi.useFakeTimers();
    try {
      const { aiService, actor, aiModelClient, configure } = await arrange();
      await configure();
      aiModelClient.respond(
        (_body, { signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })
      );

      // Action
      const pending = aiService.runJudge({
        orgId: actor.org.id,
        instructions: "Approve",
        request,
        tools: [],
        deadline: Date.now() + 5000
      });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;

      // Assert
      expect(result).toMatchObject({
        approve: false,
        error: "The AI didn't decide within 5 seconds"
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("should not approve when the org's connection was deleted", async () => {
    // Setup
    const { aiService, actor, connection, configure, appConnections } = await arrange();
    await configure();
    appConnections.state.connections.delete(connection.id);

    // Action
    const result = await aiService.runJudge({
      orgId: actor.org.id,
      instructions: "Approve",
      request,
      tools: []
    });

    // Assert
    expect(result).toMatchObject({
      approve: false,
      error: "The organization has no AI model set up"
    });
  });
});

describe("AiService.generateStructuredOutput", () => {
  test("should throw what an admin can act on when the org has no model", async () => {
    // Setup
    const { aiService, actor, aiModelClient } = await arrange();

    // Action
    const result = aiService.generateStructuredOutput({
      actor,
      system: "system",
      prompt: "prompt",
      tool: structuredTool
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Your organization has no AI model set up. An admin can choose one under Organization Settings > General."
    );
    expect(aiModelClient.messages).toEqual([]);
  });

  test("should refuse an actor without Connect before calling the model", async () => {
    // Setup
    const { aiService, actor, aiModelClient, configure } = await arrange({
      canConnect: false
    });
    await configure();

    // Action
    const result = aiService.generateStructuredOutput({
      actor,
      system: "system",
      prompt: "prompt",
      tool: structuredTool
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(aiModelClient.messages).toEqual([]);
  });

  test("should return the model's answer", async () => {
    // Setup
    const { aiService, actor, aiModelClient, configure } = await arrange();
    await configure();
    aiModelClient.respond(
      reply([
        {
          type: "tool_use",
          id: "a",
          name: "set_color",
          input: { color: "blue" }
        }
      ])
    );

    // Action
    const result = await aiService.generateStructuredOutput({
      actor,
      system: "system",
      prompt: "prompt",
      tool: structuredTool
    });

    // Assert
    expect(result).toEqual({ color: "blue" });
    expect(aiModelClient.messages[0]).toMatchObject({ timeoutMs: 60_000 });
  });

  test("should surface a model error as a rule violation", async () => {
    // Setup
    const { aiService, actor, aiModelClient, configure } = await arrange();
    await configure();
    aiModelClient.respond(new Error("Anthropic is down"));

    // Action
    const result = aiService.generateStructuredOutput({
      actor,
      system: "system",
      prompt: "prompt",
      tool: structuredTool
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("The AI model request failed: Anthropic is down");
  });
});
