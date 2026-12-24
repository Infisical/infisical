import type { RotationViews } from "./fields";
import type { SecretRotation } from "./schemas";
import { accountRotationViews } from "./types/accounts";
import { cloudRotationViews } from "./types/cloud";
import { gitLabRotationViews } from "./types/gitlab";
import { terraformViews } from "./types/terraform";
import { providerRotationViews } from "./types/providers";
import { sqlRotationViews } from "./types/sql";

export const ROTATION_VIEWS: Record<SecretRotation, RotationViews> = {
  ...sqlRotationViews,
  ...providerRotationViews,
  ...cloudRotationViews,
  ...accountRotationViews,
  ...terraformViews,
  ...gitLabRotationViews
};
