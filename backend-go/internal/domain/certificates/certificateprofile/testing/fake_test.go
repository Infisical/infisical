package certificateprofiletest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
)

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, func(t *testing.T) Fixture {
		t.Helper()
		orgID, projectID := uuid.New(), uuid.NewString()
		s.AddProject(projectID, orgID)
		policy := models.PolicySummary{ID: uuid.New(), ProjectID: projectID, Name: "policy-" + projectID[:8]}
		s.AddPolicy(policy)
		return Fixture{OrgID: orgID, ProjectID: projectID, Policy: policy, AddProfile: func(_ *testing.T, r models.Record) { s.AddProfile(r) }}
	})
}
