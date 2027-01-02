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

// ServiceToken is a legacy service token without its secret hash and encrypted project key.
type ServiceToken struct {
	ID                     string
	Name                   string
	Scopes                 json.RawMessage
	Permissions            []string
	LastUsed               *time.Time
	ExpiresAt              *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
	CreatedBy              string
	ProjectID              string
	ExpiryNotificationSent *bool
}

type ServiceTokens interface {
	// ListByProject lists the project's service tokens, newest first.
	ListByProject(ctx context.Context, projectID string) ([]ServiceToken, error)
}

func (s *Service) ListServiceTokens(ctx context.Context, actor *auth.Identity, projectID string) ([]ServiceToken, error) {
	_, ability, err := s.identityProjectAbility(ctx, actor, projectID, true)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert("read", "service-tokens", nil); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return nil, auditlog.Denied(refusal, auditlog.Denial{Action: "read", Subject: "service-tokens"})
		}
		return nil, err
	}
	return s.deps.ServiceTokens.ListByProject(ctx, projectID)
}
