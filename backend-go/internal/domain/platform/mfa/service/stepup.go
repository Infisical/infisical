package service

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	otmodels "github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	otservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
)

// StepUpRequest describes a sensitive action that needs a fresh second factor. Method and Accepted
// override the challenge the organization's policy would pick.
type StepUpRequest struct {
	UserID         string
	OrgID          string
	TokenVersionID string
	Resource       models.StepUpResource
	MfaSessionID   string
	Message        string
	Method         models.Method
	Accepted       []models.Method
	ExcludeMethod  models.Method
}

// EnsureStepUp returns nil when the caller already proved a factor for this action; otherwise it
// opens a step-up session (emailing a code when email is challenged) and refuses with
// SESSION_MFA_REQUIRED naming it.
func (s *Service) EnsureStepUp(ctx context.Context, req StepUpRequest) error {
	isMfaManagement := req.Resource == models.ResourceMfaManagement
	if isMfaManagement {
		required, err := s.isStepUpRequired(ctx, req.UserID)
		if err != nil || !required {
			return err
		}
	}
	challenge := models.StepUpChallenge{Challenge: req.Method, Accepted: req.Accepted}
	if req.Method == "" {
		var err error
		if challenge, err = s.StepUpMethod(ctx, req.UserID, req.OrgID, req.ExcludeMethod); err != nil {
			return err
		}
	} else if challenge.Accepted == nil {
		challenge.Accepted = []models.Method{req.Method}
	}

	if req.MfaSessionID != "" {
		session, err := s.findStepUpSession(ctx, req.MfaSessionID)
		if err != nil {
			return err
		}
		if session != nil && session.Authorizes(req.UserID, req.Resource, req.TokenVersionID, challenge.Accepted) {
			return nil
		}
	}
	if isMfaManagement {
		recent, err := s.hasRecentMfaAuth(ctx, req.UserID, req.TokenVersionID, challenge.Accepted)
		if err != nil || recent {
			return err
		}
	}
	if err := s.enforceStepUpLockout(ctx, req.UserID); err != nil {
		return err
	}
	user, err := s.findUser(ctx, req.UserID)
	if err != nil {
		return err
	}
	if user == nil {
		return errutil.NotFound("User with ID '%s' not found", req.UserID)
	}
	session := models.NewStepUpSession(req.UserID, req.Resource, challenge.Challenge, req.TokenVersionID)
	if err := s.saveStepUpSession(ctx, session); err != nil {
		return err
	}
	if challenge.Challenge == models.MethodEmail && user.Email() != "" {
		if err := s.sendStepUpCode(ctx, req.UserID, user.Email()); err != nil {
			return err
		}
	}
	return errutil.BadRequest("%s", req.Message).WithName("SESSION_MFA_REQUIRED").WithDetails(map[string]any{
		"mfaSessionId": session.ID(), "mfaMethod": challenge.Challenge,
	})
}

// EnsureFactorEnrollmentStepUp asks a user who already has a factor to prove it before adding another.
func (s *Service) EnsureFactorEnrollmentStepUp(ctx context.Context, userID, tokenVersionID, mfaSessionID string) error {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return err
	}
	if user == nil {
		return errutil.NotFound("User not found")
	}
	enrolled, err := s.EnrolledMethods(ctx, user)
	if err != nil || len(enrolled) == 0 {
		return err
	}
	return s.EnsureStepUp(ctx, StepUpRequest{
		UserID: userID, TokenVersionID: tokenVersionID, Resource: models.ResourceMfaManagement, MfaSessionID: mfaSessionID,
		Message: "Verify with your existing two-factor method before adding a new one",
		Method:  enrolled[0], Accepted: []models.Method{enrolled[0]},
	})
}

func (s *Service) isStepUpRequired(ctx context.Context, userID string) (bool, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return false, err
	}
	if user != nil && user.IsMfaEnabled() {
		return true, nil
	}
	enforcing, err := s.deps.Orgs.ListMfaEnforcingPolicies(ctx, userID)
	return len(enforcing) > 0, err
}

func (s *Service) StepUpMethod(ctx context.Context, userID, orgID string, exclude models.Method) (models.StepUpChallenge, error) {
	user, err := s.findUser(ctx, userID)
	if err != nil {
		return models.StepUpChallenge{}, err
	}
	var policy models.Policy
	if orgID != "" {
		found, err := s.deps.Orgs.FindRootMfaPolicy(ctx, orgID)
		if err != nil {
			return models.StepUpChallenge{}, err
		}
		if found != nil {
			policy = *found
		}
	}
	if user == nil {
		return policy.StepUpChallenge(nil, nil, nil, exclude), nil
	}
	enrolled, err := s.EnrolledMethods(ctx, user)
	if err != nil {
		return models.StepUpChallenge{}, err
	}
	var enforcing []models.Policy
	if exclude != "" {
		if enforcing, err = s.deps.Orgs.ListMfaEnforcingPolicies(ctx, userID); err != nil {
			return models.StepUpChallenge{}, err
		}
	}
	policyUser := models.PolicyUser{IsMfaEnabled: user.IsMfaEnabled(), SelectedMfaMethod: user.SelectedMfaMethod()}
	return policy.StepUpChallenge(&policyUser, enrolled, enforcing, exclude), nil
}

func (s *Service) sendStepUpCode(ctx context.Context, userID, email string) error {
	claimed, err := s.claimEmailCodeSlot(ctx, userID)
	if err != nil || !claimed {
		return err
	}
	code, err := s.deps.Tokens.Issue(ctx, otservice.IssueInput{Type: otmodels.TokenTypeEmailMFA, UserID: userID})
	if err != nil {
		return err
	}
	_, err = s.deps.Mailer.SendMail(ctx, mail.Message{
		Template: mail.TemplateEmailMfa, SubjectLine: "Infisical MFA code", Recipients: []string{email},
		Substitutions: map[string]any{"code": code},
	})
	return err
}

