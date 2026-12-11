// What a provider sign-in ends in, and so what the route handler does
export enum ProviderAuthResult {
  // User is fully authenticated — set refresh cookie and redirect to app
  SESSION = "session",
  // User account is incomplete (new user or unverified alias) — issue signup token
  SIGNUP_REQUIRED = "signup_required"
}

export type TProviderAuthCallback =
  | {
      result: ProviderAuthResult.SIGNUP_REQUIRED;
      signupToken: string;
      callbackPort?: number;
    }
  | {
      result: ProviderAuthResult.SESSION;
      tokens: {
        access: string;
        refresh: string;
      };
      callbackPort?: number;
    };
