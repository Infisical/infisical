// Package store persists project templates and their members.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store reads and writes project templates. Lookups return (nil, nil) when absent.
type Store interface {
	FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Template, error)
	FindByName(ctx context.Context, orgID uuid.UUID, name string) (*models.Template, error)
	// ListByOrg lists an org's templates, of one type when typ is non-empty.
	ListByOrg(ctx context.Context, orgID uuid.UUID, typ projectmodels.Type) ([]*models.Template, error)
	// CountByTypeInOrgTree counts templates of a type in a root org and its sub-orgs.
	CountByTypeInOrgTree(ctx context.Context, rootOrgID uuid.UUID, typ projectmodels.Type) (int, error)
	FindMembers(ctx context.Context, templateID uuid.UUID, from pgtx.ReadFrom) (models.Members, error)
	Insert(ctx context.Context, t *models.Template) (*models.Template, error)
	Save(ctx context.Context, t *models.Template) (*models.Template, error)
	// ReplaceMembers replaces each non-nil member kind.
	ReplaceMembers(ctx context.Context, templateID uuid.UUID, w models.MemberWrites) error
	DeleteByID(ctx context.Context, id uuid.UUID) (*models.Template, error)

	// FindOrgUserMemberships finds org user memberships by username, case-insensitively, ghosts excluded.
	FindOrgUserMemberships(ctx context.Context, orgID uuid.UUID, usernames []string) ([]models.UserMember, error)
	FindOrgGroups(ctx context.Context, orgID uuid.UUID, slugs []string) ([]models.GroupMember, error)
	FindOrgIdentities(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error)
}
