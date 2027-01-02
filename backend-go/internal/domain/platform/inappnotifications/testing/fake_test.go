package inappnotificationstest_test

import (
	"testing"

	"github.com/google/uuid"

	inappnotificationstest "github.com/infisical/api/internal/domain/platform/inappnotifications/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	newID := func(*testing.T) string { return uuid.NewString() }
	inappnotificationstest.RunStoreContract(t, inappnotificationstest.NewFakeStore(), inappnotificationstest.Fixtures{NewUser: newID, NewOrg: newID})
}
