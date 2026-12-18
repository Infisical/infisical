import { describe, expect, test } from "vitest";

import { chunkByCount, chunkSecretsByRequestSize } from "@app/helpers/parseNestedJson";

describe("chunkByCount", () => {
  test("keeps the whole batch in one request when there is no limit", () => {
    expect(chunkByCount([1, 2, 3], null)).toEqual([[1, 2, 3]]);
    expect(chunkByCount([1, 2, 3])).toEqual([[1, 2, 3]]);
  });

  test("sends nothing for an empty batch", () => {
    expect(chunkByCount([], null)).toEqual([]);
    expect(chunkByCount([], 2)).toEqual([]);
  });

  test("splits the batch into requests of at most the limit", () => {
    expect(chunkByCount([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkByCount([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4]
    ]);
  });
});

describe("chunkSecretsByRequestSize", () => {
  const envelope = { projectId: "project", environment: "dev", secretPath: "/" };
  const secrets = Array.from({ length: 5 }, (_, i) => ({
    secretKey: `KEY_${i}`,
    secretValue: "v"
  }));

  test("keeps every secret in one request when it fits and there is no limit", () => {
    const { chunks, oversized } = chunkSecretsByRequestSize(envelope, secrets, 1024 * 1024);
    expect(chunks).toEqual([secrets]);
    expect(oversized).toEqual([]);
  });

  test("starts a new request once one holds the limit", () => {
    const { chunks } = chunkSecretsByRequestSize(envelope, secrets, 1024 * 1024, 2);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2, 2, 1]);
    expect(chunks.flat()).toEqual(secrets);
  });

  test("splits by size before the limit is reached", () => {
    const oneSecretRequest = new TextEncoder().encode(
      JSON.stringify({ ...envelope, secrets: [secrets[0]] })
    ).length;
    const { chunks } = chunkSecretsByRequestSize(envelope, secrets, oneSecretRequest, 3);
    expect(chunks.map((chunk) => chunk.length)).toEqual([1, 1, 1, 1, 1]);
  });
});
