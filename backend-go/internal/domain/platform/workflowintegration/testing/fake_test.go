package workflowintegrationtest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFake_Contract(t *testing.T) {
	fake := NewFake()
	RunStoreContract(t, fake, Orgs{
		NewOrg: func(*testing.T) string { return uuid.NewString() },
		NewSubOrg: func(_ *testing.T, rootOrgID string) string {
			sub := uuid.NewString()
			fake.SetRootOrg(sub, rootOrgID)
			return sub
		},
	})
}
