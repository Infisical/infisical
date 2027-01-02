package mappingtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	runner := pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot)
	RunStoreContract(t, fake, runner, func(*testing.T) uuid.UUID { return uuid.New() })
}
