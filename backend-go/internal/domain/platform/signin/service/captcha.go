package service

import (
	"context"

	"github.com/infisical/api/internal/platform/errutil"
)

const failedAttemptsBeforeCaptcha = 10

// CaptchaVerifier asks the captcha provider whether a solved token is genuine.
type CaptchaVerifier interface {
	Verify(ctx context.Context, token string) (bool, error)
}

// Captcha guards sign-in against password guessing. It is off unless the instance configures
// CAPTCHA_SECRET.
type Captcha struct {
	Verifier CaptchaVerifier
	Secret   string
	SiteKey  string
}

// VerifyLogin requires a captcha once a sign-in has enough failed password attempts.
func (c *Captcha) VerifyLogin(ctx context.Context, failedPasswordAttempts int, captchaToken string) error {
	if failedPasswordAttempts < failedAttemptsBeforeCaptcha || c.Secret == "" {
		return nil
	}
	if captchaToken == "" {
		return errutil.BadRequest("Accomplish the required captcha by logging in via Web").WithName("Captcha Required")
	}
	return c.assertAccepted(ctx, captchaToken)
}

// VerifyPublicEmail is for the unauthenticated endpoints that mail a caller-chosen address: every
// request has to solve one.
func (c *Captcha) VerifyPublicEmail(ctx context.Context, captchaToken string) error {
	if c.Secret == "" || c.SiteKey == "" {
		return nil
	}
	if captchaToken == "" {
		return errutil.BadRequest("Complete the captcha to continue").WithName("Captcha Required")
	}
	return c.assertAccepted(ctx, captchaToken)
}

func (c *Captcha) assertAccepted(ctx context.Context, captchaToken string) error {
	accepted, err := c.Verifier.Verify(ctx, captchaToken)
	if err != nil {
		return errutil.InternalServer("Captcha verification is unavailable right now. Please try again.").
			WithName("CaptchaUnavailable").WithErrf("verify captcha: %w", err)
	}
	if !accepted {
		return errutil.BadRequest("Captcha verification failed. Please try again.").WithName("Invalid Captcha")
	}
	return nil
}
