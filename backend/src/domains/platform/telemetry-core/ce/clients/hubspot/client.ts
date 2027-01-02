import { request } from "@app/lib/config/request";

import type { THubSpotClient, THubSpotSignUp } from "../../services/dependencies";

export class HubSpotClient implements THubSpotClient {
  constructor(private readonly config: { portalId: string; signupFormId: string; siteUrl?: string }) {}

  async submitSignUp({ email, signupMethod, firstName, lastName, hubspotUtk }: THubSpotSignUp): Promise<void> {
    const { portalId, signupFormId, siteUrl } = this.config;
    await request.post(
      `https://api.hsforms.com/submissions/v3/integration/submit/${portalId}/${signupFormId}`,
      {
        fields: [
          { name: "email", value: email },
          { name: "signup_method", value: signupMethod },
          ...(firstName ? [{ name: "firstname", value: firstName }] : []),
          ...(lastName ? [{ name: "lastname", value: lastName }] : [])
        ],
        context: {
          pageUri: `${siteUrl || "https://app.infisical.com"}/signup`,
          pageName: "App Signup",
          // HubSpot's tracking cookie, which ties the sign-up to the browsing session it came from.
          ...(hubspotUtk ? { hutk: hubspotUtk } : {})
        }
      },
      { headers: { "Content-Type": "application/json" } }
    );
  }
}
