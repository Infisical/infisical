// Package store writes a new PAM project's seed rows. Like the TS bootstrap, it writes the project's admin
// memberships and account templates directly; the project row itself goes through the Projects service.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/project/models"
)

type Store interface {
	// LockBootstrap serializes bootstraps of one org's PAM project until the transaction ends. A unique constraint
	// cannot, because soft-deleted PAM projects keep their type.
	LockBootstrap(ctx context.Context, orgID uuid.UUID) error
	// FindNewestLiveID returns the newest PAM project not pending deletion, or "" when there is none.
	FindNewestLiveID(ctx context.Context, orgID uuid.UUID) (string, error)
	ListOrgAdmins(ctx context.Context, orgID uuid.UUID) (models.OrgAdmins, error)
	AddAdmins(ctx context.Context, orgID uuid.UUID, projectID string, admins models.OrgAdmins) error
	InsertTemplates(ctx context.Context, projectID string, templates []models.Template) error
}
