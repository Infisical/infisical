package resourceauthtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, fake, Fixtures{
		NewBinding: func(_ *testing.T, method models.MethodType) (models.Binding, string) {
			return fake.AddBinding(models.ResourceRelay, method), uuid.NewString()
		},
	})
}
