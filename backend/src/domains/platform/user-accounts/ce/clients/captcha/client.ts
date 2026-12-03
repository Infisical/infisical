import { ExternalSystemError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { TCaptchaClient } from "../../services/dependencies";

const HCAPTCHA_VERIFY_URL = "https://api.hcaptcha.com/siteverify";

export class CaptchaClient implements TCaptchaClient {
  constructor(private readonly secret: string | undefined) {}

  async verify(token: string): Promise<boolean> {
    try {
      const response = await request.postForm<{ success: boolean }>(HCAPTCHA_VERIFY_URL, {
        response: token,
        secret: this.secret
      });
      return Boolean(response.data.success);
    } catch (error) {
      throw new ExternalSystemError({
        message: "Captcha verification is unavailable right now. Please try again.",
        name: "CaptchaUnavailable",
        cause: error
      });
    }
  }
}
