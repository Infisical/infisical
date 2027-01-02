// Package service holds the rules for an org's SCIM tokens and the record of SCIM requests.
// Spec: backend/src/domains/platform/user-federation/ee/services/scim/service.ts.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an org permission action on the SCIM subject.
type Action string

const (
	ActionCreate Action = "create"
	ActionRead   Action = "read"
	ActionDelete Action = "delete"
)

type Permission interface {
	// AssertScim returns a Forbidden error unless orgID is the actor's root org and grants the
	// actor action on SCIM.
	AssertScim(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action Action) error
}

type License interface {
	GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan
	// GetResourceLimits may call the License Server, so it is never called inside a transaction.
	GetResourceLimits(ctx context.Context, orgID uuid.UUID) licensemodels.ResourceLimits
}

// Directory answers who to mail about an org's tokens.
type Directory interface {
	// ListAdminEmails returns, by org, the emails of its admins whose membership is not an
	// invitation. An org with none is left out.
	ListAdminEmails(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID][]string, error)
	ListOrgNames(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID]string, error)
}

type Mailer interface {
	SendMail(ctx context.Context, message mail.Message) (mail.Result, error)
}

type Deps struct {
	Tokens store.TokenStore
	Events store.EventStore
	// EventRunner joins a caller's transaction to record an event inside it.
	EventRunner pgtx.Runner[store.EventStore]
	Permission  Permission
	License     License
	Directory   Directory
	Mailer      Mailer
	// AuthSecret signs the bearer token an identity provider sends with every SCIM request.
	AuthSecret []byte
	SiteURL    string
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "scim-tokens")), deps: deps}
}

// tokenType is AuthTokenType.SCIM_TOKEN, which the authenticator routes bearer tokens by.
const tokenType = "scimToken"

// CreateToken returns the bearer token, which is shown once: only its id is stored.
func (s *Service) CreateToken(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, description string, ttlDays int64) (string, error) {
	if err := s.deps.Permission.AssertScim(ctx, actor, orgID, ActionCreate); err != nil {
		return "", err
	}
	err := s.deps.License.GetPlan(ctx, orgID).AssertWithMessage(licensemodels.FeatureScim,
		"Failed to create a SCIM token due to plan restriction. Upgrade plan to create a SCIM token.")
	if err != nil {
		return "", err
	}
	limits := s.deps.License.GetResourceLimits(ctx, orgID)
	if limits.Max(licensemodels.ResourceScimTokensPerOrg) != nil {
		used, err := s.deps.Tokens.CountInOrgTree(ctx, actor.RootOrgID, pgtx.Primary)
		if err != nil {
			return "", err
		}
		err = limits.AssertWithin(licensemodels.ResourceScimTokensPerOrg, used, 1, func(limitMax int) string {
			return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d SCIM tokens. Delete SCIM tokens you no longer use before creating another.", limitMax)
		})
		if err != nil {
			return "", err
		}
	}

	now := time.Now()
	token, err := s.deps.Tokens.Insert(ctx, models.NewToken(orgID, description, ttlDays, now))
	if err != nil {
		return "", err
	}
	signed, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"scimTokenId": token.ID(), "authTokenType": tokenType, "iat": now.Unix(),
	}).SignedString(s.deps.AuthSecret)
	if err != nil {
		return "", errutil.InternalServer("Failed to create SCIM token").WithErrf("CreateToken: %w", err)
	}
	return signed, nil
}

