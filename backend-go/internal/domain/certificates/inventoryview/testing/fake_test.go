package inventoryviewtest_test

import (
	"testing"

	"github.com/google/uuid"

	inventoryviewtest "github.com/infisical/api/internal/domain/certificates/inventoryview/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	inventoryviewtest.RunStoreContract(t, inventoryviewtest.NewFakeStore(), func(*testing.T) inventoryviewtest.Fixture {
		return inventoryviewtest.Fixture{ProjectID: uuid.NewString(), Alice: uuid.New(), Bob: uuid.New(), ApplicationID: uuid.New()}
	})
}
