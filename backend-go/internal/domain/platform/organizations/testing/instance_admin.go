package organizationstest

import (
	"context"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
)

// SeedInstanceAdminMember records a user member as ListForInstanceAdmin reports it; the fake keeps no other memberships.
func (f *FakeStore) SeedInstanceAdminMember(orgID uuid.UUID, member models.InstanceAdminOrgMember) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.adminMembers == nil {
		f.adminMembers = map[uuid.UUID][]models.InstanceAdminOrgMember{}
	}
	f.adminMembers[orgID] = append(f.adminMembers[orgID], member)
}

func (f *FakeStore) ListForInstanceAdmin(_ context.Context, q models.InstanceAdminOrganizationsQuery) (models.InstanceAdminOrganizationPage, error) {
	named := f.views(func(v *models.View) bool { return containsFold(v.Name, q.Search) })
	slices.SortFunc(named, func(a, b models.View) int { return strings.Compare(a.Name, b.Name) })
	f.mu.Lock()
	defer f.mu.Unlock()
	listed := func(v models.View) bool { return v.RootOrgID == nil && len(f.adminMembers[v.ID]) > 0 }
	page := models.InstanceAdminOrganizationPage{Organizations: []models.InstanceAdminOrganization{}}
	for i, v := range named {
		if !listed(v) {
			continue
		}
		page.Total++
		if i >= q.Offset && i < q.Offset+q.Limit {
			page.Organizations = append(page.Organizations, models.InstanceAdminOrganization{
				View: v, Members: slices.Clone(f.adminMembers[v.ID]), Projects: []models.InstanceAdminOrgProject{},
			})
		}
	}
	return page, nil
}
