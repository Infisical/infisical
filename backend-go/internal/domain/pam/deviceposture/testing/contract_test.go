package deviceposturetest_test

import (
	"testing"

	"github.com/google/uuid"

	deviceposturetest "github.com/infisical/api/internal/domain/pam/deviceposture/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	deviceposturetest.RunStoreContract(t, deviceposturetest.NewFakeStore(), func(*testing.T) deviceposturetest.Owner {
		return deviceposturetest.Owner{ProjectID: "project", AccountID: uuid.New(), UserID: uuid.New()}
	})
}
