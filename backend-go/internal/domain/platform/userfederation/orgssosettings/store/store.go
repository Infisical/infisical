// Package store reads and writes the SSO columns of the organizations table.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store writes only the columns a change touches, because other org code writes the rest of the
// row. Lookups return (nil, nil) for an org that does not exist.
type Store interface {
	FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Settings, error)
	// FindByOrgIDForUpdate locks the org's row (no key lock) until the transaction ends.
	FindByOrgIDForUpdate(ctx context.Context, orgID uuid.UUID) (*models.Settings, error)
	// SaveSignInSettings writes authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled,
	// ssoMfaTrust and trustSsoEmails.
	SaveSignInSettings(ctx context.Context, settings *models.Settings) (*models.Settings, error)
	// SaveEnforcementDisabled writes authEnforced and scimEnabled.
	SaveEnforcementDisabled(ctx context.Context, settings *models.Settings) error
	SaveGoogleSsoLastUsed(ctx context.Context, settings *models.Settings) error
}
