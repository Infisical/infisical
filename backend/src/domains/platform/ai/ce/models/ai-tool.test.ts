import { z } from "zod";

import { toAiToolInputSchema } from "./ai-tool";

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
