// Package handler exposes a user's second factors and step-up MFA sessions over HTTP.
// Spec: backend/src/domains/platform/user-accounts/ce/router/mfa-router.ts.
package handler

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/service"
	userhandler "github.com/infisical/api/internal/domain/platform/useraccount/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Cookies says how the session cookies of a completed sign-in are written.
type Cookies struct {
	Secure  bool
	IsCloud bool
}

type Handler struct {
	svc     *service.Service
	logger  *slog.Logger
	siteURL string
	cookies Cookies
}

func New(svc *service.Service, logger *slog.Logger, siteURL string, cookies Cookies) *Handler {
	return &Handler{svc: svc, logger: logger, siteURL: siteURL, cookies: cookies}
}

const methodEnum = "email,totp,webauthn"

type (
	unlockReq struct {
		UserID string `path:"userId"`
		Token  string `query:"token" validate:"required"`
	}
	redirect struct{ location string }

	sessionQuery struct {
		MfaSessionID *string `query:"mfaSessionId"`
	}
	optionalSessionBody struct {
		Body *struct {
			MfaSessionID *string `json:"mfaSessionId"`
		}
	}
	totpConfigRes struct {
		IsVerified bool `json:"isVerified"`
	}
	otpURLRes struct {
		OtpURL string `json:"otpUrl"`
	}
	verifyTotpReq struct {
		Body struct {
			Totp string `json:"totp" validate:"required"`
		}
	}
	successRes struct {
		Success bool `json:"success"`
	}
	recoveryCodesRes struct {
		RecoveryCodes []string `json:"recoveryCodes"`
	}
	credentialIDReq struct {
		ID           string  `path:"id"`
		MfaSessionID *string `query:"mfaSessionId"`
	}

	updateMethodReq struct {
		Body struct {
			SelectedMfaMethod string  `json:"selectedMfaMethod" validate:"required" enum:"email,totp,webauthn"`
			MfaSessionID      *string `json:"mfaSessionId"`
		}
	}
	userRes struct {
		User userhandler.SanitizedUser `json:"user"`
	}
	enrollReq struct {
		Body struct {
			Method string  `json:"method" validate:"required" enum:"totp,webauthn"`
			Totp   *string `json:"totp"`
		}
	}
	enrollRes struct {
		ActivationMfaSessionID string `json:"activationMfaSessionId"`
	}
	activateReq struct {
		Body struct {
			SelectedMfaMethod *string `json:"selectedMfaMethod" enum:"email,totp,webauthn"`
			MfaSessionID      *string `json:"mfaSessionId"`
		}
	}
	activateRes struct {
		User          userhandler.SanitizedUser `json:"user"`
		RecoveryCodes []string                  `json:"recoveryCodes"`
	}

	verifySessionReq struct {
		MfaSessionID string `path:"mfaSessionId"`
		Body         struct {
			MfaToken  string `json:"mfaToken" validate:"required"`
			MfaMethod string `json:"mfaMethod" validate:"required" enum:"email,totp,webauthn"`
		}
	}
	verifySessionRes struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	sessionStatusReq struct {
		MfaSessionID string `path:"mfaSessionId"`
	}
	sessionStatusRes struct {
		Status    string `json:"status"`
		MfaMethod string `json:"mfaMethod"`
	}
)

func (r redirect) Respond(w http.ResponseWriter, req *http.Request) error {
	w.Header().Set("Location", r.location)
	w.WriteHeader(http.StatusFound)
	return nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func parseMethod(raw string) (models.Method, error) {
	switch m := models.Method(raw); m {
	case models.MethodEmail, models.MethodTOTP, models.MethodWebAuthn:
		return m, nil
	}
	return "", errutil.Invalid("Invalid enum value. Expected 'email' | 'totp' | 'webauthn', received '"+raw+"'", "selectedMfaMethod")
}

// userSession is the signed-in user; step-up proofs are bound to its login session.
func userSession(ctx context.Context, refusal string) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if actor.AuthMode != auth.AuthModeJWT {
		return nil, errutil.Unauthorized("%s", refusal)
	}
	return actor, nil
}

const userSessionRequired = "This action requires a user session"

func orgOf(actor *auth.Identity) string {
	if actor.OrgID == [16]byte{} {
		return ""
	}
	return actor.OrgID.String()
}

func (h *Handler) stepUp(ctx context.Context, actor *auth.Identity, mfaSessionID *string, message string, exclude models.Method) error {
	return h.svc.EnsureStepUp(ctx, service.StepUpRequest{
		UserID: actor.ActorID.String(), OrgID: orgOf(actor), TokenVersionID: actor.TokenVersionID.String(),
		Resource: models.ResourceMfaManagement, MfaSessionID: deref(mfaSessionID), Message: message, ExcludeMethod: exclude,
	})
}

func (h *Handler) enrollmentStepUp(ctx context.Context, actor *auth.Identity) error {
	return h.svc.EnsureFactorEnrollmentStepUp(ctx, actor.ActorID.String(), actor.TokenVersionID.String(), "")
}

func passkeysNotImplemented() error {
	return errutil.NotImplemented("Passkeys (WebAuthn) are not implemented yet")
}
