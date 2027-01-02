package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/service"
	userhandler "github.com/infisical/api/internal/domain/platform/useraccount/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var jwt = route.Auth(auth.AuthModeJWT)
var jwtNoOrg = route.AuthNoOrg(auth.AuthModeJWT)

// RegisterV1 mounts the factor routes; the caller supplies the /api/v1/user prefix.
func (h *Handler) RegisterV1(r *route.Router) {
	route.Register(r, route.Route[unlockReq, redirect]{
		Method: http.MethodGet, Path: "/{userId}/unlock", OperationID: "unlockUser", RateLimit: route.AuthLimit,
		Handler: func(ctx context.Context, req *unlockReq) (*redirect, error) {
			if err := h.svc.UnlockUser(ctx, req.UserID, req.Token); err != nil {
				h.logger.ErrorContext(ctx, "User unlock failed", "userId", req.UserID, "error", err)
			}
			return &redirect{location: h.siteURL + "/login"}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, totpConfigRes]{
		Method: http.MethodGet, Path: "/me/totp", OperationID: "getUserTotpConfig", RateLimit: route.ReadLimit, Auth: jwt,
		Handler: func(ctx context.Context, _ *route.Empty) (*totpConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			verified, err := h.svc.GetTotpConfig(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &totpConfigRes{IsVerified: verified}, nil
		},
	})

	route.Register(r, route.Route[sessionQuery, route.Empty]{
		Method: http.MethodDelete, Path: "/me/totp", OperationID: "deleteUserTotpConfig", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *sessionQuery) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.AssertFactorRemovable(ctx, actor.ActorID.String(), models.MethodTOTP); err != nil {
				return nil, err
			}
			if actor, err = userSession(ctx, userSessionRequired); err != nil {
				return nil, err
			}
			if err := h.stepUp(ctx, actor, req.MfaSessionID, "MFA verification is required to remove your authenticator app", models.MethodTOTP); err != nil {
				return nil, err
			}
			return &route.Empty{}, h.svc.DeleteTotp(ctx, actor.ActorID.String())
		},
	})

	route.Register(r, route.Route[route.Empty, otpURLRes]{
		Method: http.MethodPost, Path: "/me/totp/register", OperationID: "registerUserTotp", RateLimit: route.WriteLimit, Auth: jwtNoOrg,
		Handler: func(ctx context.Context, _ *route.Empty) (*otpURLRes, error) {
			actor, err := userSession(ctx, userSessionRequired)
			if err != nil {
				return nil, err
			}
			if err := h.enrollmentStepUp(ctx, actor); err != nil {
				return nil, err
			}
			url, err := h.svc.RegisterTotp(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &otpURLRes{OtpURL: url}, nil
		},
	})

	route.Register(r, route.Route[verifyTotpReq, successRes]{
		Method: http.MethodPost, Path: "/me/totp/verify", OperationID: "verifyUserTotpConfig", RateLimit: route.WriteLimit, Auth: jwtNoOrg,
		Handler: func(ctx context.Context, req *verifyTotpReq) (*successRes, error) {
			actor, err := userSession(ctx, userSessionRequired)
			if err != nil {
				return nil, err
			}
			if err := h.enrollmentStepUp(ctx, actor); err != nil {
				return nil, err
			}
			if err := h.svc.VerifyTotpConfig(ctx, actor.ActorID.String(), req.Body.Totp); err != nil {
				return nil, err
			}
			return &successRes{Success: true}, nil
		},
	})

	route.Register(r, route.Route[sessionQuery, recoveryCodesRes]{
		Method: http.MethodGet, Path: "/me/mfa/recovery-codes", OperationID: "getUserMfaRecoveryCodes", RateLimit: route.ReadLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *sessionQuery) (*recoveryCodesRes, error) {
			actor, err := userSession(ctx, userSessionRequired)
			if err != nil {
				return nil, err
			}
			if err := h.stepUp(ctx, actor, req.MfaSessionID, "MFA verification is required to access recovery codes", ""); err != nil {
				return nil, err
			}
			codes, err := h.svc.GetRecoveryCodes(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &recoveryCodesRes{RecoveryCodes: codes}, nil
		},
	})

	route.Register(r, route.Route[optionalSessionBody, recoveryCodesRes]{
		Method: http.MethodPost, Path: "/me/mfa/recovery-codes", OperationID: "regenerateUserMfaRecoveryCodes", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *optionalSessionBody) (*recoveryCodesRes, error) {
			actor, err := userSession(ctx, userSessionRequired)
			if err != nil {
				return nil, err
			}
			var sessionID *string
			if req.Body != nil {
				sessionID = req.Body.MfaSessionID
			}
			if err := h.stepUp(ctx, actor, sessionID, "MFA verification is required to access recovery codes", ""); err != nil {
				return nil, err
			}
			codes, err := h.svc.RegenerateRecoveryCodes(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &recoveryCodesRes{RecoveryCodes: codes}, nil
		},
	})

	h.registerPasskeyRoutes(r)
}

// TODO(port): user-accounts: passkeys need a WebAuthn attestation/assertion verifier
// (@simplewebauthn/server in TS); until then every passkey route answers 501.
func (h *Handler) registerPasskeyRoutes(r *route.Router) {
	notImplemented := func(ctx context.Context, _ *route.Empty) (*route.Empty, error) { return nil, passkeysNotImplemented() }
	for _, rt := range []struct {
		method, path, operationID string
		limit                     route.RateLimit
		auth                      route.AuthSpec
	}{
		{http.MethodGet, "/me/webauthn", "getUserWebAuthnCredentials", route.ReadLimit, jwt},
		{http.MethodPost, "/me/webauthn/register", "generateWebAuthnRegistrationOptions", route.WriteLimit, jwtNoOrg},
		{http.MethodPost, "/me/webauthn/register/verify", "verifyWebAuthnRegistration", route.WriteLimit, jwtNoOrg},
		{http.MethodPost, "/me/webauthn/authenticate", "generateWebAuthnAuthenticationOptions", route.ReadLimit, jwtNoOrg},
		{http.MethodPost, "/me/webauthn/authenticate/verify", "verifyWebAuthnAuthentication", route.WriteLimit, jwtNoOrg},
		{http.MethodPatch, "/me/webauthn/{id}", "updateWebAuthnCredential", route.WriteLimit, jwt},
		{http.MethodDelete, "/me/webauthn/{id}", "deleteWebAuthnCredential", route.WriteLimit, jwt},
	} {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: rt.method, Path: rt.path, OperationID: rt.operationID, RateLimit: rt.limit, Auth: rt.auth, Handler: notImplemented,
		})
	}
}

