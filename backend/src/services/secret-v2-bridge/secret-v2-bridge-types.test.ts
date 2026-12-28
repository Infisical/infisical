import { z } from "zod";

import { limitSecretBatchSize } from "./secret-v2-bridge-types";

const config: { MAX_SECRETS_PER_BATCH_REQUEST?: number } = {};

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

const secrets = (count: number) => Array.from({ length: count }, (_, i) => ({ secretKey: `KEY_${i}` }));
const schema = () => limitSecretBatchSize(z.object({ secretKey: z.string() }).array());

describe("limitSecretBatchSize", () => {
  afterEach(() => {
    delete config.MAX_SECRETS_PER_BATCH_REQUEST;
  });

  test("accepts any number of secrets when no limit is set", () => {
    expect(schema().safeParse(secrets(5000)).success).toBe(true);
  });

  test("accepts a batch at the limit", () => {
    config.MAX_SECRETS_PER_BATCH_REQUEST = 3;
    expect(schema().safeParse(secrets(3)).success).toBe(true);
  });

  test("rejects a batch over the limit with a message that says how to fix it", () => {
    config.MAX_SECRETS_PER_BATCH_REQUEST = 3;
    const result = schema().safeParse(secrets(4));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe(
      "A batch request can include at most 3 secrets. Split the secrets into multiple requests."
    );
  });
});
