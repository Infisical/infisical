import { crypto } from "@app/lib/crypto";

import { isBitbucketWebhookSignatureValid } from "./bitbucket-webhook-signature";

const BODY = '{"push":{}}';
const sign = (secret: string) => crypto.nativeCrypto.createHmac("sha256", secret).update(BODY).digest("hex");

describe("isBitbucketWebhookSignatureValid", () => {
  test("should accept a body signed with the hook's secret", () => {
    expect(isBitbucketWebhookSignatureValid({ webhookSecret: "secret", body: BODY, signature: sign("secret") })).toBe(
      true
    );
  });

  test.each([
    { reason: "another secret signed it", body: BODY, signature: sign("other") },
    { reason: "the body changed", body: `${BODY} `, signature: sign("secret") },
    { reason: "it isn't a full digest", body: BODY, signature: sign("secret").slice(0, 10) },
    { reason: "it isn't hex", body: BODY, signature: "not-hex" }
  ])("should refuse a signature when $reason", ({ body, signature }) => {
    expect(isBitbucketWebhookSignatureValid({ webhookSecret: "secret", body, signature })).toBe(false);
  });
});
