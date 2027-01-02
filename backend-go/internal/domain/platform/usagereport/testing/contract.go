package usagereporttest

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/usagereport/models"
	"github.com/infisical/api/internal/domain/platform/usagereport/store"
)

// RunStoreContract checks the user counts, the part of Usage a test can seed without the other
// domains' fixtures. The store may already hold users, so every claim is about the change the
// seeded users make. addUser inserts one user.
func RunStoreContract(t *testing.T, s store.Store, addUser func(t *testing.T, user FakeUser)) {
	t.Helper()
	before, err := s.Usage(t.Context())
	if err != nil {
		t.Fatalf("Usage: %v", err)
	}

	addUser(t, FakeUser{AuthMethods: []string{"email", "contract-saml"}})
	addUser(t, FakeUser{AuthMethods: []string{"contract-saml"}, SuperAdmin: true})
	addUser(t, FakeUser{})
	addUser(t, FakeUser{AuthMethods: []string{"contract-saml"}, SuperAdmin: true, Ghost: true})

	after, err := s.Usage(t.Context())
	if err != nil {
		t.Fatalf("Usage: %v", err)
	}
	if got := after.TotalUsers - before.TotalUsers; got != 3 {
		t.Errorf("total users grew by %d, want 3: ghost users are not counted", got)
	}
	if got := after.AdminUsers - before.AdminUsers; got != 1 {
		t.Errorf("admin users grew by %d, want 1", got)
	}
	if got := methodCount(after, "contract-saml") - methodCount(before, "contract-saml"); got != 2 {
		t.Errorf("contract-saml users grew by %d, want 2", got)
	}
	if got := methodCount(after, "email") - methodCount(before, "email"); got != 1 {
		t.Errorf("email users grew by %d, want 1", got)
	}
	seen := map[string]bool{}
	for _, count := range after.UsersByAuthMethod {
		if seen[count.Name] {
			t.Errorf("auth method %q listed twice", count.Name)
		}
		seen[count.Name] = true
	}
}

func methodCount(usage *models.Usage, method string) int {
	for _, count := range usage.UsersByAuthMethod {
		if count.Name == method {
			return count.Count
		}
	}
	return 0
}
