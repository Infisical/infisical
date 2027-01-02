package proxyagenttest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
)

func TestFakeStore_Contract(t *testing.T) {
	f := NewFakeStore()
	RunStoreContract(t, f, func(*testing.T) (uuid.UUID, string) {
		rec := models.Record{ID: uuid.New(), ProjectID: uuid.NewString(), OrgID: uuid.NewString(), Type: models.TypeProxy, TokenVersion: 1, PollInterval: 45}
		f.Put(rec)
		return rec.ID, rec.OrgID
	})
}
