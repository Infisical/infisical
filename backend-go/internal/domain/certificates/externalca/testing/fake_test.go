package externalcatest_test

import (
	"testing"

	"github.com/google/uuid"

	externalcatest "github.com/infisical/api/internal/domain/certificates/externalca/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	externalcatest.RunStoreContract(t, externalcatest.NewFakeStore(), func(*testing.T) string { return uuid.NewString() })
}
