package organizationstest

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (f *FakeStore) views(matches func(*models.View) bool) []models.View {
	f.mu.Lock()
	defer f.mu.Unlock()
	result := []models.View{}
	for id := range f.orgs {
		view := f.orgs[id]
		if matches(&view) {
			result = append(result, view)
		}
	}
	return result
}

func directory(view *models.View) models.DirectoryEntry {
	return models.DirectoryEntry{ID: view.ID, Name: view.Name, Slug: view.Slug}
}

func orgName(view *models.View) models.OrganizationName {
	return models.OrganizationName{ID: view.ID, Name: view.Name, RootOrgID: view.RootOrgID}
}

func mfa(view *models.View) models.MfaSettings {
	return models.MfaSettings{ID: view.ID, EnforceMfa: view.EnforceMfa, AllowedMfaMethods: slices.Clone(view.AllowedMfaMethods), SsoMfaTrust: view.SsoMfaTrust}
}

func (f *FakeStore) FindOrganizationBySlug(_ context.Context, slug string) (*models.DirectoryEntry, error) {
	views := f.views(func(v *models.View) bool { return v.Slug == slug })
	if len(views) > 0 {
		entry := directory(&views[0])
		return &entry, nil
	}
	return nil, nil //nolint:nilnil // absent row
}

func (f *FakeStore) ListOrganizations(_ context.Context, ids []uuid.UUID, _ pgtx.ReadFrom) ([]models.DirectoryEntry, error) {
	views := f.views(func(v *models.View) bool { return slices.Contains(ids, v.ID) })
	result := make([]models.DirectoryEntry, len(views))
	for i := range views {
		result[i] = directory(&views[i])
	}
	return result, nil
}

func (f *FakeStore) findOrganization(matches func(*models.View) bool) (*models.Organization, error) {
	views := f.views(matches)
	if len(views) > 0 {
		return restoreView(&views[0]), nil
	}
	return nil, nil //nolint:nilnil // absent row
}

func (f *FakeStore) FindRootOrganization(_ context.Context, id uuid.UUID) (*models.Organization, error) {
	return f.findOrganization(func(v *models.View) bool { return v.ID == id && v.RootOrgID == nil })
}

func (f *FakeStore) FindRootOrganizationBySlug(_ context.Context, slug string) (*models.Organization, error) {
	return f.findOrganization(func(v *models.View) bool { return v.Slug == slug && v.RootOrgID == nil })
}

func (f *FakeStore) FindCreatedAt(ctx context.Context, id uuid.UUID) (*time.Time, error) {
	view, err := f.FindView(ctx, id, pgtx.Replica)
	if view == nil || err != nil {
		return nil, err
	}
	return &view.CreatedAt, nil
}

func (f *FakeStore) FindRootMfaSettings(ctx context.Context, id uuid.UUID) (*models.MfaSettings, error) {
	root, err := f.FindRootOrgID(ctx, id)
	if root == nil || err != nil {
		return nil, err
	}
	view, err := f.FindView(ctx, *root, pgtx.Replica)
	if view == nil || err != nil {
		return nil, err
	}
	settings := mfa(view)
	return &settings, nil
}

func (f *FakeStore) FindOrganizationSettings(ctx context.Context, id uuid.UUID) (*models.Settings, error) {
	view, err := f.FindView(ctx, id, pgtx.Replica)
	if view == nil || err != nil {
		return nil, err
	}
	return &models.Settings{
		ID: view.ID, Name: view.Name, RootOrgID: view.RootOrgID, McpEnabled: view.McpEnabled,
		UserTokenExpiration: view.UserTokenExpiration, EnforceMfa: view.EnforceMfa,
		AllowedMfaMethods: slices.Clone(view.AllowedMfaMethods), SsoMfaTrust: view.SsoMfaTrust,
		RequireGatewayPools: view.RequireGatewayPools,
	}, nil
}

func (f *FakeStore) FindAiSettings(_ context.Context, id uuid.UUID) (*models.AiSettings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.orgs[id]; !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	settings := cloneAiSettings(f.ai[id])
	return &settings, nil
}

func cloneAiSettings(settings models.AiSettings) models.AiSettings {
	if settings.ConnectionID != nil {
		value := *settings.ConnectionID
		settings.ConnectionID = &value
	}
	if settings.Model != nil {
		value := *settings.Model
		settings.Model = &value
	}
	return settings
}

func (f *FakeStore) UpdateAiSettings(_ context.Context, id uuid.UUID, settings models.AiSettings) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.orgs[id]; !ok {
		return false, nil
	}
	f.ai[id] = cloneAiSettings(settings)
	view := f.orgs[id]
	view.UpdatedAt = time.Now().UTC()
	f.orgs[id] = view
	return true, nil
}

func (f *FakeStore) ListMfaEnforcingRoots(ctx context.Context, ids []uuid.UUID) ([]models.MfaSettings, error) {
	result := []models.MfaSettings{}
	seen := map[uuid.UUID]bool{}
	for _, id := range ids {
		settings, err := f.FindRootMfaSettings(ctx, id)
		if err != nil {
			return nil, err
		}
		if settings != nil && settings.EnforceMfa && !seen[settings.ID] {
			seen[settings.ID] = true
			result = append(result, *settings)
		}
	}
	return result, nil
}

func (f *FakeStore) FindUserTokenExpiration(ctx context.Context, id uuid.UUID) (*string, error) {
	view, err := f.FindView(ctx, id, pgtx.Replica)
	if view == nil || err != nil {
		return nil, err
	}
	return view.UserTokenExpiration, nil
}

func (f *FakeStore) orgNames(matches func(*models.View) bool) []models.OrganizationName {
	views := f.views(matches)
	result := make([]models.OrganizationName, len(views))
	for i := range views {
		result[i] = orgName(&views[i])
	}
	return result
}

