package service

import (
	"context"
	"fmt"
	"math"
	"time"

	otmodels "github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	otservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
)

const (
	stepUpMaxAttempts = 5
	unlockEmailLock   = 3 * time.Second
)

func stepUpLocked(remaining time.Duration) error {
	seconds := remaining.Seconds()
	display := fmt.Sprintf("%d seconds", int(math.Ceil(seconds)))
	if seconds > 60 {
		display = fmt.Sprintf("%d minutes", int(math.Ceil(seconds/60)))
	}
	return errutil.Forbidden("Too many failed MFA attempts. Try again after %s.", display).WithName("UserLocked")
}

func cacheErr(operation string, err error) error {
	return errutil.InternalServer("Failed to %s", operation).WithErrf("mfa %s: %w", operation, err)
}

// HandleFailedMfaAttempt counts a failed sign-in MFA attempt, escalates the account lock when it
// tipped one, and emails the unlock link when the account just locked for good.
func (s *Service) HandleFailedMfaAttempt(ctx context.Context, userID string) (*usermodels.User, error) {
	user, err := s.deps.Stores.Users.IncrementFailedMfaAttempts(ctx, userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, errutil.NotFound("User not found")
	}
	if user.EscalateMfaLock(s.now()) {
		if user, err = s.deps.Stores.Users.SaveMfaLock(ctx, user); err != nil {
			return nil, err
		}
	}
	s.sendUnlockEmail(ctx, user)
	return user, nil
}

// Concurrent failures race here; the lock and the sent marker keep it to one email.
func (s *Service) sendUnlockEmail(ctx context.Context, user *usermodels.User) {
	if !user.IsPermanentlyLocked() || user.Email() == "" {
		return
	}
	lock, err := s.deps.Keys.AcquireLock(ctx, []string{keystore.PrefixUserMfaLockoutLock(user.ID())}, unlockEmailLock,
		&keystore.LockSettings{NoRetry: true})
	if err != nil {
		return
	}
	defer func() { _ = lock.Release(ctx) }()

	if sent, _ := s.deps.Keys.GetItem(ctx, keystore.PrefixUserMfaUnlockEmailSent(user.ID())); sent != "" {
		return
	}
	token, err := s.deps.Tokens.Issue(ctx, otservice.IssueInput{Type: otmodels.TokenTypeUserUnlock, UserID: user.ID()})
	if err == nil {
		_, err = s.deps.Mailer.SendMail(ctx, mail.Message{
			Template:    mail.TemplateUnlockAccount,
			SubjectLine: "Unlock your Infisical account",
			Recipients:  []string{user.Email()},
			Substitutions: map[string]any{
				"token":        token,
				"callback_url": fmt.Sprintf("%s/api/v1/user/%s/unlock", s.deps.Config.SiteURL, user.ID()),
			},
		})
	}
	if err == nil {
		err = s.deps.Keys.SetItemWithExpiry(ctx, keystore.PrefixUserMfaUnlockEmailSent(user.ID()),
			keystore.TTLUserMfaUnlockEmailSent, "1")
	}
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to send unlock email", "error", err)
	}
}

func (s *Service) ResetMfaLockStatus(ctx context.Context, userID string) error {
	return s.deps.Stores.Users.ResetMfaFailures(ctx, userID)
}

// UnlockUser spends the unlock email's token and lifts both kinds of lock.
func (s *Service) UnlockUser(ctx context.Context, userID, token string) error {
	if _, err := s.deps.Tokens.Consume(ctx, otmodels.Key{Type: otmodels.TokenTypeUserUnlock, UserID: userID}, token); err != nil {
		return err
	}
	return s.deps.Stores.Users.Unlock(ctx, userID)
}

func (s *Service) enforceStepUpLockout(ctx context.Context, userID string) error {
	remaining, err := s.deps.Keys.TTL(ctx, keystore.PrefixUserStepUpMfaLockout(userID))
	if err != nil {
		return cacheErr("check the MFA lockout", err)
	}
	if remaining > 0 {
		return stepUpLocked(time.Duration(remaining) * time.Second)
	}
	return nil
}

// The counter is claimed before the code is checked, so a burst of guesses cannot all pass the cap.
func (s *Service) reserveStepUpAttempt(ctx context.Context, userID string) error {
	attempts, err := s.deps.Keys.IncrementByWithExpiry(ctx, keystore.PrefixUserStepUpMfaAttempts(userID), 1,
		keystore.TTLStepUpMfaAttemptWindow)
	if err != nil {
		return cacheErr("count the MFA attempt", err)
	}
	if attempts <= stepUpMaxAttempts {
		return nil
	}
	if err := s.deps.Keys.SetItemWithExpiry(ctx, keystore.PrefixUserStepUpMfaLockout(userID), keystore.TTLStepUpMfaLockout, "1"); err != nil {
		return cacheErr("lock MFA attempts", err)
	}
	_, _ = s.deps.Keys.DeleteItem(ctx, keystore.PrefixUserStepUpMfaAttempts(userID))
	return stepUpLocked(keystore.TTLStepUpMfaLockout)
}

func (s *Service) resetStepUpLockout(ctx context.Context, userID string) error {
	if _, err := s.deps.Keys.DeleteItems(ctx, []string{
		keystore.PrefixUserStepUpMfaAttempts(userID), keystore.PrefixUserStepUpMfaLockout(userID),
	}); err != nil {
		return cacheErr("reset the MFA lockout", err)
	}
	return nil
}

// RecordRecentMfaAuth marks that this login session just proved a factor. Keyed by session, so one
// session's proof never unlocks another.
func (s *Service) RecordRecentMfaAuth(ctx context.Context, userID, tokenVersionID, assurance string) error {
	if err := s.deps.Keys.SetItemWithExpiry(ctx, keystore.PrefixRecentMfaAuth(userID, tokenVersionID),
		keystore.TTLRecentMfaAuth, assurance); err != nil {
		return cacheErr("record the MFA verification", err)
	}
	return nil
}

func (s *Service) ClearRecentMfaAuth(ctx context.Context, userID, tokenVersionID string) error {
	if _, err := s.deps.Keys.DeleteItem(ctx, keystore.PrefixRecentMfaAuth(userID, tokenVersionID)); err != nil {
		return cacheErr("clear MFA state", err)
	}
	return nil
}
