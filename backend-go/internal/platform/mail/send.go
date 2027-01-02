package mail

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/platform/errutil"
)

// SendOrFail sends a message for a request that cannot succeed without it, and turns any failure
// into the SmtpError the TS backend answers with (sendMailOrThrow). The cause is only logged.
//
//nolint:gocritic // Message is passed by value, as in Mailer.SendMail
func SendOrFail(ctx context.Context, logger *slog.Logger, mailer Mailer, message Message, isCloud bool) error {
	_, err := mailer.SendMail(ctx, message)
	if err == nil {
		return nil
	}
	logger.ErrorContext(ctx, "Failed to send "+string(message.Template)+" email", slog.Any("error", err))
	text := "Failed to send email. This is likely due to a misconfigured SMTP server. Please check your SMTP settings and try again."
	if isCloud {
		text = "We could not send you an email. Please try again later."
	}
	return errutil.InternalServer("%s", text).WithName("SmtpError").WithShownMessage().WithErr(err)
}