func (f *FakeStore) ListOrgNames(_ context.Context, ids []uuid.UUID, _ pgtx.ReadFrom) ([]models.OrganizationName, error) {
	return f.orgNames(func(v *models.View) bool { return slices.Contains(ids, v.ID) }), nil
}

func (f *FakeStore) ListAllOrgNames(_ context.Context) ([]models.OrganizationName, error) {
	return f.orgNames(func(*models.View) bool { return true }), nil
}

func (f *FakeStore) ListOrgTreeNames(ctx context.Context, id uuid.UUID) ([]models.OrganizationName, error) {
	root, err := f.FindRootOrgID(ctx, id)
	if root == nil || err != nil {
		return []models.OrganizationName{}, err
	}
	return f.orgNames(func(v *models.View) bool { return v.ID == *root || belongsTo(v.RootOrgID, *root) }), nil
}

func (f *FakeStore) ListRootOrgTrees(ctx context.Context, ids []uuid.UUID, _ pgtx.ReadFrom) ([]models.OrgTree, error) {
	roots := f.views(func(v *models.View) bool { return v.RootOrgID == nil && slices.Contains(ids, v.ID) })
	trees := make([]models.OrgTree, 0, len(roots))
	for i := range roots {
		root := &roots[i]
		names, err := f.ListOrgTreeNames(ctx, root.ID)
		if err != nil {
			return nil, err
		}
		tree := models.OrgTree{ID: root.ID, Name: root.Name, OrgIDs: []uuid.UUID{root.ID}}
		for _, entry := range names {
			if entry.ID != root.ID {
				tree.OrgIDs = append(tree.OrgIDs, entry.ID)
			}
		}
		trees = append(trees, tree)
	}
	return trees, nil
}

func containsFold(value, term string) bool {
	return strings.Contains(strings.ToLower(value), strings.ToLower(term))
}

func viewPage(views []models.View, limit, offset int, descending bool) ([]models.View, error) {
	if limit < 0 || offset < 0 {
		return nil, errutil.DatabaseErr("Failed to query organizations")
	}
	slices.SortFunc(views, func(a, b models.View) int {
		if descending {
			return cmp.Compare(b.Name, a.Name)
		}
		return cmp.Compare(a.Name, b.Name)
	})
	offset = min(offset, len(views))
	return views[offset : offset+min(limit, len(views)-offset)], nil
}

func (f *FakeStore) ListRootOrganizations(_ context.Context, q models.RootOrganizationsQuery) (models.OrganizationPage, error) {
	views := f.views(func(v *models.View) bool {
		return v.RootOrgID == nil && (containsFold(v.Name, q.Search) || containsFold(v.Slug, q.Search))
	})
	result := models.OrganizationPage{TotalCount: len(views), Organizations: []models.DirectoryEntry{}}
	page, err := viewPage(views, q.Limit, q.Offset, false)
	if err != nil {
		return result, err
	}
	for i := range page {
		result.Organizations = append(result.Organizations, directory(&page[i]))
	}
	return result, nil
}

func belongsTo(id *uuid.UUID, expected uuid.UUID) bool { return id != nil && *id == expected }

func (f *FakeStore) FindSubOrganization(_ context.Context, rootID, id uuid.UUID) (*models.Organization, error) {
	return f.findOrganization(func(v *models.View) bool { return belongsTo(v.RootOrgID, rootID) && v.ID == id })
}

func (f *FakeStore) FindSubOrganizationBySlug(_ context.Context, parentID uuid.UUID, slug string) (*models.Organization, error) {
	return f.findOrganization(func(v *models.View) bool { return belongsTo(v.ParentOrgID, parentID) && v.Slug == slug })
}

func (f *FakeStore) FindSubOrganizationInRootBySlug(_ context.Context, rootID uuid.UUID, slug string) (*models.Organization, error) {
	return f.findOrganization(func(v *models.View) bool { return belongsTo(v.RootOrgID, rootID) && v.Slug == slug })
}

func (f *FakeStore) CountSubOrganizations(_ context.Context, rootID uuid.UUID) (int, error) {
	return len(f.views(func(v *models.View) bool { return belongsTo(v.RootOrgID, rootID) })), nil
}

func (f *FakeStore) ListSubOrganizations(_ context.Context, q models.SubOrgQuery, orgIDs []uuid.UUID) (models.SubOrgPage, error) {
	views := f.views(func(v *models.View) bool {
		return belongsTo(v.RootOrgID, q.RootOrgID) && (orgIDs == nil || slices.Contains(orgIDs, v.ID)) && containsFold(v.Name, q.Search)
	})
	result := models.SubOrgPage{TotalCount: len(views), SubOrgs: []*models.Organization{}}
	page, err := viewPage(views, q.PageSize(), q.Offset, q.Order == models.SubOrgDescending)
	if err != nil {
		return result, err
	}
	for i := range page {
		result.SubOrgs = append(result.SubOrgs, restoreView(&page[i]))
	}
	return result, nil
}

func (f *FakeStore) RenameSubOrganization(_ context.Context, id uuid.UUID, changes models.SubOrgRename) (*models.Organization, error) {
	if changes.Name == nil && changes.Slug == nil {
		return nil, errutil.DatabaseErr("Failed to query organizations")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	view, ok := f.orgs[id]
	if !ok || view.RootOrgID == nil {
		return nil, nil //nolint:nilnil // no sub-organization matched
	}
	if changes.Name != nil {
		view.Name = *changes.Name
	}
	if changes.Slug != nil {
		view.Slug = *changes.Slug
	}
	view.UpdatedAt = time.Now().UTC()
	f.orgs[id] = view
	return restoreView(&view), nil
}
