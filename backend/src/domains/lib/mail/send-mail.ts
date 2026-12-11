import { logger } from "@app/lib/logger";
import type { TSmtpSendMail } from "@app/services/smtp/smtp-service";

import { ExternalSystemError } from "../errors";
import type { TDomainMailer } from "./mail";

// For a mail the caller waits on, such as a code the user must type: a failed send is an error the user can read, never
// a silent success. A cloud user is not shown the SMTP details.
export const sendMailOrThrow = async (
  mailer: TDomainMailer,
  mail: TSmtpSendMail,
  { isCloud }: { isCloud: boolean }
) => {
  try {
    await mailer.sendMail(mail);
  } catch (error) {
    logger.error(error, `Failed to send ${mail.template} email`);
    throw new ExternalSystemError({
      message: isCloud
        ? "We could not send you an email. Please try again later."
        : "Failed to send email. This is likely due to a misconfigured SMTP server. Please check your SMTP settings and try again.",
      name: "SmtpError"
    });
  }
};
