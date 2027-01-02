package projectstest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, Fixtures{
		NewOrg: func(*testing.T) uuid.UUID { return uuid.New() },
		NewSubOrg: func(_ *testing.T, rootOrgID uuid.UUID) uuid.UUID {
			orgID := uuid.New()
			fake.AddSubOrg(orgID, rootOrgID)
			return orgID
		},
		NewUserMember: func(_ *testing.T, _ uuid.UUID, projectID string) uuid.UUID {
			userID := uuid.New()
			fake.AddMember(projectID, userID, true)
			return userID
		},
	})
}
