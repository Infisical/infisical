package mcpgatewaytest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	f := NewFakeStore()
	RunStoreContract(t, f, func(_ *testing.T, orgID string) Project {
		if orgID == "" {
			orgID = uuid.NewString()
		}
		p := Project{ID: uuid.NewString(), OrgID: orgID}
		f.ProjectOrgs[p.ID] = orgID
		return p
	})
}
