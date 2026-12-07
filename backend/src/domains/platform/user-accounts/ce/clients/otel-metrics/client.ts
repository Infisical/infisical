import {
  EmailDispatchAddressForm,
  EmailDispatchDimension,
  emailDispatchDistinctCounter,
  EmailDispatchMailboxProvider,
  EmailDispatchOutcome,
  EmailDispatchPurpose as EmailDispatchMetricPurpose,
  emailDispatchRequestCounter
} from "@app/lib/telemetry/metrics";
import { isAliasedEmail, normalizeEmail } from "@app/lib/validator";

import { EmailDispatchPurpose } from "../../models/email-dispatch";
import { TEmailDispatchMetrics, TEmailDispatchOutcome } from "../../services/dependencies";

const PURPOSES: Record<EmailDispatchPurpose, EmailDispatchMetricPurpose> = {
  [EmailDispatchPurpose.Signup]: EmailDispatchMetricPurpose.SIGNUP,
  [EmailDispatchPurpose.AccountRecovery]: EmailDispatchMetricPurpose.ACCOUNT_RECOVERY
};

const OUTCOMES: Record<TEmailDispatchOutcome, EmailDispatchOutcome> = {
  sent: EmailDispatchOutcome.SENT,
  "no-recipient": EmailDispatchOutcome.NO_RECIPIENT,
  "mailbox-capped": EmailDispatchOutcome.MAILBOX_CAPPED,
  "captcha-rejected": EmailDispatchOutcome.CAPTCHA_REJECTED,
  "existing-account": EmailDispatchOutcome.EXISTING_ACCOUNT
};

export class OtelEmailDispatchMetrics implements TEmailDispatchMetrics {
  // eslint-disable-next-line class-methods-use-this
  recordRequest({
    purpose,
    email,
    outcome
  }: {
    purpose: EmailDispatchPurpose;
    email: string;
    outcome: TEmailDispatchOutcome;
  }): void {
    emailDispatchRequestCounter.add(1, {
      "email_dispatch.purpose": PURPOSES[purpose],
      "email_dispatch.mailbox_provider": normalizeEmail(email).endsWith("@gmail.com")
        ? EmailDispatchMailboxProvider.GOOGLE
        : EmailDispatchMailboxProvider.OTHER,
      "email_dispatch.address_form": isAliasedEmail(email)
        ? EmailDispatchAddressForm.ALIASED
        : EmailDispatchAddressForm.CANONICAL,
      "email_dispatch.outcome": OUTCOMES[outcome]
    });
  }

  // eslint-disable-next-line class-methods-use-this
  recordDistinct({ purpose, dimension }: { purpose: EmailDispatchPurpose; dimension: "source" | "mailbox" }): void {
    emailDispatchDistinctCounter.add(1, {
      "email_dispatch.purpose": PURPOSES[purpose],
      "email_dispatch.dimension":
        dimension === "source" ? EmailDispatchDimension.SOURCE : EmailDispatchDimension.MAILBOX
    });
  }
}
