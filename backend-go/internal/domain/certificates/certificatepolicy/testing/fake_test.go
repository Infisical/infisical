package certificatepolicytest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
)

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, func(t *testing.T) Fixture {
		t.Helper()
		orgID, projectID := uuid.New(), uuid.NewString()
		s.AddProject(projectID, orgID)
		return Fixture{
			OrgID:     orgID,
			ProjectID: projectID,
			AddProfile: func(_ *testing.T, policyID uuid.UUID, p store.BoundProfile) {
				p.ID = uuid.NewString()
				s.AddProfile(policyID, p, false)
			},
		}
	})
}
