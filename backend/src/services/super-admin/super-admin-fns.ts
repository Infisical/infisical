import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { ForbiddenRequestError } from "@app/lib/errors";

import { SuperAdminErrorCode } from "./super-admin-types";

export const assertInstanceSetupToken = (providedToken?: string) => {
  const expectedToken = getConfig().INSTANCE_SETUP_TOKEN;
  if (!expectedToken) return;

  const sha256 = (value: string) => crypto.nativeCrypto.createHash("sha256").update(value).digest();
  const isValid =
    !!providedToken && crypto.nativeCrypto.timingSafeEqual(sha256(expectedToken), sha256(providedToken.trim()));

  if (!isValid) {
    throw new ForbiddenRequestError({
      name: SuperAdminErrorCode.InvalidSetupToken,
      message: "The setup token is missing or incorrect."
    });
  }
};
