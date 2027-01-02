package registry

import (
	"context"
	"regexp"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

var connectionIDPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type LookupRequest struct {
	ConnectionID string `path:"connectionId"`
}

func ValidateLookupID(id string) error {
	if !connectionIDPattern.MatchString(id) {
		return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_string", Message: "Invalid uuid", Path: []any{"connectionId"}}}}
	}
	return nil
}

func (r *LookupRequest) Connect(ctx context.Context, deps *RouteDeps, provider models.Provider) (*models.Revealed, error) {
	if err := ValidateLookupID(r.ConnectionID); err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(r.ConnectionID)
	if err != nil {
		return nil, err
	}
	return deps.Connect(ctx, actor, id, provider)
}
