package appconnectiontest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, Fixtures{
		NewOrg: func(*testing.T) uuid.UUID { return uuid.New() },
		NewProject: func(_ *testing.T, orgID uuid.UUID) string {
			id := uuid.NewString()
			fake.Projects[id] = FakeProject{ID: id, Name: "project-" + id, Type: "secret-manager", Slug: id, OrgID: orgID}
			return id
		},
		NewGitHubApp: func(*testing.T, uuid.UUID) uuid.UUID {
			id := uuid.New()
			fake.GitHubApps[id] = true
			return id
		},
	})
}
