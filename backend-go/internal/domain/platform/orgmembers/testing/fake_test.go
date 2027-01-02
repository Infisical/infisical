package orgmemberstest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/store"
)

type fakeSeeder struct{ f *FakeStore }

func (fakeSeeder) NewOrg(*testing.T) uuid.UUID { return uuid.New() }

func (s fakeSeeder) AddMember(_ *testing.T, orgID uuid.UUID, firstName, role string) models.Member {
	m := models.Member{ID: uuid.New(), OrgID: orgID, Role: role, IsActive: true,
		User: models.User{ID: uuid.New(), Username: firstName, FirstName: &firstName, SuperAdmin: new(bool)}}
	s.f.AddMember(models.MemberDetail{Member: m})
	return m
}

func (s fakeSeeder) AddProject(_ *testing.T, orgID, userID uuid.UUID, name, projectType, role string) models.Project {
	p := models.Project{ID: uuid.NewString(), Name: name, Slug: name, OrgID: orgID,
		Environments: []models.Environment{{Name: "Development", Slug: "dev"}}}
	s.f.AddProject(store.ActorUser, userID, p)
	s.f.AddProjectMembership(orgID, models.ProjectMembership{ID: uuid.New(), ProjectID: p.ID, ProjectName: name,
		ProjectType: projectType, User: models.User{ID: userID}, Roles: []models.ProjectRole{{ID: uuid.New(), Role: role}}})
	return p
}

func TestFakeStore_Contract(t *testing.T) {
	f := NewFakeStore()
	RunStoreContract(t, f, fakeSeeder{f})
}

func (s fakeSeeder) AddGroupMember(_ *testing.T, orgID, userID uuid.UUID, groupName, role string) uuid.UUID {
	groupID := uuid.New()
	s.f.AddGroup(models.OrgGroup{ID: groupID, OrgID: orgID, Name: groupName, Slug: groupName, Role: role})
	s.f.AddGroupUserAccess(orgID, models.GroupUserAccess{User: models.User{ID: userID},
		Groups: []models.AccessGroup{{ID: groupID, Name: groupName, Slug: groupName, Roles: []models.GroupRole{{Role: role}}}}})
	return groupID
}
