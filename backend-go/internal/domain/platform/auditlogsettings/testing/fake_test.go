package auditlogsettingstest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, Fixtures{
		NewOrganization: func(_ *testing.T, usesNewPrivilegeSystem bool) string {
			id := uuid.NewString()
			fake.AddOrganization(id, store.Organization{UsesNewPrivilegeSystem: usesNewPrivilegeSystem})
			return id
		},
		NewProject: func(_ *testing.T, orgID, name string) string {
			id := uuid.NewString()
			fake.AddProject(id, store.Project{OrgID: orgID, Name: name})
			return id
		},
	})
}
