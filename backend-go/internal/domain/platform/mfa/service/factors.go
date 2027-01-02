package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/store"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func invalidRequest(name string) error {
	return errutil.BadRequest("The request is invalid").WithName(name)
}

// EnrolledMethods are the factors the user can answer right now, strongest first. Email counts only
// when the instance can send mail.
func (s *Service) EnrolledMethods(ctx context.Context, user *usermodels.User) ([]models.Method, error) {
	return s.enrolledMethods(ctx, s.deps.Stores.Factors, user)
}

func (s *Service) enrolledMethods(ctx context.Context, factors store.Store, user *usermodels.User) ([]models.Method, error) {
	passkeys, err := factors.CountWebAuthnCredentials(ctx, user.ID())
	if err != nil {
		return nil, err
	}
	hasTotp, err := factors.HasVerifiedTotp(ctx, user.ID())
	if err != nil {
		return nil, err
	}
	var methods []models.Method
	if passkeys > 0 {
		methods = append(methods, models.MethodWebAuthn)
	}
	if hasTotp {
		methods = append(methods, models.MethodTOTP)
	}
	if user.Email() != "" && s.deps.Config.IsSmtpConfigured {
		methods = append(methods, models.MethodEmail)
	}
	return methods, nil
}

func (s *Service) assertMethodConfigured(ctx context.Context, factors store.Store, userID string, method models.Method) error {
	switch method {
	case models.MethodEmail:
		if !s.deps.Config.IsSmtpConfigured {
			return errutil.BadRequest("Cannot use email two-factor authentication because SMTP is not configured for this instance")
		}
	case models.MethodTOTP:
		ok, err := factors.HasVerifiedTotp(ctx, userID)
		if err != nil {
			return err
		}
		if !ok {
			return errutil.BadRequest("Cannot select an authenticator app without a verified authenticator configured")
		}
	case models.MethodWebAuthn:
		count, err := factors.CountWebAuthnCredentials(ctx, userID)
		if err != nil {
			return err
		}
		if count == 0 {
			return errutil.BadRequest("Cannot select a passkey without a registered passkey")
		}
	default:
		return errutil.BadRequest("Invalid MFA method")
	}
	return nil
}

func (s *Service) findUser(ctx context.Context, userID string) (*usermodels.User, error) {
	return s.deps.Stores.Users.FindByID(ctx, userID, pgtx.Primary)
}

type ActivateResult struct {
	User          *usermodels.User
	RecoveryCodes []string
}

// ActivateMfa turns MFA on with the chosen (or already selected, else email) method and issues a new
// set of recovery codes.
func (s *Service) ActivateMfa(ctx context.Context, userID string, method *models.Method) (*ActivateResult, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, invalidRequest("Failed to enable MFA")
	}
	chosen := models.MethodEmail
	if method != nil {
		chosen = *method
	} else if selected := user.SelectedMfaMethod(); selected != "" {
		chosen = models.Method(selected)
	}
	if err := user.EnableMfa(string(chosen)); err != nil {
		return nil, err
	}
	if err := s.assertMethodConfigured(ctx, s.deps.Stores.Factors, userID, chosen); err != nil {
		return nil, err
	}
	set, codes, err := models.GenerateRecoveryCodes(userID, s.deps.Cipher)
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate recovery codes").WithErr(err)
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Factors.ReplaceRecoveryCodes(ctx, set); err != nil {
			return err
		}
		user, err = st.Users.SaveMfaSettings(ctx, user)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &ActivateResult{User: user, RecoveryCodes: codes}, nil
}

func (s *Service) DeactivateMfa(ctx context.Context, userID string) (*usermodels.User, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, invalidRequest("Failed to disable MFA")
	}
	enforcing, err := s.deps.Orgs.ListMfaEnforcingPolicies(ctx, userID)
	if err != nil {
		return nil, err
	}
	if len(enforcing) > 0 {
		return nil, errutil.Forbidden("Two-factor authentication is required by your organization and cannot be disabled")
	}
	user.DisableMfa()
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if user, err = st.Users.SaveMfaSettings(ctx, user); err != nil {
			return err
		}
		return st.Factors.DeleteRecoveryCodes(ctx, userID)
	})
	if err != nil {
		return nil, err
	}
	return user, nil
}

