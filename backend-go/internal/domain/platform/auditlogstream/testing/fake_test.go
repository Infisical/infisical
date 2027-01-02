package auditlogstreamtest_test

import (
	"testing"

	"github.com/google/uuid"

	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	auditlogstreamtest.RunStoreContract(t, auditlogstreamtest.NewFakeStore(), func(*testing.T) uuid.UUID { return uuid.New() })
}
