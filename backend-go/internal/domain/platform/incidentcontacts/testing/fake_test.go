package incidentcontactstest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, Fixtures{
		NewOrg:    func(*testing.T) uuid.UUID { return fake.NewOrg() },
		NewSubOrg: func(_ *testing.T, rootOrgID uuid.UUID) uuid.UUID { return fake.NewSubOrg(rootOrgID) },
	})
}
