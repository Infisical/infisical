package esttest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/store"
)

// Fixtures creates the rows the contract reads. Each method returns the ids it created.
type Fixtures interface {
	// Profile creates a profile with the given enrollment type and, when passphraseHash is set, an EST configuration.
	Profile(t *testing.T, enrollmentType, passphraseHash string) (profileID uuid.UUID, projectID string)
	// Binding attaches profileID to a new application, with an EST configuration when passphraseHash is set.
	Binding(t *testing.T, profileID uuid.UUID, passphraseHash string) (applicationID uuid.UUID)
	// Template creates a certificate template, with an EST configuration when passphraseHash is set.
	Template(t *testing.T, passphraseHash string, enabled bool) (templateID uuid.UUID, projectID string)
}

const hash = "$2b$10$abcdefghijklmnopqrstuu1234567890123456789012345678901"

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("profiles carry their EST configuration", func(t *testing.T) {
		id, projectID := fx.Profile(t, "est", hash)
		p, err := s.FindProfile(ctx, id)
		if err != nil || p == nil || p.ProjectID != projectID || p.EnrollmentType != "est" || p.Config == nil {
			t.Fatalf("FindProfile: %+v %v", p, err)
		}
		if target := p.ESTTarget(); target == nil || !target.Config.Enabled() {
			t.Fatalf("ESTTarget: %+v", target)
		}
		bare, _ := fx.Profile(t, "api", "")
		p, err = s.FindProfile(ctx, bare)
		if err != nil || p == nil || p.Config != nil || p.ESTTarget() != nil {
			t.Fatalf("profile without EST: %+v %v", p, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		if p, err := s.FindProfile(ctx, uuid.New()); p != nil || err != nil {
			t.Fatalf("FindProfile: %+v %v", p, err)
		}
		if b, err := s.FindApplicationBinding(ctx, uuid.New(), uuid.New()); b != nil || err != nil {
			t.Fatalf("FindApplicationBinding: %+v %v", b, err)
		}
		if tp, err := s.FindTemplate(ctx, uuid.New()); tp != nil || err != nil {
			t.Fatalf("FindTemplate: %+v %v", tp, err)
		}
	})

	t.Run("application bindings carry their own EST configuration", func(t *testing.T) {
		profileID, _ := fx.Profile(t, "api", "")
		appID := fx.Binding(t, profileID, hash)
		b, err := s.FindApplicationBinding(ctx, appID, profileID)
		if err != nil || b == nil || b.ConfigID == nil || b.Config == nil || !b.Config.Enabled() {
			t.Fatalf("FindApplicationBinding: %+v %v", b, err)
		}
		bare := fx.Binding(t, profileID, "")
		b, err = s.FindApplicationBinding(ctx, bare, profileID)
		if err != nil || b == nil || b.ConfigID != nil || b.Config != nil {
			t.Fatalf("binding without EST: %+v %v", b, err)
		}
	})

	t.Run("templates carry their EST configuration and enabled flag", func(t *testing.T) {
		id, projectID := fx.Template(t, hash, false)
		tp, err := s.FindTemplate(ctx, id)
		if err != nil || tp == nil || tp.ProjectID != projectID || tp.CaID == uuid.Nil || tp.Config == nil || tp.Config.Enabled() {
			t.Fatalf("FindTemplate: %+v %v", tp, err)
		}
		bare, _ := fx.Template(t, "", true)
		tp, err = s.FindTemplate(ctx, bare)
		if err != nil || tp == nil || tp.ESTTarget() != nil {
			t.Fatalf("template without EST: %+v %v", tp, err)
		}
	})
}
