// Package store defines persistence for projects and its Postgres implementation.
// Spec: backend/src/domains/platform/projects/ce/data-access/project-store.ts.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
)

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must
// pass projectstest.RunStoreContract.
//
// Lookups return (nil, nil) when nothing matches. Each write changes nothing and returns nil
// when the row is not in the state the write starts from.
type Store interface {
	// FindByID and FindBySlug return live projects only.
	FindByID(ctx context.Context, projectID string) (*models.Project, error)
	FindBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error)
	FindIncludingDeleted(ctx context.Context, projectID string) (*models.Project, error)
	// FindSlugHolder reports whether any project, deleted or not, holds the slug, and the
	// holder's deleteAfter.
	FindSlugHolder(ctx context.Context, orgID uuid.UUID, slug string) (held bool, deleteAfter *time.Time, err error)
	// ListByIDs returns the live projects among projectIDs that belong to one of orgIDs,
	// ordered by lower(name), then id.
	ListByIDs(ctx context.Context, projectIDs []string, orgIDs []uuid.UUID) ([]*models.Project, error)
	// FindLabels returns the projects among projectIDs in any org. includeDeleted also returns
	// those scheduled for deletion, for labelling records written while they were live.
	FindLabels(ctx context.Context, projectIDs []string, includeDeleted bool) ([]models.Label, error)
	// FindNewestID returns the organization's newest project of the type, or "" when it has none.
	// liveOnly skips projects scheduled for deletion.
	FindNewestID(ctx context.Context, orgID uuid.UUID, projectType models.Type, liveOnly bool) (string, error)
	// ListInOrg returns a page of the organization's live projects by name, any type, and how
	// many match. A page past the end reports 0, as the TS store does.
	ListInOrg(ctx context.Context, orgID uuid.UUID, page models.OrgPage) ([]*models.Project, int, error)
	Search(ctx context.Context, search models.Search) (hits []models.SearchHit, totalCount int, err error)
	// ListDeleted returns the org's projects inside their grace period, soonest purge first.
	// An empty projectType lists every type.
	ListDeleted(ctx context.Context, orgID uuid.UUID, projectType models.Type, now time.Time) ([]models.DeletedProject, error)
	// CountWorkspaces counts the live projects that use workspace quota in the org and its sub-orgs.
	CountWorkspaces(ctx context.Context, orgID uuid.UUID) (int, error)

	// LockWorkspaceCount serialises workspace-limit checks of one org until the transaction ends.
	LockWorkspaceCount(ctx context.Context, orgID uuid.UUID) error
	Insert(ctx context.Context, project *models.Project) (*models.Project, error)
	Update(ctx context.Context, projectID string, update *models.Update) (*models.Project, error)
	FindVersion(ctx context.Context, projectID string) (*models.Revision, error)
	SoftDelete(ctx context.Context, project *models.Project) (*models.Project, error)
	Expire(ctx context.Context, project *models.Project) (*models.Project, error)
	Restore(ctx context.Context, projectID string, now time.Time) (*models.Project, error)
	Delete(ctx context.Context, projectID string) (*models.Project, error)
}
