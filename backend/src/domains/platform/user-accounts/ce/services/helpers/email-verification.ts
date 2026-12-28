import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";

import { TokenType } from "../../models/one-time-token";
import { TOneTimeTokenService } from "../one-time-tokens/service";

type TMail = Parameters<TDomainMailer["sendMail"]>[0];

// Issues the code that confirms an account's address (with `aliasId`, the provider sign-in's) and mails it through
// `send`, which decides what a failed send means for the caller.
export const mailVerificationCode = async (
  oneTimeTokenService: TOneTimeTokenService,
  { userId, aliasId, email }: { userId: string; aliasId?: string; email: string },
  send: (mail: TMail) => Promise<unknown>
): Promise<void> => {
  const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_VERIFICATION, userId, aliasId });
  await send({
    template: SmtpTemplates.EmailVerification,
    subjectLine: `Infisical confirmation code: ${code}`,
    recipients: [email],
    substitutions: { code }
  });
};
