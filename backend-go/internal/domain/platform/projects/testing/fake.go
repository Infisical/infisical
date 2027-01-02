// Package projectstest holds the in-memory project store and the contract every store must pass.
package projectstest

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projects/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// FakeStore is an in-memory store.Store. Tests seed the facts other domains own (sub-orgs,
// memberships, who deleted a project) with its Add* methods.
type FakeStore struct {
	mu            sync.Mutex
	projects      map[string]models.Record
	rootOrgs      map[uuid.UUID]uuid.UUID
	directMembers map[string]map[uuid.UUID]bool
	groupMembers  map[string]map[uuid.UUID]bool
	deleters      map[uuid.UUID]models.DeletedByView
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		projects: map[string]models.Record{}, rootOrgs: map[uuid.UUID]uuid.UUID{},
		directMembers: map[string]map[uuid.UUID]bool{}, groupMembers: map[string]map[uuid.UUID]bool{},
		deleters: map[uuid.UUID]models.DeletedByView{},
	}
}

// AddSubOrg records orgID as a sub-organization of rootOrgID.
func (f *FakeStore) AddSubOrg(orgID, rootOrgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rootOrgs[orgID] = rootOrgID
}

// AddMember makes memberID a member of the project, directly or through a group.
func (f *FakeStore) AddMember(projectID string, memberID uuid.UUID, direct bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	target := f.groupMembers
	if direct {
		target = f.directMembers
	}
	if target[projectID] == nil {
		target[projectID] = map[uuid.UUID]bool{}
	}
	target[projectID][memberID] = true
}

// AddDeleter records the user or identity a deleted project's listing shows.
func (f *FakeStore) AddDeleter(by models.DeletedByView) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleters[by.ID] = by
}

// Snapshot copies the stored projects; the returned func puts them back. It is the snapshot a
// pgtx.NewInMemoryRunner needs, and how a test asserts a rejection changed nothing.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[string]models.Record, len(f.projects))
	for id, rec := range f.projects {
		saved[id] = rec
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.projects = saved
	}
}

// Records returns every stored project, deleted ones included, ordered by id.
func (f *FakeStore) Records() []models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]models.Record, 0, len(f.projects))
	for _, rec := range f.projects {
		out = append(out, rec)
	}
	slices.SortFunc(out, func(a, b models.Record) int { return cmp.Compare(a.ID, b.ID) })
	return out
}

