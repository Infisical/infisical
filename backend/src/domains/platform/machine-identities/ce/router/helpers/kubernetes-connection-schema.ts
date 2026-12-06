import { z } from "zod";

import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";

import { TKubernetesConnectionFields, validateKubernetesConnectionFields } from "../../models/kubernetes-auth";

export const kubernetesHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (val) => {
      if (!val) return true;

      return characterValidator([
        CharacterType.Alphabets,
        CharacterType.Numbers,
        CharacterType.Colon,
        CharacterType.Period,
        CharacterType.ForwardSlash,
        CharacterType.Hyphen
      ])(val);
    },
    {
      message: "Kubernetes host must only contain alphabets, numbers, colons, periods, hyphen, and forward slashes."
    }
  );

export const superRefineKubernetesConnectionFields = (fields: TKubernetesConnectionFields, ctx: z.RefinementCtx) => {
  validateKubernetesConnectionFields(fields).forEach((issue) => {
    ctx.addIssue({ path: [issue.path], code: z.ZodIssueCode.custom, message: issue.message });
  });
};
