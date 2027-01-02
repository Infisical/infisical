// Package service is what products and Project Management call to read and write project rows.
// Spec: backend/src/domains/platform/projects/ce/services/projects.
//
// It holds no rules about who may do what: reads never check membership, and each write changes
// nothing and returns nil when the row is not in the state the write starts from. When to call
// them is Project Management's decision.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projects/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores are the stores a transaction binds.
type Stores struct {
	Projects store.Store
}

type Deps struct {
	Store store.Store
	Tx    pgtx.Runner[Stores]
}

type Service struct {
	logger *slog.Logger
	store  store.Store
	tx     pgtx.Runner[Stores]
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "projects")), store: deps.Store, tx: deps.Tx}
}

// FindProject returns a live project, nil when there is none.
func (s *Service) FindProject(ctx context.Context, projectID string) (*models.Project, error) {
	return s.store.FindByID(ctx, projectID)
}

// FindProjectBySlug returns the org's live project with the slug, nil when there is none.
func (s *Service) FindProjectBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error) {
	return s.store.FindBySlug(ctx, orgID, slug)
}

// GetProjectBySlug is FindProjectBySlug that refuses a missing project.
func (s *Service) GetProjectBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error) {
	project, err := s.store.FindBySlug(ctx, orgID, slug)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with slug %s not found", slug)
	}
	return project, nil
}

// ListProjectsByIDs does no access check: the caller picks the ids the actor may see.
func (s *Service) ListProjectsByIDs(ctx context.Context, projectIDs []string, orgIDs []uuid.UUID) ([]*models.Project, error) {
	return s.store.ListByIDs(ctx, projectIDs, orgIDs)
}

// FindProjectLabelsIncludingDeleted also labels projects scheduled for deletion, for records
// written while they were live.
func (s *Service) FindProjectLabelsIncludingDeleted(ctx context.Context, projectIDs []string) ([]models.Label, error) {
	return s.store.FindLabels(ctx, projectIDs, true)
}

// FindProjectNames skips projects scheduled for deletion and ids that do not exist.
func (s *Service) FindProjectNames(ctx context.Context, projectIDs []string) ([]models.Label, error) {
	return s.store.FindLabels(ctx, projectIDs, false)
}

// ListLiveProjectIDs returns, of these ids, the projects that exist and are not scheduled for
// deletion, in any organization.
func (s *Service) ListLiveProjectIDs(ctx context.Context, projectIDs []string) (map[string]bool, error) {
	labels, err := s.store.FindLabels(ctx, projectIDs, false)
	if err != nil {
		return nil, err
	}
	live := make(map[string]bool, len(labels))
	for _, label := range labels {
		live[label.ID] = true
	}
	return live, nil
}

// FindNewestProjectID returns "" when the organization has no project of the type.
func (s *Service) FindNewestProjectID(ctx context.Context, orgID uuid.UUID, projectType models.Type) (string, error) {
	return s.store.FindNewestID(ctx, orgID, projectType, false)
}

// FindNewestLiveProjectID skips projects scheduled for deletion.
func (s *Service) FindNewestLiveProjectID(ctx context.Context, orgID uuid.UUID, projectType models.Type) (string, error) {
	return s.store.FindNewestID(ctx, orgID, projectType, true)
}

// ListOrgProjects returns the organization's live projects by name, any type, member or not.
func (s *Service) ListOrgProjects(ctx context.Context, orgID uuid.UUID, page models.OrgPage) ([]*models.Project, int, error) {
	return s.store.ListInOrg(ctx, orgID, page)
}

func (s *Service) SearchProjects(ctx context.Context, search models.Search) ([]models.SearchHit, int, error) {
	return s.store.Search(ctx, search)
}

// CountWorkspaces includes sub-organizations.
func (s *Service) CountWorkspaces(ctx context.Context, orgID uuid.UUID) (int, error) {
	return s.store.CountWorkspaces(ctx, orgID)
}

func (s *Service) FindIncludingDeleted(ctx context.Context, projectID string) (*models.Project, error) {
	return s.store.FindIncludingDeleted(ctx, projectID)
}

func (s *Service) FindVersion(ctx context.Context, projectID string) (*models.Revision, error) {
	return s.store.FindVersion(ctx, projectID)
}

func (s *Service) UpdateProject(ctx context.Context, projectID string, update *models.Update) (*models.Project, error) {
	return s.store.Update(ctx, projectID, update)
}

// ListDeletedProjects lists every type when projectType is empty.
func (s *Service) ListDeletedProjects(ctx context.Context, orgID uuid.UUID, projectType models.Type) ([]models.DeletedProject, error) {
	return s.store.ListDeleted(ctx, orgID, projectType, time.Now())
}

func (s *Service) SoftDeleteProject(ctx context.Context, project *models.Project) (*models.Project, error) {
	return s.store.SoftDelete(ctx, project)
}

func (s *Service) ExpireDeletedProject(ctx context.Context, project *models.Project) (*models.Project, error) {
	return s.store.Expire(ctx, project)
}

// LockAndCountWorkspaces joins the caller's transaction, so the limit check is atomic with the
// write it guards.
func (s *Service) LockAndCountWorkspaces(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID) (int, error) {
	var count int
	err := s.tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Projects.LockWorkspaceCount(ctx, orgID); err != nil {
			return err
		}
		var err error
		count, err = st.Projects.CountWorkspaces(ctx, orgID)
		return err
	})
	return count, err
}

// InsertProject joins the caller's transaction. A chosen slug that a deleted project still holds
// is refused before the insert, because a failed insert would abort the transaction. Generated
// slugs carry a random suffix and need no check.
func (s *Service) InsertProject(ctx context.Context, tx *pgtx.Tx, in models.NewInput) (*models.Project, error) {
	var inserted *models.Project
	err := s.tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		now := time.Now()
		project := models.New(in, now)
		if project.HasChosenSlug() {
			_, holderDeleteAfter, err := st.Projects.FindSlugHolder(ctx, project.OrgID(), project.Slug())
			if err != nil {
				return err
			}
			if err := models.AssertSlugFree(project.Slug(), holderDeleteAfter, now); err != nil {
				return err
			}
		}
		var err error
		inserted, err = st.Projects.Insert(ctx, project)
		return err
	})
	return inserted, err
}

// RestoreProject joins the caller's transaction.
func (s *Service) RestoreProject(ctx context.Context, tx *pgtx.Tx, projectID string, now time.Time) (*models.Project, error) {
	var restored *models.Project
	err := s.tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		restored, err = st.Projects.Restore(ctx, projectID, now)
		return err
	})
	return restored, err
}

// DeleteProject joins the caller's transaction and removes the row for good.
func (s *Service) DeleteProject(ctx context.Context, tx *pgtx.Tx, projectID string) (*models.Project, error) {
	var deleted *models.Project
	err := s.tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		deleted, err = st.Projects.Delete(ctx, projectID)
		return err
	})
	return deleted, err
}
