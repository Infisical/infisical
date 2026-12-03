import { AuthMethod } from "@app/lib/auth/actor-types";

export type TOauthLoginDTO = {
  email: string;
  firstName: string;
  lastName?: string;
  authMethod: AuthMethod;
  callbackPort?: number;
  orgSlug?: string;
  providerUserId: string;
  // whether the OAuth provider itself guarantees the email is verified (Google email_verified,
  // GitHub verified email, GitLab confirmed_at) — when true we skip our own email verification
  isEmailVerifiedByProvider: boolean;
  ip: string;
  userAgent: string;
};
