package resourceauthtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

func TestFakeStores_Contract(t *testing.T) {
	fake := NewFakeStores()
	RunStoreContract(t, Stores{Bindings: fake.Bindings(), EnrollmentTokens: fake.EnrollmentTokens(), IdentityNames: fake.IdentityNames()}, Fixtures{
		NewResource: func(*testing.T) (models.ResourceRef, string) {
			return models.ResourceRef{Type: models.ResourceRelay, ID: uuid.NewString()}, uuid.NewString()
		},
		NewGateway:     func(*testing.T) string { return uuid.NewString() },
		NewGatewayPool: func(*testing.T) string { return uuid.NewString() },
		NewIdentity: func(_ *testing.T, name string) string {
			id := uuid.NewString()
			fake.AddIdentity(id, name)
			return id
		},
	})
}