func (f *FakeStore) FindByID(_ context.Context, projectID string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.projects[projectID]
	if !ok || rec.DeleteAfter != nil {
		return nil, nil //nolint:nilnil // see store.Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) FindBySlug(_ context.Context, orgID uuid.UUID, slug string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.projects {
		if rec.OrgID == orgID && rec.Slug == slug && rec.DeleteAfter == nil {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) FindIncludingDeleted(_ context.Context, projectID string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.projects[projectID]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) FindSlugHolder(_ context.Context, orgID uuid.UUID, slug string) (bool, *time.Time, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.projects {
		if rec.OrgID == orgID && rec.Slug == slug {
			return true, rec.DeleteAfter, nil
		}
	}
	return false, nil, nil
}

func (f *FakeStore) ListByIDs(_ context.Context, projectIDs []string, orgIDs []uuid.UUID) ([]*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Project{}
	for _, rec := range f.projects {
		if rec.DeleteAfter == nil && slices.Contains(projectIDs, rec.ID) && slices.Contains(orgIDs, rec.OrgID) {
			out = append(out, models.Restore(rec))
		}
	}
	slices.SortFunc(out, func(a, b *models.Project) int {
		return cmp.Or(cmp.Compare(strings.ToLower(a.Name()), strings.ToLower(b.Name())), cmp.Compare(a.ID(), b.ID()))
	})
	return out, nil
}

func (f *FakeStore) Search(_ context.Context, search models.Search) ([]models.SearchHit, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matched []models.Record
	for _, rec := range f.projects {
		switch {
		case rec.OrgID != search.OrgID || rec.DeleteAfter != nil:
		case search.Type != "" && rec.Type != search.Type:
		case search.Name != "" && !strings.Contains(strings.ToLower(rec.Name), strings.ToLower(search.Name)):
		case len(search.ProjectIDs) > 0 && !slices.Contains(search.ProjectIDs, rec.ID):
		default:
			matched = append(matched, rec)
		}
	}
	slices.SortFunc(matched, func(a, b models.Record) int {
		primary := cmp.Compare(a.Name, b.Name)
		if search.SortBy == models.SearchSortCreatedAt {
			primary = a.CreatedAt.Compare(b.CreatedAt)
		}
		if search.Descending {
			primary = -primary
		}
		return cmp.Or(primary, cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID, b.ID))
	})
	total := len(matched)
	start := min(search.Offset, total)
	end := min(start+search.Limit, total)
	hits := make([]models.SearchHit, 0, end-start)
	for _, rec := range matched[start:end] {
		direct := f.directMembers[rec.ID][search.Member.ID]
		hits = append(hits, models.SearchHit{
			Project: models.Restore(rec), IsDirectMember: direct,
			IsMember: direct || f.groupMembers[rec.ID][search.Member.ID],
		})
	}
	return hits, total, nil
}

func (f *FakeStore) ListDeleted(_ context.Context, orgID uuid.UUID, projectType models.Type, now time.Time) ([]models.DeletedProject, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.DeletedProject{}
	for _, rec := range f.projects {
		if rec.OrgID != orgID || rec.DeleteAfter == nil || !rec.DeleteAfter.After(now) || rec.SoftDeletedAt == nil {
			continue
		}
		if projectType != "" && rec.Type != projectType {
			continue
		}
		d := models.DeletedProject{ID: rec.ID, Name: rec.Name, Type: rec.Type, DeleteAfter: *rec.DeleteAfter, SoftDeletedAt: *rec.SoftDeletedAt}
		if rec.DeletedByActorID != nil {
			if by, ok := f.deleters[*rec.DeletedByActorID]; ok {
				d.DeletedBy = &by
			}
		}
		out = append(out, d)
	}
	slices.SortFunc(out, func(a, b models.DeletedProject) int { return a.DeleteAfter.Compare(b.DeleteAfter) })
	return out, nil
}

var uncountedTypes = []models.Type{
	models.TypeCertificateManager, models.TypeSecretScanning, models.TypePAM, models.TypeAgentVault,
	models.TypeIacManagement, "ssh", "ai",
}

func (f *FakeStore) CountWorkspaces(_ context.Context, orgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.projects {
		inOrg := rec.OrgID == orgID || f.rootOrgs[rec.OrgID] == orgID
		if inOrg && rec.DeleteAfter == nil && !slices.Contains(uncountedTypes, rec.Type) {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) LockWorkspaceCount(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) Insert(_ context.Context, project *models.Project) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := project.Record()
	if len(rec.Name) > 255 || len(rec.Slug) > 255 {
		return nil, errutil.BadRequest("One or more fields exceed the allowed length. Please shorten and try again.")
	}
	for _, other := range f.projects {
		if other.OrgID == rec.OrgID && other.Slug == rec.Slug {
			return nil, errutil.BadRequest(`A project with the slug "%s" already exists in your organization. Please choose a different name or slug.`, rec.Slug)
		}
	}
	f.projects[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) FindVersion(_ context.Context, id string) (*models.Revision, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.projects[id]
	if !ok {
		return nil, nil
	}
	return &models.Revision{UpdatedAt: r.UpdatedAt, DeleteAfter: r.DeleteAfter}, nil
}

func (f *FakeStore) Update(_ context.Context, id string, u *models.Update) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.projects[id]
	if !ok || r.DeleteAfter != nil {
		return nil, nil
	}
	now := time.Now()
	if u.Slug != nil {
		for _, other := range f.projects {
			if other.ID == id || other.OrgID != r.OrgID || other.Slug != *u.Slug {
				continue
			}
			if err := models.AssertSlugFree(*u.Slug, other.DeleteAfter, now); err != nil {
				return nil, err
			}
			return nil, errutil.BadRequest(`Failed to update project. A project with the slug "%s" already exists in your organization. Please choose a different slug.`, *u.Slug)
		}
	}
	p := models.Restore(r)
	p.ApplyUpdate(u, now)
	f.projects[id] = p.Record()
	return p, nil
}

func (f *FakeStore) SoftDelete(_ context.Context, project *models.Project) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := project.Record()
	rec, ok := f.projects[next.ID]
	if !ok || rec.DeleteAfter != nil {
		return nil, nil //nolint:nilnil // see store.Store
	}
	rec.DeleteAfter, rec.SoftDeletedAt, rec.Slug = next.DeleteAfter, next.SoftDeletedAt, next.Slug
	rec.DeletedByActorType, rec.DeletedByActorID = next.DeletedByActorType, next.DeletedByActorID
	f.projects[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Expire(_ context.Context, project *models.Project) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := project.Record()
	rec, ok := f.projects[next.ID]
	if !ok || rec.DeleteAfter == nil {
		return nil, nil //nolint:nilnil // see store.Store
	}
	rec.DeleteAfter, rec.Slug = next.DeleteAfter, next.Slug
	f.projects[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Restore(_ context.Context, projectID string, now time.Time) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.projects[projectID]
	if !ok || rec.DeleteAfter == nil || !rec.DeleteAfter.After(now) {
		return nil, nil //nolint:nilnil // see store.Store
	}
	rec.DeleteAfter, rec.SoftDeletedAt, rec.DeletedByActorType, rec.DeletedByActorID = nil, nil, nil, nil
	f.projects[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, projectID string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.projects[projectID]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	delete(f.projects, projectID)
	return models.Restore(rec), nil
}

func (f *FakeStore) FindLabels(_ context.Context, projectIDs []string, includeDeleted bool) ([]models.Label, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Label{}
	for _, rec := range f.projects {
		if slices.Contains(projectIDs, rec.ID) && (includeDeleted || rec.DeleteAfter == nil) {
			out = append(out, models.Label{ID: rec.ID, Name: rec.Name, Type: rec.Type, OrgID: rec.OrgID})
		}
	}
	return out, nil
}

func (f *FakeStore) FindNewestID(_ context.Context, orgID uuid.UUID, projectType models.Type, liveOnly bool) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var newest *models.Record
	for _, rec := range f.projects {
		if rec.OrgID != orgID || rec.Type != projectType || (liveOnly && rec.DeleteAfter != nil) {
			continue
		}
		if newest == nil || rec.CreatedAt.After(newest.CreatedAt) {
			newest = &rec
		}
	}
	if newest == nil {
		return "", nil
	}
	return newest.ID, nil
}

func (f *FakeStore) ListInOrg(_ context.Context, orgID uuid.UUID, page models.OrgPage) ([]*models.Project, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	matched := []*models.Project{}
	for _, rec := range f.projects {
		if rec.OrgID == orgID && rec.DeleteAfter == nil && strings.Contains(strings.ToLower(rec.Name), strings.ToLower(page.Search)) {
			matched = append(matched, models.Restore(rec))
		}
	}
	slices.SortFunc(matched, func(a, b *models.Project) int { return cmp.Compare(a.Name(), b.Name()) })
	total := len(matched)
	if page.Offset >= total {
		return []*models.Project{}, 0, nil
	}
	matched = matched[page.Offset:]
	if page.Limit > 0 && page.Limit < len(matched) {
		matched = matched[:page.Limit]
	}
	return matched, total, nil
}
