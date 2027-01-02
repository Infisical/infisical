package auditreporttest_test

import (
	"testing"

	"github.com/google/uuid"

	auditreporttest "github.com/infisical/api/internal/domain/secretsmanager/auditreport/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	auditreporttest.RunStoreContract(t, auditreporttest.NewFakeStore(), func(*testing.T) auditreporttest.Scope {
		return auditreporttest.Scope{ProjectID: uuid.NewString(), OrgID: uuid.NewString(), UserID: uuid.NewString()}
	})
}
