package orgstatstest

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
	"github.com/infisical/api/internal/domain/platform/orgstats/store"
)

// RunStoreContract checks the scoping every count shares: the organization's own projects, of the
// product, not pending deletion. newOrg returns a new organization ID and addProject inserts a
// project with its environments.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T) string, addProject func(t *testing.T, project FakeProject)) {
	t.Helper()
	orgID, otherOrgID := newOrg(t), newOrg(t)

	empty, err := s.Stats(t.Context(), orgID)
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if len(empty.ProjectsByType) != 0 || empty.Environments != 0 || empty.Secrets != 0 || empty.KMSKeys != 0 {
		t.Fatalf("an empty organization has stats: %+v", empty)
	}

	addProject(t, FakeProject{OrgID: orgID, Type: models.ProjectTypeSecretManager, Environments: 2})
	addProject(t, FakeProject{OrgID: orgID, Type: models.ProjectTypeSecretManager, Environments: 1})
	addProject(t, FakeProject{OrgID: orgID, Type: models.ProjectTypeKMS, Environments: 4})
	addProject(t, FakeProject{OrgID: orgID, Type: models.ProjectTypeSecretManager, Environments: 8, PendingDeletion: true})
	addProject(t, FakeProject{OrgID: otherOrgID, Type: models.ProjectTypeSecretManager, Environments: 16})

	stats, err := s.Stats(t.Context(), orgID)
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if got := stats.ProjectsByType[models.ProjectTypeSecretManager]; got != 2 {
		t.Errorf("secret manager projects = %d, want 2", got)
	}
	if got := stats.ProjectsByType[models.ProjectTypeKMS]; got != 1 {
		t.Errorf("kms projects = %d, want 1", got)
	}
	if _, has := stats.ProjectsByType[models.ProjectTypePAM]; has {
		t.Error("a product without projects has an entry")
	}
	// Environments of another product's project, a project pending deletion and another org are out.
	if stats.Environments != 3 {
		t.Errorf("environments = %d, want 3", stats.Environments)
	}
	if stats.ScanningFindings != 0 {
		t.Errorf("Stats counted findings: %d", stats.ScanningFindings)
	}
	if findings, err := s.ScanningFindings(t.Context(), orgID); err != nil || findings != 0 {
		t.Errorf("findings = %d, %v", findings, err)
	}
}
