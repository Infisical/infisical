// Package store persists PAM account templates (pam_account_templates) and the template-wide schedule
// updates on their accounts.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

// ErrNameTaken is returned by Create and Save when the project already has a template with the name.
var ErrNameTaken = errors.New("account template name taken")

// ListItem is a template with the number of accounts created from it.
type ListItem struct {
	Template     *models.Template
	AccountCount int
}

// Filter narrows ListByProject. Search matches the name or the type, case-insensitively.
type Filter struct {
	Search string
	Type   accounttype.Type
}

// Store is the template persistence contract. Lookups return (nil, nil) when the row does not exist.
type Store interface {
	Create(ctx context.Context, t *models.Template) (*models.Template, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Template, error)
	ListByProject(ctx context.Context, projectID string, f Filter) ([]ListItem, error)
	Save(ctx context.Context, t *models.Template) (*models.Template, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Template, error)
	Stats(ctx context.Context, id uuid.UUID) (models.Stats, error)
	// CountInOrgTree counts templates in the live PAM projects of the root org and its sub-orgs.
	CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error)
	// RecordingOverrideApps lists the app of every recording connection an account of the template overrides.
	RecordingOverrideApps(ctx context.Context, id uuid.UUID) ([]string, error)
	// RescheduleRotations re-derives nextRotationAt for the template's accounts from its rotation settings.
	// rescheduleReady also recomputes accounts that already have a next rotation.
	RescheduleRotations(ctx context.Context, id uuid.UUID, rescheduleReady bool) error
	// RescheduleHeartbeats re-derives nextHeartbeatAt for the template's accounts from its heartbeat settings.
	// rescheduleAll also recomputes accounts that already have a next check.
	RescheduleHeartbeats(ctx context.Context, id uuid.UUID, rescheduleAll bool) error
}
