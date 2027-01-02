// Package service serves the legacy, GitHub App based Secret Scanning routes.
// Spec: backend/src/ee/services/secret-scanning/secret-scanning-service.ts.
package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/domain/secretscanning/gitapp/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is an action on the organization's secret-scanning permission subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
)

// riskQueryTimeout bounds the listing queries, as the TS DAL does, so an unfiltered listing cannot hold the database.
const riskQueryTimeout = 2 * time.Minute

type Permission interface {
	AssertSecretScanning(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action Action) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
	// IsCloud and OrgWhitelist decide which organizations may start installing the app.
	IsCloud      bool
	OrgWhitelist []string
	GitAppSlug   string
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

type InstallationSession struct {
	SessionID  string
	GitAppSlug string
}

// CreateInstallationSession checks availability against the actor's organization, as the TS route does, and the
// permission against the requested one.
func (s *Service) CreateInstallationSession(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (*InstallationSession, error) {
	if !models.CanUseSecretScanning(s.deps.IsCloud, s.deps.OrgWhitelist, actor.OrgID.String()) {
		return nil, errutil.BadRequest("Secret scanning is temporarily unavailable.")
	}
	if err := s.deps.Permission.AssertSecretScanning(ctx, actor, orgID, ActionCreate); err != nil {
		return nil, err
	}
	sessionID := make([]byte, 16)
	_, _ = rand.Read(sessionID)
	userID := actor.ActorID
	session := models.InstallSession{SessionID: hex.EncodeToString(sessionID), OrgID: orgID, UserID: &userID}
	if err := s.deps.Store.UpsertInstallSession(ctx, session); err != nil {
		return nil, err
	}
	return &InstallationSession{SessionID: session.SessionID, GitAppSlug: s.deps.GitAppSlug}, nil
}

func (s *Service) InstallationStatus(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (bool, error) {
	if err := s.deps.Permission.AssertSecretScanning(ctx, actor, orgID, ActionRead); err != nil {
		return false, err
	}
	return s.deps.Store.HasInstallation(ctx, orgID)
}

type RiskPage struct {
	Risks []models.Risk
	// TotalCount counts every risk of the organization, whatever the filter.
	TotalCount int
	// Repositories are every repository the organization has risks in, sorted.
	Repositories []string
}

func (s *Service) ListRisks(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, filter models.RiskFilter) (*RiskPage, error) {
	if err := s.deps.Permission.AssertSecretScanning(ctx, actor, orgID, ActionRead); err != nil {
		return nil, err
	}
	queryCtx, cancel := context.WithTimeout(ctx, riskQueryTimeout)
	defer cancel()
	timedOut := func(err error) error {
		if queryCtx.Err() == context.DeadlineExceeded {
			return errutil.GatewayTimeout("Failed to fetch secret leaks due to timeout. Add more search filters.")
		}
		return err
	}
	risks, err := s.deps.Store.ListRisks(queryCtx, orgID, filter)
	if err != nil {
		return nil, timedOut(err)
	}
	repos, err := s.deps.Store.ListRiskRepositories(queryCtx, orgID)
	if err != nil {
		return nil, timedOut(err)
	}
	total, err := s.deps.Store.CountRisks(ctx, orgID)
	if err != nil {
		return nil, err
	}
	sortLikeLocaleCompare(repos)
	return &RiskPage{Risks: risks, TotalCount: total, Repositories: repos}, nil
}

// sortLikeLocaleCompare sorts as JavaScript's String.prototype.localeCompare does: by the root Unicode collation,
// so "acme" sorts before "Beta".
func sortLikeLocaleCompare(values []string) {
	c := collate.New(language.Und)
	slices.SortStableFunc(values, c.CompareString)
}

// ExportRisks ignores the listing filters, as TS does.
func (s *Service) ExportRisks(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]models.Risk, error) {
	if err := s.deps.Permission.AssertSecretScanning(ctx, actor, orgID, ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Store.ListAllRisks(ctx, orgID)
}

const riskNotFound = "Risk not found or access denied"

// UpdateRiskStatus checks the permission at the requested organization but the risk against the actor's, as TS does.
// A malformed risk id is treated as a missing risk.
func (s *Service) UpdateRiskStatus(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, riskID string, status models.RiskStatus) (*models.Risk, error) {
	if err := s.deps.Permission.AssertSecretScanning(ctx, actor, orgID, ActionEdit); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(riskID)
	if err != nil {
		return nil, errutil.BadRequest(riskNotFound)
	}
	risk, err := s.deps.Store.FindRisk(ctx, id)
	if err != nil {
		return nil, err
	}
	if risk == nil || risk.OrgID != actor.OrgID {
		return nil, errutil.BadRequest(riskNotFound)
	}
	updated, err := s.deps.Store.UpdateRiskStatus(ctx, id, status, status.IsResolved())
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.BadRequest(riskNotFound)
	}
	return updated, nil
}
