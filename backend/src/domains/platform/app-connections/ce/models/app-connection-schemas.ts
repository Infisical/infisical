import { z } from "zod";

import { AppConnectionCredentialRotationStatus } from "./credential-rotation/app-connection-credential-rotation-enums";

// A connection as the services and the API see it: the stored fields without the ciphertext, plus its rotation.
export const BaseAppConnectionSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable().optional(),
  version: z.number().default(1),
  orgId: z.string().uuid(),
  createdAt: z.date(),
  updatedAt: z.date(),
  isPlatformManagedCredentials: z.boolean().default(false).nullable().optional(),
  gatewayId: z.string().uuid().nullable().optional(),
  projectId: z.string().nullable().optional(),
  isAutoRotationEnabled: z.boolean().default(false),
  gatewayPoolId: z.string().uuid().nullable().optional(),
  rotation: z
    .object({
      lastRotationMessage: z.string().optional().nullable().describe("The message from the last rotation attempt."),
      rotationInterval: z.number().describe("The interval in days between credential rotations."),
      nextRotationAt: z.date().nullable().optional().describe("The next scheduled rotation time."),
      rotationStatus: z
        .nativeEnum(AppConnectionCredentialRotationStatus)
        .describe("The status of the last rotation attempt."),
      rotateAtUtc: z
        .object({
          hours: z.number().describe("The hour (0-23) at which to rotate."),
          minutes: z.number().describe("The minute (0-59) at which to rotate.")
        })
        .describe("The UTC time of day at which rotation should occur.")
    })
    .optional()
    .describe("The credential rotation configuration, if configured."),

  credentialsHash: z.string().optional(),
  project: z
    .object({
      name: z.string(),
      id: z.string(),
      type: z.string(),
      slug: z.string()
    })
    .nullish()
});