func (s *Service) SetSelectedMfaMethod(ctx context.Context, userID string, method models.Method) (*usermodels.User, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, invalidRequest("Failed to update MFA method")
	}
	if err := s.assertMethodConfigured(ctx, s.deps.Stores.Factors, userID, method); err != nil {
		return nil, err
	}
	user.SelectMfaMethod(string(method))
	return s.deps.Stores.Users.SaveMfaSettings(ctx, user)
}

// reselectAfterRemoving moves the selected method off a factor being removed. The only usable factor
// of an MFA-enabled user cannot be removed; with MFA off the selection falls back to email.
func (s *Service) reselectAfterRemoving(ctx context.Context, factors store.Store, user *usermodels.User, removed models.Method) (bool, error) {
	if models.Method(user.SelectedMfaMethod()) != removed {
		return false, nil
	}
	enrolled, err := s.enrolledMethods(ctx, factors, user)
	if err != nil {
		return false, err
	}
	for _, method := range enrolled {
		if method != removed {
			user.SelectMfaMethod(string(method))
			return true, nil
		}
	}
	if user.IsMfaEnabled() {
		return false, errutil.BadRequest("Cannot remove your only usable two-factor method while two-factor authentication is enabled. Set up a passkey or authenticator app first, or disable two-factor authentication.")
	}
	user.SelectMfaMethod(string(models.MethodEmail))
	return true, nil
}

func (s *Service) GetTotpConfig(ctx context.Context, userID string) (bool, error) {
	factor, err := s.deps.Stores.Factors.FindTotp(ctx, userID)
	if err != nil {
		return false, err
	}
	if factor == nil {
		return false, errutil.NotFound("TOTP configuration not found")
	}
	if err := factor.AssertVerified(); err != nil {
		return false, err
	}
	return true, nil
}

// RegisterTotp returns the otpauth URL to scan; an unverified secret is reused so a retried
// registration keeps the QR code the user may already have scanned.
func (s *Service) RegisterTotp(ctx context.Context, userID string) (string, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return "", err
	}
	if user == nil {
		return "", errutil.NotFound("User not found")
	}
	factor, err := s.deps.Stores.Factors.FindTotp(ctx, userID)
	if err != nil {
		return "", err
	}
	if factor != nil && factor.IsVerified() {
		return "", errutil.BadRequest("TOTP configuration for user already exists")
	}
	if factor == nil {
		secret, err := models.NewTotpSecret(s.deps.Cipher)
		if err != nil {
			return "", errutil.InternalServer("Failed to create TOTP configuration").WithErr(err)
		}
		if factor, err = s.deps.Stores.Factors.InsertTotp(ctx, userID, secret); err != nil {
			return "", err
		}
	}
	return factor.KeyURI(user.Username(), s.deps.Cipher)
}

func (s *Service) VerifyTotpConfig(ctx context.Context, userID, code string) error {
	factor, err := s.deps.Stores.Factors.FindTotp(ctx, userID)
	if err != nil {
		return err
	}
	if factor == nil {
		return errutil.NotFound("TOTP configuration not found")
	}
	if factor.IsVerified() {
		return errutil.BadRequest("TOTP configuration has already been verified")
	}
	ok, err := factor.Matches(code, s.now(), s.deps.Cipher)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.BadRequest("Invalid TOTP token")
	}
	if err := factor.MarkVerified(); err != nil {
		return err
	}
	return s.deps.Stores.Factors.SaveTotpVerified(ctx, factor)
}

