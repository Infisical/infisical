package certrequesttest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
)

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, func(t *testing.T) Fixture {
		return Fixture{ProjectID: uuid.NewString(), AddMetadata: func(t *testing.T, id uuid.UUID, key, value string) {
			existing, _ := s.ListMetadata(t.Context(), id)
			s.SetMetadata(id, append(existing, models.MetadataEntry{Key: key, Value: value}))
		}}
	})
}
