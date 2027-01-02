package inappnotificationstest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	inappnotificationstest "github.com/infisical/api/internal/domain/platform/inappnotifications/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestFakeStore_Contract(t *testing.T) {
	newID := func(*testing.T) string { return uuid.NewString() }
	fake := inappnotificationstest.NewFakeStore()
	tx := pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot)
	inappnotificationstest.RunStoreContract(t, fake, tx, inappnotificationstest.Fixtures{NewUser: newID, NewOrg: newID})
}
