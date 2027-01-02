package identityauthtemplatetest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
)

func TestFakeStore_Contract(t *testing.T) {
	f := NewFakeStore()
	RunStoreContract(t, f, f, Fixtures{
		NewOrg: func(*testing.T) string { return uuid.NewString() },
		LinkedOIDC: func(_ *testing.T, orgID, templateID, name string) string {
			id := uuid.NewString()
			f.AddConfig(&FakeConfig{AuthMethod: string(models.MethodOIDC), OrgID: orgID, TemplateID: &templateID, Usage: store.Usage{IdentityID: id, IdentityName: name}})
			return id
		},
	})
}
