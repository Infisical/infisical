import { crypto } from "@app/lib/crypto";

// `signature` is the hex HMAC of the request body, without the header's "sha256=" prefix.
export const isBitbucketWebhookSignatureValid = ({
  webhookSecret,
  body,
  signature
}: {
  webhookSecret: string;
  body: string;
  signature: string;
}): boolean => {
  const expected = Buffer.from(
    crypto.nativeCrypto.createHmac("sha256", webhookSecret).update(body).digest("hex"),
    "hex"
  );
  const received = Buffer.from(signature, "hex");

  return expected.byteLength === received.byteLength && crypto.nativeCrypto.timingSafeEqual(expected, received);
};
