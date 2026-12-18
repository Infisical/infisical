import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import {
  TAnthropicContentBlock,
  TAnthropicMessage,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

export const AI_STRUCTURED_OUTPUT_LIMITS = {
  maxRounds: 3,
  maxLookups: 3,
  // Leaves room for thinking, which some models do before the tool call
  maxTokens: 8192
};

export const toAiToolInputSchema = (schema: z.AnyZodObject) => {
  const jsonSchema = zodToJsonSchema(schema, { target: "jsonSchema7", $refStrategy: "none" }) as Record<
    string,
    unknown
  >;
  delete jsonSchema.$schema;
  return jsonSchema;
};

export type TAiStructuredOutputTool<T extends z.AnyZodObject> = {
  name: string;
  description: string;
  schema: T;
};

// A read-only lookup the model may call before it answers. Its result goes back to the model as is.
export type TAiLookupTool = {
  name: string;
  description: string;
  schema: z.AnyZodObject;
  run: (input: unknown, signal?: AbortSignal) => Promise<string>;
};

export const defineAiLookup = <T extends z.AnyZodObject>(lookup: {
  name: string;
  description: string;
  schema: T;
  run: (input: z.infer<T>, signal?: AbortSignal) => Promise<string>;
}): TAiLookupTool => ({ ...lookup, run: (input, signal) => lookup.run(input as z.infer<T>, signal) });

export type TAiStructuredOutputResult<T> = { data: T; error: null } | { data: null; error: string };

// The answer comes through a tool call because models with extended thinking reject a forced tool_choice. A reply
// without the call gets a nudge, and an invalid call gets its validation errors back to fix.
export const runAiStructuredOutput = async <T extends z.AnyZodObject>({
  sendMessage,
  describeError,
  model,
  system,
  prompt,
  tool,
  lookups = [],
  signal,
  limits = AI_STRUCTURED_OUTPUT_LIMITS
}: {
  sendMessage: (body: TAnthropicMessageRequest) => Promise<TAnthropicMessageResponse>;
  describeError: (error: unknown) => string;
  model: string;
  system: string;
  prompt: string;
  tool: TAiStructuredOutputTool<T>;
  lookups?: TAiLookupTool[];
  signal?: AbortSignal;
  limits?: typeof AI_STRUCTURED_OUTPUT_LIMITS;
}): Promise<TAiStructuredOutputResult<z.infer<T>>> => {
  const modelTools = [tool, ...lookups].map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: toAiToolInputSchema(t.schema)
  }));
  const messages: TAnthropicMessage[] = [{ role: "user", content: prompt }];
  const maxRounds = limits.maxRounds + (lookups.length ? limits.maxLookups : 0);
  let lookupsUsed = 0;

  const runLookup = async (use: Extract<TAnthropicContentBlock, { type: "tool_use" }>, lookup: TAiLookupTool) => {
    if (lookupsUsed >= limits.maxLookups) {
      return { content: `Lookup limit reached. Answer now by calling ${tool.name}.`, isError: true };
    }
    lookupsUsed += 1;
    const parsed = lookup.schema.safeParse(use.input);
    if (!parsed.success) {
      return {
        content: `Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
        isError: true
      };
    }
    try {
      return { content: await lookup.run(parsed.data, signal), isError: false };
    } catch (error) {
      return { content: `The lookup failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  };

  for (let round = 0; round < maxRounds; round += 1) {
    let response: TAnthropicMessageResponse;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await sendMessage({
        model,
        max_tokens: limits.maxTokens,
        // The system prompt and tools don't change between requests, so they're cached together
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages,
        tools: modelTools,
        tool_choice: { type: "auto" }
      });
    } catch (error) {
      return { data: null, error: describeError(error) };
    }

    if (response.stop_reason === "refusal") {
      return { data: null, error: "The AI model declined to answer. Rephrase the question and try again." };
    }
    // A tool call cut off by max_tokens can still parse, missing the fields it never reached
    if (response.stop_reason === "max_tokens") {
      return { data: null, error: "The AI model's answer was cut off. Ask a shorter question and try again." };
    }

    const uses = (response.content ?? []).filter(
      (block): block is Extract<TAnthropicContentBlock, { type: "tool_use" }> => block.type === "tool_use"
    );
    const results = uses.map((use) => ({
      use,
      parsed: use.name === tool.name ? tool.schema.safeParse(use.input) : null
    }));
    const answer = results.find(({ parsed }) => parsed?.success);
    const asksLookup =
      lookupsUsed < limits.maxLookups &&
      round < maxRounds - 1 &&
      results.some(({ use }) => lookups.some((l) => l.name === use.name));
    if (answer?.parsed?.success && !asksLookup) return { data: answer.parsed.data as z.infer<T>, error: null };
    if (!response.content?.length) break;

    if (signal?.aborted) break;
    const toolResults = [];
    for (const { use, parsed } of results) {
      const lookup = lookups.find((l) => l.name === use.name);
      if (lookup) {
        // eslint-disable-next-line no-await-in-loop
        const { content, isError } = await runLookup(use, lookup);
        toolResults.push({ type: "tool_result" as const, tool_use_id: use.id, is_error: isError, content });
      } else if (parsed?.success) {
        toolResults.push({
          type: "tool_result" as const,
          tool_use_id: use.id,
          is_error: false,
          content: `Answer set aside until the lookup results above are read. Call ${tool.name} again.`
        });
      } else {
        toolResults.push({
          type: "tool_result" as const,
          tool_use_id: use.id,
          is_error: true,
          content: parsed
            ? `Invalid answer: ${parsed.error?.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}. Call ${tool.name} again with a corrected answer.`
            : `There is no tool named '${use.name}'. Answer by calling ${tool.name}.`
        });
      }
    }

    messages.push({ role: "assistant", content: response.content });
    messages.push({ role: "user", content: toolResults.length ? toolResults : `Answer by calling ${tool.name}.` });
  }

  return {
    data: null,
    error: "The AI model didn't return a usable answer. Rephrase the question and try again."
  };
};
