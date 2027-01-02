package externalcatest_test

import (
	"testing"

	"github.com/google/uuid"

	externalcatest "github.com/infisical/api/internal/domain/certificates/externalca/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := externalcatest.NewFakeStore()
	externalcatest.RunStoreContract(t, s, externalcatest.Fixtures{
		NewProject: func(*testing.T) string { return uuid.NewString() },
		SeedAlert: func(_ *testing.T, projectID string, caIDs ...string) uuid.UUID {
			return s.SeedAlert(projectID, caIDs...)
		},
		AlertExists: func(_ *testing.T, id uuid.UUID) bool { return s.HasAlert(id) },
	})
}
