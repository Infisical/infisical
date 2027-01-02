package appconnproviderstest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, func(_ *testing.T, rec models.Record) models.Record {
		rec.ID, rec.OrgID = uuid.New(), uuid.New()
		fake.Seed(rec)
		return rec
	})
}