// RegisterV2 mounts the MFA settings routes; the caller supplies the /api/v2/users prefix.
func (h *Handler) RegisterV2(r *route.Router) {
	route.Register(r, route.Route[updateMethodReq, userRes]{
		Method: http.MethodPatch, Path: "/me/mfa", OperationID: "updateUserMfaMethod", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *updateMethodReq) (*userRes, error) {
			method, err := parseMethod(req.Body.SelectedMfaMethod)
			if err != nil {
				return nil, err
			}
			actor, err := userSession(ctx, userSessionRequired)
			if err != nil {
				return nil, err
			}
			if err := h.stepUp(ctx, actor, req.Body.MfaSessionID, "MFA verification is required to change your preferred two-factor method", ""); err != nil {
				return nil, err
			}
			user, err := h.svc.SetSelectedMfaMethod(ctx, actor.ActorID.String(), method)
			if err != nil {
				return nil, err
			}
			return &userRes{User: userhandler.ToSanitizedUser(user)}, nil
		},
	})

	route.Register(r, route.Route[enrollReq, enrollRes]{
		Method: http.MethodPost, Path: "/me/mfa/enroll", OperationID: "enrollUserMfa", RateLimit: route.WriteLimit, Auth: jwtNoOrg,
		Handler: func(ctx context.Context, req *enrollReq) (*enrollRes, error) {
			actor, err := userSession(ctx, userSessionRequired)
			if err != nil {
				return nil, err
			}
			if err := h.enrollmentStepUp(ctx, actor); err != nil {
				return nil, err
			}
			switch models.Method(req.Body.Method) {
			case models.MethodTOTP:
				if req.Body.Totp == nil {
					return nil, errutil.Invalid("Required", "totp")
				}
				if err := h.svc.VerifyTotpConfig(ctx, actor.ActorID.String(), *req.Body.Totp); err != nil {
					return nil, err
				}
			case models.MethodWebAuthn:
				return nil, passkeysNotImplemented()
			default:
				return nil, errutil.Invalid("Invalid discriminator value. Expected 'totp' | 'webauthn'", "method")
			}
			id, err := h.svc.IssueVerifiedStepUpSession(ctx, actor.ActorID.String(), models.ResourceMfaActivation,
				models.Method(req.Body.Method), actor.TokenVersionID.String())
			if err != nil {
				return nil, err
			}
			return &enrollRes{ActivationMfaSessionID: id}, nil
		},
	})

	route.Register(r, route.Route[activateReq, activateRes]{
		Method: http.MethodPost, Path: "/me/mfa/activate", OperationID: "activateUserMfa", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *activateReq) (*activateRes, error) {
			var requested *models.Method
			if req.Body.SelectedMfaMethod != nil {
				method, err := parseMethod(*req.Body.SelectedMfaMethod)
				if err != nil {
					return nil, err
				}
				requested = &method
			}
			actor, err := userSession(ctx, "Invalid auth mode")
			if err != nil {
				return nil, err
			}
			method, err := h.svc.MethodToActivate(ctx, actor.ActorID.String(), requested)
			if err != nil {
				return nil, err
			}
			if !actor.IsMfaVerified {
				if err := h.svc.EnsureStepUp(ctx, service.StepUpRequest{
					UserID: actor.ActorID.String(), OrgID: orgOf(actor), TokenVersionID: actor.TokenVersionID.String(),
					Resource: models.ResourceMfaActivation, Method: method, MfaSessionID: deref(req.Body.MfaSessionID),
					Message: "MFA verification is required to enable two-factor authentication",
				}); err != nil {
					return nil, err
				}
			}
			result, err := h.svc.ActivateMfa(ctx, actor.ActorID.String(), &method)
			if err != nil {
				return nil, err
			}
			return &activateRes{User: userhandler.ToSanitizedUser(result.User), RecoveryCodes: result.RecoveryCodes}, nil
		},
	})

	route.Register(r, route.Route[optionalSessionBody, userRes]{
		Method: http.MethodPost, Path: "/me/mfa/deactivate", OperationID: "deactivateUserMfa", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *optionalSessionBody) (*userRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.AssertDisableAllowed(ctx, actor.ActorID.String()); err != nil {
				return nil, err
			}
			if actor, err = userSession(ctx, userSessionRequired); err != nil {
				return nil, err
			}
			var sessionID *string
			if req.Body != nil {
				sessionID = req.Body.MfaSessionID
			}
			if err := h.stepUp(ctx, actor, sessionID, "MFA verification is required to disable two-factor authentication", ""); err != nil {
				return nil, err
			}
			user, err := h.svc.DeactivateMfa(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &userRes{User: userhandler.ToSanitizedUser(user)}, nil
		},
	})
}

