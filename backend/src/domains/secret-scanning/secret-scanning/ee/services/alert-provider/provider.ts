import { z } from "zod";

import type { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import { SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type { TAlertScan } from "../dependencies";

export const ScanAlertConditionSchema = z
  .object({
    scanTriggers: z
      .array(z.nativeEnum(SecretScanningScanTrigger))
      .min(1, "scanTriggers must list at least one trigger. To cover them all, leave scanTriggers out.")
      .refine(
        (triggers) => new Set(triggers).size === triggers.length,
        "scanTriggers lists the same trigger more than once"
      )
      .optional()
  })
  .strict()
  .nullish();

export type TScanAlertTarget = TAlertScan &
  (
    | { event: SecretScanningAlertEvent.SecretsDetected; unresolvedFindings: number }
    | { event: SecretScanningAlertEvent.ScanFailed; errorMessage: string }
  );
