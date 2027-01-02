package certificatetest

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, func(t *testing.T) Fixture {
		t.Helper()
		projectID, orgID := uuid.NewString(), uuid.New()
		s.AddProject(projectID, orgID)
		return Fixture{ProjectID: projectID, OrgID: orgID, MarkDeleted: func(_ *testing.T, id uuid.UUID, at time.Time) {
			s.MarkDeleted(id, at)
		}, NewApplication: func(*testing.T) uuid.UUID { return uuid.New() }}
	})
}