// RegisterSessions mounts the step-up session routes; the caller supplies the /api/v2/mfa-sessions prefix.
func (h *Handler) RegisterSessions(r *route.Router) {
	route.Register(r, route.Route[verifySessionReq, verifySessionRes]{
		Method: http.MethodPost, Path: "/{mfaSessionId}/verify", OperationID: "verifyMfaSession", RateLimit: route.WriteLimit, Auth: jwtNoOrg,
		Handler: func(ctx context.Context, req *verifySessionReq) (*verifySessionRes, error) {
			method, err := parseMethod(req.Body.MfaMethod)
			if err != nil {
				return nil, err
			}
			actor, err := userSession(ctx, "MFA session verification requires a user session")
			if err != nil {
				return nil, err
			}
			if err := h.svc.VerifyStepUpSession(ctx, req.MfaSessionID, actor.ActorID.String(), actor.TokenVersionID.String(),
				req.Body.MfaToken, method); err != nil {
				return nil, err
			}
			return &verifySessionRes{Success: true, Message: "MFA verification successful"}, nil
		},
	})

	route.Register(r, route.Route[sessionStatusReq, sessionStatusRes]{
		Method: http.MethodGet, Path: "/{mfaSessionId}/status", OperationID: "getMfaSessionStatus", RateLimit: route.ReadLimit, Auth: jwtNoOrg,
		Handler: func(ctx context.Context, req *sessionStatusReq) (*sessionStatusRes, error) {
			actor, err := userSession(ctx, "MFA session status requires a user session")
			if err != nil {
				return nil, err
			}
			status, err := h.svc.StepUpSessionStatus(ctx, req.MfaSessionID, actor.ActorID.String(), actor.TokenVersionID.String())
			if err != nil {
				return nil, err
			}
			return &sessionStatusRes{Status: string(status.Status), MfaMethod: string(status.Method)}, nil
		},
	})
}
