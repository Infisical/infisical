import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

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

// The JSON schema Anthropic expects for a tool's input.
export const toAiToolInputSchema = (schema: z.AnyZodObject) => {
  const jsonSchema = zodToJsonSchema(schema, { target: "jsonSchema7", $refStrategy: "none" }) as Record<
    string,
    unknown
  >;
  delete jsonSchema.$schema;
  return jsonSchema;
};
