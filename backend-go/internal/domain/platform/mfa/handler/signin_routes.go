package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/service"
	sessionhandler "github.com/infisical/api/internal/domain/platform/usersession/handler"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type challengeKey struct{}

// authenticateChallenge is the sign-in MFA routes' own bearer check: the token is the MFA token
// organization selection answered with, not a session.
func (h *Handler) authenticateChallenge(next http.Handler) http.Handler {
	writeError := httpx.NewErrorWriter(h.logger).Write
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("Authorization")
		token := ""
		if rest, ok := strings.CutPrefix(header, "Bearer "); ok {
			token, _, _ = strings.Cut(rest, " ")
		}
		if token == "" {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "Missing bearer token"})
			return
		}
		challenge, err := h.svc.AuthenticateSignInChallenge(r.Context(), token)
		if err != nil {
			writeError(w, r, err)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), challengeKey{}, challenge)))
	})
}

func signInChallenge(ctx context.Context) *service.SignInChallenge {
	challenge, _ := ctx.Value(challengeKey{}).(*service.SignInChallenge)
	return challenge
}

type (
	resendRes struct {
		Message string `json:"message"`
	}
	checkTotpRes struct {
		IsVerified bool `json:"isVerified"`
	}
	verifyMfaReq struct {
		Body struct {
			MfaToken  string  `json:"mfaToken" validate:"required"`
			MfaMethod *string `json:"mfaMethod" enum:"email,totp,webauthn"`
		}
	}
	verifyRecoveryCodeReq struct {
		Body struct {
			RecoveryCode string `json:"recoveryCode" validate:"required"`
		}
	}
	verificationRes struct {
		EncryptionVersion int    `json:"encryptionVersion"`
		Token             string `json:"token"`
	}
	checkWebAuthnRes struct {
		HasPasskeys bool `json:"hasPasskeys"`
	}
	mfaMethodsRes struct {
		ChallengeMethod   models.Method   `json:"challengeMethod"`
		UsableMethods     []models.Method `json:"usableMethods"`
		EnrollableMethods []models.Method `json:"enrollableMethods"`
		HasRecoveryCodes  bool            `json:"hasRecoveryCodes"`
	}
)

// RegisterSignIn mounts the routes that answer the MFA challenge of a sign-in, under /api/v2/auth/mfa.
func (h *Handler) RegisterSignIn(r *route.Router) {
	r.Use(h.authenticateChallenge)

	route.Register(r, route.Route[route.Empty, resendRes]{
		Method: http.MethodPost, Path: "/send", OperationID: "resendMfaToken", RateLimit: route.MfaLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*resendRes, error) {
			if err := h.svc.ResendSignInCode(ctx, signInChallenge(ctx)); err != nil {
				return nil, err
			}
			return &resendRes{Message: "Successfully send new mfa code"}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, checkTotpRes]{
		Method: http.MethodGet, Path: "/check/totp", OperationID: "checkTotpMfa", RateLimit: route.MfaLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*checkTotpRes, error) {
			verified, err := h.svc.GetTotpConfig(ctx, signInChallenge(ctx).User.ID())
			if err != nil {
				if e, ok := err.(*errutil.Error); ok && (e.Status == http.StatusNotFound || e.Status == http.StatusBadRequest) {
					return &checkTotpRes{IsVerified: false}, nil
				}
				return nil, err
			}
			return &checkTotpRes{IsVerified: verified}, nil
		},
	})

	route.Register(r, route.Route[verifyMfaReq, verificationRes]{
		Method: http.MethodPost, Path: "/verify", OperationID: "verifyMfa", RateLimit: route.MfaLimit,
		Handler: func(ctx context.Context, req *verifyMfaReq) (*verificationRes, error) {
			method := models.MethodEmail
			if req.Body.MfaMethod != nil {
				parsed, err := parseMethod(*req.Body.MfaMethod)
				if err != nil {
					return nil, err
				}
				method = parsed
			}
			return h.completeSignIn(ctx, strings.TrimSpace(req.Body.MfaToken), method, false)
		},
	})

	route.Register(r, route.Route[verifyRecoveryCodeReq, verificationRes]{
		Method: http.MethodPost, Path: "/verify/recovery-code", OperationID: "verifyMfaRecoveryCode", RateLimit: route.MfaLimit,
		Validate: func(_ context.Context, req *verifyRecoveryCodeReq) error {
			if len(strings.TrimSpace(req.Body.RecoveryCode)) != 8 {
				return errutil.Invalid("Recovery code must be 8 characters", "recoveryCode")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *verifyRecoveryCodeReq) (*verificationRes, error) {
			var method models.Method
			if allowed := signInChallenge(ctx).Allowed; len(allowed) > 0 {
				method = allowed[0]
			}
			return h.completeSignIn(ctx, strings.TrimSpace(req.Body.RecoveryCode), method, true)
		},
	})

	route.Register(r, route.Route[route.Empty, checkWebAuthnRes]{
		Method: http.MethodGet, Path: "/check/webauthn", OperationID: "checkWebauthnMfa", RateLimit: route.MfaLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*checkWebAuthnRes, error) {
			has, err := h.svc.HasPasskeys(ctx, signInChallenge(ctx).User.ID())
			if err != nil {
				return nil, err
			}
			return &checkWebAuthnRes{HasPasskeys: has}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, mfaMethodsRes]{
		Method: http.MethodGet, Path: "/methods", OperationID: "getMfaMethods", RateLimit: route.MfaLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*mfaMethodsRes, error) {
			methods, err := h.svc.SignInMethods(ctx, signInChallenge(ctx))
			if err != nil {
				return nil, err
			}
			return &mfaMethodsRes{
				ChallengeMethod: methods.Challenge, UsableMethods: methods.Usable,
				EnrollableMethods: methods.Enrollable, HasRecoveryCodes: methods.HasRecoveryCodes,
			}, nil
		},
	})
}

func (h *Handler) completeSignIn(ctx context.Context, code string, method models.Method, isRecoveryCode bool) (*verificationRes, error) {
	r := route.Request(ctx)
	userAgent := r.Header.Get("User-Agent")
	if userAgent == "" {
		return nil, errutil.BadRequest("User agent header is required")
	}
	signedIn, err := h.svc.VerifySignIn(ctx, service.VerifySignInInput{
		Challenge: signInChallenge(ctx), Code: code, Method: method, IsRecoveryCode: isRecoveryCode,
		IP: reqctx.ClientIP(ctx), UserAgent: userAgent,
	})
	if err != nil {
		return nil, err
	}
	w := route.ResponseWriter(ctx)
	sessionhandler.SetRefreshTokenCookie(w, signedIn.Tokens.Refresh, h.cookies.Secure)
	if h.cookies.IsCloud {
		sessionhandler.SetAuthOriginDomainCookie(w, h.siteURL, h.cookies.Secure)
	}
	return &verificationRes{EncryptionVersion: 1, Token: signedIn.Tokens.Access}, nil
}
