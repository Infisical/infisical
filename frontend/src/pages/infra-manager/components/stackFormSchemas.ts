import { z } from "zod";

import {
  getInfraStackNameError,
  getInfraWorkingDirectoryError,
  InfraTriggerMode
} from "@app/hooks/api/infraManager";

export const stackDetailsSchema = z.object({
  name: z
    .string()
    .trim()
    .superRefine((name, ctx) => {
      const message = getInfraStackNameError(name);
      if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }),
  description: z.string().trim().max(512, "Use 512 characters or fewer")
});

export type TStackDetailsForm = z.infer<typeof stackDetailsSchema>;

export const stackSourceSchema = z
  .object({
    workingDirectory: z
      .string()
      .trim()
      .superRefine((workingDirectory, ctx) => {
        const message = getInfraWorkingDirectoryError(workingDirectory);
        if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      }),
    branch: z.string(),
    triggerMode: z.nativeEnum(InfraTriggerMode),
    triggerPaths: z.string().array()
  })
  .superRefine(({ triggerMode, triggerPaths }, ctx) => {
    if (triggerMode === InfraTriggerMode.Paths && triggerPaths.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["triggerPaths"],
        message: "Add at least one path"
      });
    }
  });

export type TStackSourceForm = z.infer<typeof stackSourceSchema>;
