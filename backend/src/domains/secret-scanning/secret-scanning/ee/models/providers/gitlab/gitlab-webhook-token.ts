import { crypto } from "@app/lib/crypto";

export const isGitLabWebhookTokenValid = ({ storedToken, token }: { storedToken: string; token: string }): boolean => {
  const stored = Buffer.from(storedToken, "utf8");
  const received = Buffer.from(token, "utf8");

  return stored.length === received.length && crypto.nativeCrypto.timingSafeEqual(stored, received);
};
