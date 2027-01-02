package pkicollectiontest_test

import (
	"testing"

	"github.com/google/uuid"

	pkicollectiontest "github.com/infisical/api/internal/domain/certificates/pkicollection/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	pkicollectiontest.RunStoreContract(t, pkicollectiontest.NewFakeStore(), func(*testing.T) pkicollectiontest.Fixtures {
		return pkicollectiontest.Fixtures{ProjectID: uuid.NewString(), CAID: uuid.New(), CertIDs: [2]uuid.UUID{uuid.New(), uuid.New()}}
	})
}
