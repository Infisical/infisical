package legacypkialerttest_test

import (
	"testing"

	"github.com/google/uuid"

	legacypkialerttest "github.com/infisical/api/internal/domain/certificates/legacypkialert/testing"
)

type seeder struct{}

func (seeder) NewCollection(*testing.T) (string, uuid.UUID) { return uuid.NewString(), uuid.New() }

func TestFakeStoreContract(t *testing.T) {
	legacypkialerttest.RunStoreContract(t, legacypkialerttest.NewFakeStore(), seeder{})
}
