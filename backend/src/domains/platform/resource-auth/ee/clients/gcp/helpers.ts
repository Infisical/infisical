// signJwt accepts a payload with no `exp`, which would make the proof replayable forever.
const MAX_IAM_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;

export enum IamTokenLifetimeProblem {
  MissingExpiry = "missing_expiry",
  Expired = "expired",
  LifetimeTooLong = "lifetime_too_long"
}

export const assertIamTokenLifetime = (
  payload: { exp?: number } | null,
  nowSeconds: number
): IamTokenLifetimeProblem | null => {
  if (!payload?.exp) return IamTokenLifetimeProblem.MissingExpiry;
  if (payload.exp <= nowSeconds) return IamTokenLifetimeProblem.Expired;
  if (payload.exp - nowSeconds > MAX_IAM_TOKEN_LIFETIME_SECONDS) return IamTokenLifetimeProblem.LifetimeTooLong;
  return null;
};