// VerifyTotp checks a sign-in code. A code is good once: replaying it inside its window is refused.
func (s *Service) VerifyTotp(ctx context.Context, userID, code string) error {
	factor, err := s.deps.Stores.Factors.FindTotp(ctx, userID)
	if err != nil {
		return err
	}
	if factor == nil {
		return errutil.NotFound("TOTP configuration not found")
	}
	if err := factor.AssertVerified(); err != nil {
		return err
	}
	ok, err := factor.Matches(code, s.now(), s.deps.Cipher)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.Forbidden("Invalid TOTP")
	}
	claimed, err := s.claimTotpCode(ctx, userID, code)
	if err != nil {
		return err
	}
	if !claimed {
		return errutil.Forbidden("Invalid TOTP")
	}
	return nil
}

func (s *Service) DeleteTotp(ctx context.Context, userID string) error {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return err
	}
	if user == nil {
		return errutil.NotFound("User not found")
	}
	factor, err := s.deps.Stores.Factors.FindTotp(ctx, userID)
	if err != nil {
		return err
	}
	if factor == nil {
		return errutil.NotFound("TOTP configuration not found")
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Factors.DeleteTotp(ctx, userID); err != nil {
			return err
		}
		changed, err := s.reselectAfterRemoving(ctx, st.Factors, user, models.MethodTOTP)
		if err != nil || !changed {
			return err
		}
		_, err = st.Users.SaveMfaSettings(ctx, user)
		return err
	})
}

func (s *Service) GetRecoveryCodes(ctx context.Context, userID string) ([]string, error) {
	set, err := s.deps.Stores.Factors.FindRecoveryCodes(ctx, userID)
	if err != nil {
		return nil, err
	}
	if set == nil {
		return nil, errutil.NotFound("Recovery codes not found")
	}
	return set.Codes(s.deps.Cipher)
}

func (s *Service) RegenerateRecoveryCodes(ctx context.Context, userID string) ([]string, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, errutil.NotFound("User not found")
	}
	if !user.IsMfaEnabled() {
		return nil, errutil.BadRequest("Cannot regenerate recovery codes: MFA is not enabled for this account")
	}
	set, codes, err := models.GenerateRecoveryCodes(userID, s.deps.Cipher)
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate recovery codes").WithErr(err)
	}
	if err := s.deps.Stores.Factors.ReplaceRecoveryCodes(ctx, set); err != nil {
		return nil, err
	}
	return codes, nil
}

// ConsumeRecoveryCode spends one code under a row lock, so two requests cannot both use it.
func (s *Service) ConsumeRecoveryCode(ctx context.Context, userID, code string) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		set, err := st.Factors.FindRecoveryCodesForUpdate(ctx, userID)
		if err != nil {
			return err
		}
		if set == nil {
			return errutil.NotFound("Recovery codes not found")
		}
		if err := set.Consume(code, s.deps.Cipher); err != nil {
			return err
		}
		return st.Factors.SaveRecoveryCodes(ctx, set)
	})
}

// AssertFactorRemovable refuses up front when removing the factor would leave an MFA-enabled user
// with nothing to answer.
func (s *Service) AssertFactorRemovable(ctx context.Context, userID string, method models.Method) error {
	user, err := s.findUser(ctx, userID)
	if err != nil || user == nil {
		return err
	}
	_, err = s.reselectAfterRemoving(ctx, s.deps.Stores.Factors, user, method)
	return err
}

func (s *Service) AssertDisableAllowed(ctx context.Context, userID string) error {
	enforcing, err := s.deps.Orgs.ListMfaEnforcingPolicies(ctx, userID)
	if err != nil {
		return err
	}
	if len(enforcing) > 0 {
		return errutil.Forbidden("Two-factor authentication is required by your organization and cannot be disabled")
	}
	return nil
}

// MethodToActivate is the requested method, else the one already selected, else email.
func (s *Service) MethodToActivate(ctx context.Context, userID string, requested *models.Method) (models.Method, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return "", err
	}
	if user == nil {
		return "", errutil.NotFound("User with ID '%s' not found", userID)
	}
	if requested != nil {
		return *requested, nil
	}
	if selected := user.SelectedMfaMethod(); selected != "" {
		return models.Method(selected), nil
	}
	return models.MethodEmail, nil
}
