import { z } from "zod";

import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";
import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";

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
