import { z } from "zod";

import { ms } from "@app/lib/ms";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";
import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";

const MIN_DYNAMIC_SECRET_TTL_MS = ms("1m");
const MAX_DYNAMIC_SECRET_TTL_MS = ms("10y");

// ms() returns undefined instead of throwing for a string it cannot parse, such as "1mo".
export const validateDynamicSecretTtl = (ttl: string, ctx: z.RefinementCtx) => {
  // ms() throws on an empty string
  const ttlMs = ttl ? ms(ttl) : undefined;
  if (typeof ttlMs !== "number") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "TTL must be a valid duration, such as 30m, 8h or 7d" });
    return;
  }
  if (ttlMs < MIN_DYNAMIC_SECRET_TTL_MS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "TTL must be greater than 1min" });
  }
  if (ttlMs > MAX_DYNAMIC_SECRET_TTL_MS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "TTL must be less than 10 years" });
  }
};

const validateUsernameTemplateCharacters = characterValidator([
  CharacterType.AlphaNumeric,
  CharacterType.Underscore,
  CharacterType.Hyphen,
  CharacterType.OpenBrace,
  CharacterType.CloseBrace,
  CharacterType.CloseBracket,
  CharacterType.OpenBracket,
  CharacterType.Fullstop,
  CharacterType.SingleQuote,
  CharacterType.Spaces,
  CharacterType.Pipe,
  CharacterType.OpenParen,
  CharacterType.CloseParen,
  CharacterType.DoubleQuote
]);

export const DynamicSecretUsernameTemplateSchema = z
  .string()
  .trim()
  .max(255)
  .refine((el) => validateUsernameTemplateCharacters(el))
  .refine((el) =>
    isValidHandleBarTemplate(el, {
      allowedExpressions: (val) =>
        ["randomUsername", "unixTimestamp", "identity.name", "dynamicSecret.name", "dynamicSecret.type"].includes(val)
    })
  );