func (s *Service) hasRecentMfaAuth(ctx context.Context, userID, tokenVersionID string, accepted []models.Method) (bool, error) {
	assurance, err := s.deps.Keys.GetItem(ctx, keystore.PrefixRecentMfaAuth(userID, tokenVersionID))
	if err != nil {
		return false, cacheErr("check recent MFA", err)
	}
	return assurance != "" && models.IsProofAccepted(assurance, accepted), nil
}

func (s *Service) findStepUpSession(ctx context.Context, id string) (*models.StepUpSession, error) {
	raw, err := s.deps.Keys.GetItem(ctx, keystore.PrefixMfaSession(id))
	if err != nil {
		return nil, cacheErr("load the MFA session", err)
	}
	if raw == "" {
		return nil, nil
	}
	var rec models.StepUpSessionRecord
	if err := json.Unmarshal([]byte(raw), &rec); err != nil {
		return nil, nil
	}
	return models.RestoreStepUpSession(rec), nil
}

func (s *Service) saveStepUpSession(ctx context.Context, session *models.StepUpSession) error {
	raw, err := json.Marshal(session.Record())
	if err != nil {
		return errutil.InternalServer("Failed to save the MFA session").WithErr(err)
	}
	if err := s.deps.Keys.SetItemWithExpiry(ctx, keystore.PrefixMfaSession(session.ID()), keystore.TTLMfaSession, string(raw)); err != nil {
		return cacheErr("save the MFA session", err)
	}
	return nil
}

// IssueVerifiedStepUpSession records a factor the caller proved some other way (a passkey
// ceremony) as an active session.
func (s *Service) IssueVerifiedStepUpSession(ctx context.Context, userID string, resource models.StepUpResource, method models.Method, tokenVersionID string) (string, error) {
	session := models.NewStepUpSession(userID, resource, method, tokenVersionID)
	session.Activate()
	return session.ID(), s.saveStepUpSession(ctx, session)
}

// A CLI login opens the step-up in the browser, whose session differs from the CLI's.
func (s *Service) canCompleteFrom(ctx context.Context, session *models.StepUpSession, userID, tokenVersionID string) (bool, error) {
	switch session.CompletionFrom(tokenVersionID) {
	case models.CompletionSameSession:
		return true, nil
	case models.CompletionNeedsCliHandoff:
		userAgent, err := s.deps.Sessions.FindSessionUserAgent(ctx, session.InitiatingTokenVersionID(), userID)
		if err != nil {
			return false, err
		}
		return userAgent == "cli" || strings.HasPrefix(userAgent, "cli/"), nil
	default:
		return false, nil
	}
}

func (s *Service) VerifyStepUpSession(ctx context.Context, sessionID, userID, tokenVersionID, code string, method models.Method) error {
	session, err := s.findStepUpSession(ctx, sessionID)
	if err != nil {
		return err
	}
	if session == nil {
		return errutil.BadRequest("MFA session not found or expired")
	}
	if session.Method() != method {
		return errutil.BadRequest("MFA method does not match the session")
	}
	if session.UserID() != userID {
		return errutil.Forbidden("MFA session does not belong to current user")
	}
	ok, err := s.canCompleteFrom(ctx, session, userID, tokenVersionID)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.Forbidden("MFA session does not belong to current session")
	}
	if err := s.enforceStepUpLockout(ctx, userID); err != nil {
		return err
	}
	if err := s.reserveStepUpAttempt(ctx, userID); err != nil {
		return err
	}
	if s.checkStepUpCode(ctx, userID, code, method) != nil {
		return errutil.BadRequest("Invalid MFA code")
	}
	if err := s.resetStepUpLockout(ctx, userID); err != nil {
		return err
	}
	if method == models.MethodEmail {
		s.releaseEmailCodeSlot(ctx, userID)
	}
	session.Activate()
	if err := s.saveStepUpSession(ctx, session); err != nil {
		return err
	}
	if session.Record().ResourceID == string(models.ResourceMfaManagement) {
		return s.RecordRecentMfaAuth(ctx, userID, tokenVersionID, string(method))
	}
	return nil
}

func (s *Service) checkStepUpCode(ctx context.Context, userID, code string, method models.Method) error {
	switch method {
	case models.MethodEmail:
		_, err := s.deps.Tokens.Consume(ctx, otmodels.Key{Type: otmodels.TokenTypeEmailMFA, UserID: userID}, code)
		return err
	case models.MethodTOTP:
		if len(code) != 6 {
			return errutil.BadRequest("Please use a valid TOTP code.")
		}
		return s.VerifyTotp(ctx, userID, code)
	case models.MethodWebAuthn:
		_, err := s.deps.Tokens.Consume(ctx, otmodels.Key{Type: otmodels.TokenTypeWebAuthnSession, UserID: userID}, code)
		return err
	}
	return nil
}

type StepUpStatus struct {
	Status models.StepUpStatus
	Method models.Method
}

func (s *Service) StepUpSessionStatus(ctx context.Context, sessionID, userID, tokenVersionID string) (*StepUpStatus, error) {
	session, err := s.findStepUpSession(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, errutil.NotFound("MFA session not found or expired")
	}
	if session.UserID() != userID {
		return nil, errutil.Forbidden("MFA session does not belong to current user")
	}
	ok, err := s.canCompleteFrom(ctx, session, userID, tokenVersionID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errutil.Forbidden("MFA session does not belong to current session")
	}
	return &StepUpStatus{Status: session.Status(), Method: session.Method()}, nil
}
