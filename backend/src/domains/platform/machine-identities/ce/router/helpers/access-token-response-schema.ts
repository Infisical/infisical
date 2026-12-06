import { z } from "zod";

// The body of every route that issues an identity access token. A new object per call, so each route's schema stays
// inline in the OpenAPI spec.
export const accessTokenResponseSchema = () =>
  z.object({
    accessToken: z.string(),
    expiresIn: z.coerce.number(),
    accessTokenMaxTTL: z.coerce.number(),
    tokenType: z.literal("Bearer")
  });
