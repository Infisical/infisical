package secretfoldertest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, func(t *testing.T) (uuid.UUID, uuid.UUID) {
		envID := uuid.New()
		return envID, fake.AddRoot(envID).ID()
	})
}
