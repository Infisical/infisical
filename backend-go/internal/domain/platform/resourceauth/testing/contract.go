package resourceauthtest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
)

// Fixtures creates rows the contract needs. NewBinding binds a new relay to
// the method and returns the binding with the org that owns the relay.
type Fixtures struct {
	NewBinding func(t *testing.T, method models.MethodType) (binding models.Binding, orgID string)
}

// RunStoreContract is the behavior every Bindings and EnrollmentTokens store must have.
func RunStoreContract(t *testing.T, bindings store.Bindings, tokens store.EnrollmentTokens, fx Fixtures) {
	t.Helper()
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	issue := func(t *testing.T, binding models.Binding, orgID string) (*models.EnrollmentToken, string) {
		t.Helper()
		token, plain, err := models.IssueEnrollmentToken(orgID, binding.ID, binding.Resource.Type, now)
		if err != nil {
			t.Fatalf("IssueEnrollmentToken: %v", err)
		}
		if err := tokens.Insert(t.Context(), token); err != nil {
			t.Fatalf("Insert: %v", err)
		}
		return token, plain
	}

	t.Run("a binding is found by its resource", func(t *testing.T) {
		want, _ := fx.NewBinding(t, models.MethodToken)
		got, err := bindings.FindByResource(t.Context(), want.Resource)
		if err != nil || got == nil || *got != want {
			t.Fatalf("got %+v, %v; want %+v", got, err, want)
		}
	})

	t.Run("an unbound or malformed resource has no binding", func(t *testing.T) {
		for _, ref := range []models.ResourceRef{
			{Type: models.ResourceRelay, ID: uuid.NewString()},
			{Type: models.ResourceGateway, ID: "not-a-uuid"},
		} {
			if got, err := bindings.FindByResource(t.Context(), ref); err != nil || got != nil {
				t.Fatalf("FindByResource(%+v) = %+v, %v; want nil, nil", ref, got, err)
			}
		}
	})

	t.Run("a token is found by the hash of its secret", func(t *testing.T) {
		binding, orgID := fx.NewBinding(t, models.MethodToken)
		token, plain := issue(t, binding, orgID)
		got, err := tokens.FindByHash(t.Context(), models.HashEnrollmentToken(plain))
		if err != nil || got == nil {
			t.Fatalf("FindByHash: %v, %v", got, err)
		}
		want, rec := token.Record(), got.Record()
		if rec.ID != want.ID || rec.OrgID != orgID || rec.BindingID != binding.ID || rec.TTL != 3600 || !rec.ExpiresAt.Equal(want.ExpiresAt) || !rec.CreatedAt.Equal(now) {
			t.Fatalf("got %+v, want %+v", rec, want)
		}
		if miss, err := tokens.FindByHash(t.Context(), models.HashEnrollmentToken("gwe_unknown")); err != nil || miss != nil {
			t.Fatalf("unknown hash: %+v, %v", miss, err)
		}
	})

	t.Run("a token is consumed once", func(t *testing.T) {
		binding, orgID := fx.NewBinding(t, models.MethodToken)
		token, _ := issue(t, binding, orgID)
		if pending, err := tokens.HasPending(t.Context(), binding.ID); err != nil || !pending {
			t.Fatalf("HasPending = %v, %v; want true", pending, err)
		}
		if deleted, err := tokens.DeleteByID(t.Context(), token.ID()); err != nil || !deleted {
			t.Fatalf("first DeleteByID = %v, %v; want true", deleted, err)
		}
		if deleted, err := tokens.DeleteByID(t.Context(), token.ID()); err != nil || deleted {
			t.Fatalf("second DeleteByID = %v, %v; want false", deleted, err)
		}
		if pending, err := tokens.HasPending(t.Context(), binding.ID); err != nil || pending {
			t.Fatalf("HasPending = %v, %v; want false", pending, err)
		}
	})

	t.Run("deleting for a binding leaves other bindings' tokens", func(t *testing.T) {
		binding, orgID := fx.NewBinding(t, models.MethodToken)
		other, otherOrg := fx.NewBinding(t, models.MethodToken)
		issue(t, binding, orgID)
		issue(t, other, otherOrg)
		if n, err := tokens.DeleteForBinding(t.Context(), binding.ID); err != nil || n != 1 {
			t.Fatalf("DeleteForBinding = %d, %v; want 1", n, err)
		}
		if pending, err := tokens.HasPending(t.Context(), other.ID); err != nil || !pending {
			t.Fatalf("the other binding lost its token: %v, %v", pending, err)
		}
	})

	t.Run("malformed ids match nothing", func(t *testing.T) {
		if pending, err := tokens.HasPending(t.Context(), "nope"); err != nil || pending {
			t.Fatalf("HasPending = %v, %v", pending, err)
		}
		if deleted, err := tokens.DeleteByID(t.Context(), "nope"); err != nil || deleted {
			t.Fatalf("DeleteByID = %v, %v", deleted, err)
		}
		if n, err := tokens.DeleteForBinding(t.Context(), "nope"); err != nil || n != 0 {
			t.Fatalf("DeleteForBinding = %d, %v", n, err)
		}
	})
}
