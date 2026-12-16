import { describe, expect, test } from "vitest";

import { identityMetadataInputSchema, identityMetadataResponseSchema } from "./identity-metadata-schema";

describe("identityMetadataInputSchema", () => {
  test("should accept a key and value at the column widths, measured after trimming", () => {
    // Setup
    const input = { key: ` ${"k".repeat(255)} `, value: ` ${"v".repeat(1020)} ` };

    // Action
    const parsed = identityMetadataInputSchema.safeParse(input);

    // Assert
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ key: "k".repeat(255), value: "v".repeat(1020) });
  });

  test("should count characters as Postgres does, so emoji that fit the column are accepted", () => {
    // Setup
    const input = { key: "😀".repeat(255), value: "😀".repeat(1020) };

    // Action
    const parsed = identityMetadataInputSchema.safeParse(input);

    // Assert
    expect(input.value.length).toBe(2040);
    expect(parsed.success).toBe(true);
  });

  test("should refuse a key or value longer than its column", () => {
    // Setup
    const longKey = { key: "k".repeat(256), value: "v" };
    const longValue = { key: "k", value: "😀".repeat(1021) };

    // Action
    const keyResult = identityMetadataInputSchema.safeParse(longKey);
    const valueResult = identityMetadataInputSchema.safeParse(longValue);

    // Assert
    expect(keyResult.error?.issues[0].message).toBe("Metadata key cannot exceed 255 characters");
    expect(valueResult.error?.issues[0].message).toBe("Metadata value cannot exceed 1020 characters");
  });
});

describe("identityMetadataResponseSchema", () => {
  test("should read back stored metadata whatever its length", () => {
    // Setup
    const stored = { key: "k".repeat(300), value: "v".repeat(5000) };

    // Action
    const parsed = identityMetadataResponseSchema.safeParse(stored);

    // Assert
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(stored);
  });
});
