import { Alert } from "@infisical/cipher/ui/alert";
import { isAxiosError } from "axios";

import { DynamicSecretOAuthLeaseError } from "@app/hooks/api/dynamicSecretOAuthConnection/types";

export type OAuthConnectPrompt =
  | { reason: "connect" }
  | { reason: "reauthorize"; message?: string };

export const oauthConnectPromptOf = (error: unknown): OAuthConnectPrompt | undefined => {
  if (!isAxiosError<{ error?: unknown; details?: { reason?: unknown } }>(error)) return undefined;
  const { error: code, details } = error.response?.data ?? {};
  if (code === DynamicSecretOAuthLeaseError.ConnectionRequired) return { reason: "connect" };
  if (code === DynamicSecretOAuthLeaseError.ReauthorizationRequired)
    return {
      reason: "reauthorize",
      message: typeof details?.reason === "string" ? details.reason : undefined
    };
  return undefined;
};

export function DynamicSecretOAuthConnect({
  prompt,
  name
}: {
  prompt: OAuthConnectPrompt;
  name: string;
}) {
  if (prompt.reason === "reauthorize")
    return (
      <Alert tone="warn" title="Your connection needs to be renewed">
        {prompt.message ? `${prompt.message} ` : ""}Connect your account to {name} again to create
        new leases.
      </Alert>
    );
  return (
    <Alert tone="info" title="Connect your account">
      Connect your account to {name} to get tokens that act as you. You approve access at the
      provider once, then return to Infisical.
    </Alert>
  );
}
