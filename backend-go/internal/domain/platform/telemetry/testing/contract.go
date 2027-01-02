package telemetrytest

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/platform/telemetry/store"
)

// RunStoreContract checks the counts against an instance that may already hold other orgs, so
// every claim is about what one added org changes.
func RunStoreContract(t *testing.T, s store.Store, add func(t *testing.T, fixture Fixture) (orgID string)) {
	t.Helper()
	read := func(t *testing.T) *models.InstanceStats {
		t.Helper()
		stats, err := s.InstanceStats(t.Context())
		if err != nil {
			t.Fatalf("InstanceStats: %v", err)
		}
		return stats
	}

	before := read(t)
	orgID := add(t, Fixture{
		OrgName: "Contract Org", Users: 2, GhostUsers: 1,
		ProjectTypes:   []string{"secret-manager", "secret-manager", "kms"},
		CustomOrgRoles: 1, BuiltInOrgRoles: 1,
	})
	after := read(t)

	t.Run("counts grow by what the org holds", func(t *testing.T) {
		for property, want := range map[string]int{"users": 2, "projects": 3, "customOrgRoles": 1} {
			if got := after.Counts[property] - before.Counts[property]; got != want {
				t.Errorf("%s grew by %d, want %d", property, got, want)
			}
		}
	})

	t.Run("projects are split by type", func(t *testing.T) {
		for projectType, want := range map[string]int{"secret-manager": 2, "kms": 1} {
			got := after.Breakdowns["projectTypeBreakdown"][projectType] - before.Breakdowns["projectTypeBreakdown"][projectType]
			if got != want {
				t.Errorf("%s projects grew by %d, want %d", projectType, got, want)
			}
		}
	})

	t.Run("the org is listed with its own users and projects", func(t *testing.T) {
		if len(after.Organizations) != len(before.Organizations)+1 {
			t.Fatalf("organizations = %d, want %d", len(after.Organizations), len(before.Organizations)+1)
		}
		for _, org := range after.Organizations {
			if org.OrgID != orgID {
				continue
			}
			if org.Name != "Contract Org" || org.Users != 2 || org.Projects != 3 {
				t.Errorf("org = %+v, want Contract Org with 2 users and 3 projects", org)
			}
			return
		}
		t.Errorf("org %s is not listed", orgID)
	})
}
