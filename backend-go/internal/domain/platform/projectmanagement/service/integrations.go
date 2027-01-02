package service

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Integration is a native (legacy) secret integration with the environment it syncs from.
type Integration struct {
	ID                  string
	IsActive            bool
	URL                 *string
	App                 *string
	AppID               *string
	TargetEnvironment   *string
	TargetEnvironmentID *string
	TargetService       *string
	TargetServiceID     *string
	Owner               *string
	Path                *string
	Region              *string
	Scope               *string
	Integration         string
	Metadata            json.RawMessage
	IntegrationAuthID   string
	EnvID               string
	SecretPath          string
	CreatedAt           time.Time
	UpdatedAt           time.Time
	LastUsed            *time.Time
	IsSynced            *bool
	SyncMessage         *string
	LastSyncJobID       *string
	EnvName             string
	EnvSlug             string
}

// IntegrationAuth is a native integration's authorization without its stored credentials.
type IntegrationAuth struct {
	ID          string
	ProjectID   string
	Integration string
	TeamID      *string
	URL         *string
	Namespace   *string
	AccountID   *string
	Metadata    json.RawMessage
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

type Integrations interface {
	// ListByProject lists integrations whose environment is not pending deletion.
	ListByProject(ctx context.Context, projectID string) ([]Integration, error)
	ListAuthsByProject(ctx context.Context, projectID string) ([]IntegrationAuth, error)
}

func (s *Service) ListIntegrations(ctx context.Context, actor *auth.Identity, projectID string) ([]Integration, error) {
	if err := s.assertReadIntegrations(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return s.deps.Integrations.ListByProject(ctx, projectID)
}

func (s *Service) ListIntegrationAuths(ctx context.Context, actor *auth.Identity, projectID string) ([]IntegrationAuth, error) {
	if err := s.assertReadIntegrations(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return s.deps.Integrations.ListAuthsByProject(ctx, projectID)
}

func (s *Service) assertReadIntegrations(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, ability, err := s.identityProjectAbility(ctx, actor, projectID, true)
	if err != nil {
		return err
	}
	if err := ability.Assert("read", "integrations", nil); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return auditlog.Denied(refusal, auditlog.Denial{Action: "read", Subject: "integrations"})
		}
		return err
	}
	return nil
}
