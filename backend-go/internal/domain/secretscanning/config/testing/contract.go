package configtest

import (
	"testing"

	"github.com/infisical/api/internal/domain/secretscanning/config/store"
)

// RunStoreContract is the behaviour every store.Store must have. newProject returns the ID of a project
// without a config.
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("a project without a config has none", func(t *testing.T) {
		if c, err := s.FindByProjectID(ctx, newProject(t)); c != nil || err != nil {
			t.Fatalf("FindByProjectID: %+v %v", c, err)
		}
	})

	t.Run("upsert creates then replaces the content", func(t *testing.T) {
		project := newProject(t)
		content := "[allowlist]"
		created, err := s.Upsert(ctx, project, &content)
		if err != nil || created.ProjectID != project || *created.Content != content || created.CreatedAt.IsZero() {
			t.Fatalf("Upsert: %+v %v", created, err)
		}
		replaced, err := s.Upsert(ctx, project, nil)
		if err != nil || replaced.ID != created.ID || replaced.Content != nil {
			t.Fatalf("second Upsert: %+v %v", replaced, err)
		}
		found, err := s.FindByProjectID(ctx, project)
		if err != nil || found == nil || found.ID != created.ID || found.Content != nil {
			t.Fatalf("FindByProjectID: %+v %v", found, err)
		}
	})
}
