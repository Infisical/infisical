package acmetest_test

import (
	"testing"

	"github.com/google/uuid"

	acmetest "github.com/infisical/api/internal/domain/certificates/acme/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := acmetest.NewFakeStore()
	acmetest.RunStoreContract(t, s, func(*testing.T) acmetest.Profile {
		p := acmetest.Profile{ID: uuid.New(), ProjectID: uuid.NewString()}
		s.Profiles[p.ID] = p.ProjectID
		return p
	})
}
