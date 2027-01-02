package auditlogtest_test

import (
	"testing"

	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	auditlogtest.RunStoreContract(t, auditlogtest.NewFakeStore())
}
