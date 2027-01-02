import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import { logger } from "@app/lib/logger";

import type { THubSpotClient, THubSpotSignUp, TLoopsClient, TLoopsSignUp } from "../dependencies";

// Tells the marketing tools about a new user. Never throws, so a failed call can't fail a sign-up.
export type TSignUpMarketingService = {
  recordLoopsSignUp(signUp: TLoopsSignUp): Promise<void>;
  // Only on Infisical Cloud.
  recordHubSpotSignUp(signUp: THubSpotSignUp): Promise<void>;
};

export class SignUpMarketingService implements TSignUpMarketingService {
  // A client is null when it isn't configured.
  constructor(
    private readonly loopsClient: TLoopsClient | null,
    private readonly hubSpotClient: THubSpotClient | null,
    private readonly licenseService: TLicenseService
  ) {}

  async recordLoopsSignUp(signUp: TLoopsSignUp): Promise<void> {
    try {
      await this.loopsClient?.sendSignUp(signUp);
    } catch (error) {
      logger.error(error, "Failed to send the sign-up to Loops");
    }
  }

  async recordHubSpotSignUp(signUp: THubSpotSignUp): Promise<void> {
    if (!this.hubSpotClient || !this.licenseService.getInstanceEntitlements().isCloud()) return;
    try {
      await this.hubSpotClient.submitSignUp(signUp);
    } catch (error) {
      logger.error(error, "Failed to send the sign-up to HubSpot");
    }
  }
}
