import { z } from "zod";

import {
  TAnthropicContentBlock,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

import { toAiToolInputSchema } from "./model-call";
import { defineAiLookup, runAiStructuredOutput } from "./structured-output";

const tool = { name: "set_color", description: "Set the color", schema: z.object({ color: z.enum(["red", "blue"]) }) };

const reply = (content: TAnthropicContentBlock[], stopReason = "tool_use"): TAnthropicMessageResponse => ({
  id: "msg",
  model: "claude-test",
  stop_reason: stopReason,
  content
});

const answer = (id: string, input: unknown): TAnthropicContentBlock => ({
  type: "tool_use",
  id,
  name: tool.name,
  input
});

const run = (sendMessage: (body: TAnthropicMessageRequest) => Promise<TAnthropicMessageResponse>) =>
  runAiStructuredOutput({
    sendMessage,
    describeError: () => "Anthropic is down",
    model: "claude-test",
    system: "Pick a color",
    prompt: "The sky",
    tool
  });

const mockSend = () => vi.fn<(body: TAnthropicMessageRequest) => Promise<TAnthropicMessageResponse>>();

const lastMessage = (sendMessage: ReturnType<typeof mockSend>, call: number) =>
  sendMessage.mock.calls[call][0].messages.at(-1);

describe("runAiStructuredOutput", () => {
  test("returns the first valid answer", async () => {
    const sendMessage = mockSend().mockResolvedValueOnce(reply([answer("a", { color: "blue" })]));

    expect(await run(sendMessage)).toEqual({ data: { color: "blue" }, error: null });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      tool_choice: { type: "auto" },
      system: [{ type: "text", text: "Pick a color", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "set_color", input_schema: { properties: { color: { enum: ["red", "blue"] } } } }]
    });
  });

  test("nudges a reply without the tool call", async () => {
    const sendMessage = mockSend()
      .mockResolvedValueOnce(reply([{ type: "text", text: "Blue, probably" }], "end_turn"))
      .mockResolvedValueOnce(reply([answer("a", { color: "blue" })]));

    expect(await run(sendMessage)).toEqual({ data: { color: "blue" }, error: null });
    expect(lastMessage(sendMessage, 1)).toEqual({ role: "user", content: "Answer by calling set_color." });
  });

  test("sends validation errors back for an invalid answer, and answers every tool call", async () => {
    const sendMessage = mockSend()
      .mockResolvedValueOnce(
        reply([answer("a", { color: "green" }), { type: "tool_use", id: "b", name: "other", input: {} }])
      )
      .mockResolvedValueOnce(reply([answer("c", { color: "red" })]));

    expect(await run(sendMessage)).toEqual({ data: { color: "red" }, error: null });
    const [invalid, unknown] = (lastMessage(sendMessage, 1)?.content ?? []) as TAnthropicContentBlock[];
    expect(invalid).toMatchObject({ type: "tool_result", tool_use_id: "a", is_error: true });
    expect(unknown).toMatchObject({ type: "tool_result", tool_use_id: "b", is_error: true });
  });

  test("gives up after the round limit", async () => {
    const sendMessage = mockSend().mockResolvedValue(reply([answer("a", { color: "green" })]));

    expect((await run(sendMessage)).error).toContain("didn't return a usable answer");
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  test("rejects a refusal, a cut-off answer and a failed request", async () => {
    expect((await run(mockSend().mockResolvedValue(reply([], "refusal")))).error).toContain("declined");
    expect(
      (await run(mockSend().mockResolvedValue(reply([answer("a", { color: "red" })], "max_tokens")))).error
    ).toContain("cut off");
    expect(await run(mockSend().mockRejectedValue(new Error("boom")))).toEqual({
      data: null,
      error: "Anthropic is down"
    });
  });

  test("runs lookups the model asks for, returns their results, then takes its answer", async () => {
    const runLookup = vi.fn(async ({ name }: { name: string }) => `${name}: red, blue`);
    const lookup = defineAiLookup({
      name: "get_palette",
      description: "Get the palette",
      schema: z.object({ name: z.string() }),
      run: runLookup
    });
    const use = (id: string, input: unknown): TAnthropicContentBlock => ({
      type: "tool_use",
      id,
      name: lookup.name,
      input
    });
    const sendMessage = mockSend()
      .mockResolvedValueOnce(reply([use("l1", { name: "sky" })]))
      .mockResolvedValueOnce(reply([answer("a", { color: "blue" })]));

    const result = await runAiStructuredOutput({
      sendMessage,
      describeError: () => "Anthropic is down",
      model: "claude-test",
      system: "Pick a color",
      prompt: "The sky",
      tool,
      lookups: [lookup]
    });

    expect(result).toEqual({ data: { color: "blue" }, error: null });
    expect(runLookup).toHaveBeenCalledWith({ name: "sky" }, undefined);
    expect(sendMessage.mock.calls[0][0].tools?.map((t) => t.name)).toEqual(["set_color", "get_palette"]);
    expect(lastMessage(sendMessage, 1)).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "l1", is_error: false, content: "sky: red, blue" }]
    });
  });

  test("runs a lookup asked for alongside an answer before taking an answer", async () => {
    const lookup = { name: "get_palette", description: "", schema: z.object({}), run: vi.fn(async () => "red only") };
    const sendMessage = mockSend()
      .mockResolvedValueOnce(
        reply([{ type: "tool_use", id: "l1", name: lookup.name, input: {} }, answer("a", { color: "blue" })])
      )
      .mockResolvedValueOnce(reply([answer("b", { color: "red" })]));

    const result = await runAiStructuredOutput({
      sendMessage,
      describeError: () => "",
      model: "claude-test",
      system: "",
      prompt: "",
      tool,
      lookups: [lookup]
    });

    expect(result.data).toEqual({ color: "red" });
    expect(lookup.run).toHaveBeenCalledTimes(1);
    expect(lastMessage(sendMessage, 1)).toMatchObject({
      content: [
        { tool_use_id: "l1", is_error: false, content: "red only" },
        { tool_use_id: "a", is_error: false }
      ]
    });
  });

  test("stops running lookups past the limit and asks for the answer", async () => {
    const lookup = { name: "get_palette", description: "", schema: z.object({}), run: vi.fn(async () => "ok") };
    const use = (id: string): TAnthropicContentBlock => ({ type: "tool_use", id, name: lookup.name, input: {} });
    const sendMessage = mockSend()
      .mockResolvedValueOnce(reply([use("l1")]))
      .mockResolvedValueOnce(reply([use("l2")]))
      .mockResolvedValueOnce(reply([answer("a", { color: "red" })]));

    const result = await runAiStructuredOutput({
      sendMessage,
      describeError: () => "",
      model: "claude-test",
      system: "",
      prompt: "",
      tool,
      lookups: [lookup],
      limits: { maxRounds: 3, maxLookups: 1, maxTokens: 100 }
    });

    expect(result.data).toEqual({ color: "red" });
    expect(lookup.run).toHaveBeenCalledTimes(1);
    expect(lastMessage(sendMessage, 2)).toMatchObject({
      content: [
        { tool_use_id: "l2", is_error: true, content: "Lookup limit reached. Answer now by calling set_color." }
      ]
    });
  });
});

describe("toAiToolInputSchema", () => {
  test("should convert a zod object to an inline JSON schema without $schema", () => {
    // Setup
    const Shared = z.string().min(1);
    const schema = z.object({ key: Shared, other: Shared.optional(), count: z.number().int() });

    // Action
    const jsonSchema = toAiToolInputSchema(schema);

    // Assert
    expect(jsonSchema.$schema).toBeUndefined();
    expect(jsonSchema).toMatchObject({
      type: "object",
      properties: {
        key: { type: "string", minLength: 1 },
        other: { type: "string", minLength: 1 },
        count: { type: "integer" }
      },
      required: ["key", "count"]
    });
    expect(JSON.stringify(jsonSchema)).not.toContain("$ref");
  });
});