func (s *Service) ListTokens(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]*models.Token, error) {
	if err := s.deps.Permission.AssertScim(ctx, actor, orgID, ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Tokens.ListByOrgID(ctx, orgID)
}

func (s *Service) DeleteToken(ctx context.Context, actor *auth.Identity, tokenID string) (*models.Token, error) {
	notFound := errutil.NotFound("SCIM token with ID '%s' not found", tokenID)
	token, err := s.deps.Tokens.FindByID(ctx, tokenID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if token == nil || !token.BelongsTo(actor.OrgID) {
		return nil, notFound
	}
	if err := s.deps.Permission.AssertScim(ctx, actor, token.OrgID(), ActionDelete); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Tokens.Delete(ctx, token.ID())
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound
	}
	return deleted, nil
}

// EventQuery pages an org's events. Zero values take the defaults: since "1d", limit 30.
type EventQuery struct {
	Since  string
	Limit  int
	Offset int
}

// ListEvents returns the actor's org's events newest first, from Since (a duration such as "1d") ago.
func (s *Service) ListEvents(ctx context.Context, actor *auth.Identity, q EventQuery) ([]*models.Event, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertScim(ctx, actor, orgID, ActionRead); err != nil {
		return nil, err
	}
	err := s.deps.License.GetPlan(ctx, orgID).AssertWithMessage(licensemodels.FeatureScim,
		"Failed to get SCIM events due to plan restriction. Upgrade plan to get SCIM events.")
	if err != nil {
		return nil, err
	}
	if q.Since == "" {
		q.Since = "1d"
	}
	if q.Limit == 0 {
		q.Limit = 30
	}
	window, ok := parseDuration(q.Since)
	if !ok {
		return nil, errutil.BadRequest("Invalid duration '%s'. Use a duration such as 1d or 12h.", q.Since)
	}
	// An admin checks the events right after the provider's requests wrote them, which a replica may not have yet.
	return s.deps.Events.ListSince(ctx, orgID, time.Now().Add(-window), q.Limit, q.Offset, pgtx.Primary)
}

// TokenStatus is what a SCIM request's token turned out to be.
type TokenStatus string

const (
	TokenValid   TokenStatus = "valid"
	TokenExpired TokenStatus = "expired"
	TokenUnknown TokenStatus = "unknown"
)

// TokenCheck carries the token's id and org when Status is TokenValid.
type TokenCheck struct {
	Status      TokenStatus
	ScimTokenID string
	OrgID       uuid.UUID
}

// CheckToken looks up the token id from a bearer token's signed payload.
func (s *Service) CheckToken(ctx context.Context, tokenID string) (TokenCheck, error) {
	token, err := s.deps.Tokens.FindByID(ctx, tokenID, pgtx.Replica)
	switch {
	case err != nil:
		return TokenCheck{}, err
	case token == nil:
		return TokenCheck{Status: TokenUnknown}, nil
	case token.IsExpired(time.Now()):
		return TokenCheck{Status: TokenExpired}, nil
	}
	return TokenCheck{Status: TokenValid, ScimTokenID: token.ID(), OrgID: token.OrgID()}, nil
}

// RecordEvent keeps what an identity provider's SCIM request did, for the org's admins.
func (s *Service) RecordEvent(ctx context.Context, orgID uuid.UUID, eventType models.EventType, payload map[string]any) error {
	return recordEvent(ctx, s.deps.Events, orgID, eventType, payload)
}

// RecordEventIn is RecordEvent inside the caller's transaction.
func (s *Service) RecordEventIn(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID, eventType models.EventType, payload map[string]any) error {
	return s.deps.EventRunner.Within(tx).Run(ctx, func(ctx context.Context, events store.EventStore, _ *pgtx.Tx) error {
		return recordEvent(ctx, events, orgID, eventType, payload)
	})
}

func recordEvent(ctx context.Context, events store.EventStore, orgID uuid.UUID, eventType models.EventType, payload map[string]any) error {
	event, err := models.NewEvent(orgID, eventType, payload, time.Now())
	if err != nil {
		return errutil.InternalServer("Failed to record SCIM event").WithErrf("RecordEvent: %w", err)
	}
	_, err = events.Insert(ctx, event)
	return err
}

const notifyBatchSize = 500

// NotifyExpiringTokens mails each org's admins about its tokens that expire within a week, once
// per token. The daily notification cron calls it.
func (s *Service) NotifyExpiringTokens(ctx context.Context) error {
	_, err := s.notifyExpiringTokens(ctx)
	return err
}

// notifyExpiringTokens returns how many tokens had someone to mail.
func (s *Service) notifyExpiringTokens(ctx context.Context) (int, error) {
	processed, offset := 0, 0
	for {
		// The primary: the listing skips past tokens marked notified a moment ago, which a lagging
		// replica would mail again.
		tokens, err := s.deps.Tokens.ListExpiring(ctx, notifyBatchSize, offset, pgtx.Primary)
		if err != nil {
			return processed, err
		}
		if len(tokens) == 0 {
			return processed, nil
		}
		var orgIDs []uuid.UUID
		seen := map[uuid.UUID]bool{}
		for _, token := range tokens {
			if !seen[token.OrgID()] {
				seen[token.OrgID()] = true
				orgIDs = append(orgIDs, token.OrgID())
			}
		}
		adminEmails, err := s.deps.Directory.ListAdminEmails(ctx, orgIDs)
		if err != nil {
			return processed, err
		}
		orgNames, err := s.deps.Directory.ListOrgNames(ctx, orgIDs)
		if err != nil {
			return processed, err
		}

		var notifiedIDs []string
		for _, token := range tokens {
			// A token whose org has no admin to mail is left unnotified, so a later run mails the admin it gains.
			recipients, ok := adminEmails[token.OrgID()]
			if !ok {
				continue
			}
			processed++
			_, err := s.deps.Mailer.SendMail(ctx, mail.Message{
				Recipients:  recipients,
				SubjectLine: "SCIM Token Expiry Notice",
				Template:    mail.TemplateScimTokenExpired,
				Substitutions: map[string]any{
					"tokenDescription": token.Description(),
					"orgName":          orgNames[token.OrgID()],
					"url":              fmt.Sprintf("%s/organizations/%s/settings?selectedTab=provisioning-settings", s.deps.SiteURL, token.OrgID()),
					"createdOn":        token.CreatedAt(),
					"expiringOn":       *token.ExpiresAt(),
				},
			})
			if err != nil {
				s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to send expiration notification for SCIM token %s:", token.ID()), "error", err)
				continue
			}
			notifiedIDs = append(notifiedIDs, token.ID())
		}
		if err := s.deps.Tokens.MarkExpiryNotified(ctx, notifiedIDs); err != nil {
			return processed, err
		}
		// Notified tokens leave the listing, so only the ones left unnotified are skipped past.
		offset += len(tokens) - len(notifiedIDs)
	}
}

var durationPattern = regexp.MustCompile(`(?i)^(-?\d*\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$`)

// parseDuration reads a duration the way the npm ms package does ("1d", "12h", "90").
func parseDuration(value string) (time.Duration, bool) {
	if value == "" || len(value) > 100 {
		return 0, false
	}
	match := durationPattern.FindStringSubmatch(value)
	if match == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}
	unit := time.Millisecond
	switch name := strings.ToLower(match[2]); {
	case name == "" || strings.HasPrefix(name, "ms") || strings.HasPrefix(name, "mil"):
	case strings.HasPrefix(name, "s"):
		unit = time.Second
	case strings.HasPrefix(name, "m"):
		unit = time.Minute
	case strings.HasPrefix(name, "h"):
		unit = time.Hour
	case strings.HasPrefix(name, "d"):
		unit = 24 * time.Hour
	case strings.HasPrefix(name, "w"):
		unit = 7 * 24 * time.Hour
	default:
		unit = time.Duration(365.25 * 24 * float64(time.Hour))
	}
	return time.Duration(n * float64(unit)), true
}
