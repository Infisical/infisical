package pkiresourceaccesstest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	pkiresourceaccesstest "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := pkiresourceaccesstest.NewFakeStore()
	pkiresourceaccesstest.RunStoreContract(t, fake, pkiresourceaccesstest.Fixtures{
		NewProject: func(*testing.T) (string, uuid.UUID) { return uuid.NewString(), uuid.New() },
		NewResource: func(_ *testing.T, project string, rt models.ResourceType, name string) string {
			return fake.AddResource(project, rt, name)
		},
		NewActor: func(*testing.T, uuid.UUID, models.MemberKind) uuid.UUID { return uuid.New() },
		AddOrgMember: func(_ *testing.T, org uuid.UUID, kind models.MemberKind, id uuid.UUID, active bool) {
			fake.AddOrgMember(org, kind, id, active)
		},
		AddProjectMember: func(_ *testing.T, org uuid.UUID, project string, kind models.MemberKind, id uuid.UUID, role models.RoleAssignment) {
			fake.AddProjectMember(org, project, kind, id, role)
		},
		AddGroupMember: func(_ *testing.T, group, id uuid.UUID) { fake.AddGroupMember(group, id) },
		AddResourceMember: func(_ *testing.T, scope models.Scope, kind models.MemberKind, id uuid.UUID, active bool, role models.RoleAssignment) uuid.UUID {
			return fake.AddResourceMember(scope, kind, id, active, role)
		},
	})
}
