package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type AdminEntry struct {
	Domain  *models.Domain
	OrgName *string
}

type Query struct {
	Offset, Limit int
	Search        string
}

type OrgFlags struct {
	ID        uuid.UUID
	SCIM, SSO bool
}

type Store interface {
	ListByOrg(context.Context, uuid.UUID, pgtx.ReadFrom) ([]*models.Domain, error)
	ListByRootOrgOf(context.Context, uuid.UUID, pgtx.ReadFrom) ([]*models.Domain, error)
	Find(ctx context.Context, id uuid.UUID, org *uuid.UUID) (*models.Domain, error)
	ListByName(context.Context, string, pgtx.ReadFrom) ([]*models.Domain, error)
	ListAdmin(context.Context, Query) ([]AdminEntry, int, error)
	CountVerified(context.Context, uuid.UUID, pgtx.ReadFrom) (int, error)
	CountInOrgTree(context.Context, uuid.UUID) (int, error)
	OrgFlags(context.Context, []uuid.UUID, pgtx.ReadFrom) ([]OrgFlags, error)
	LockClaim(context.Context) error
	Insert(context.Context, *models.Domain) (*models.Domain, error)
	Save(context.Context, *models.Domain) (*models.Domain, error)
	Delete(context.Context, uuid.UUID) error
}
