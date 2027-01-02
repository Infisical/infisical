package sessiontest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/domain/agentvault/session/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures arranges what a session row points at.
type Fixtures struct {
	NewProject func(t *testing.T) string
	// NewIdentity adds a machine identity with that name to the project's organization.
	NewIdentity func(t *testing.T, projectID, name string) uuid.UUID
	AddSession  func(t *testing.T, seed Seed)
}

// RunStoreContract checks the behavior every Store must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	newSession := func(t *testing.T, projectID string) (Seed, uuid.UUID) {
		identityID := fx.NewIdentity(t, projectID, "agent-"+uuid.NewString()[:8])
		label := "ci"
		actorType := string(models.MemberTypeMachineIdentity)
		seed := Seed{
			Record: models.Record{
				ID: uuid.New(), ProjectID: projectID, IdentityID: &identityID, ActorType: &actorType,
				Label: &label, Source: models.SourceToken, CreatedAt: time.Now().UTC().Truncate(time.Millisecond),
			},
			TokenHash: models.HashToken(models.TokenPrefix + uuid.NewString()),
			Metadata:  []models.MetadataEntry{{Key: "b", Value: "2"}, {Key: "a", Value: "1"}},
		}
		return seed, identityID
	}
	add := func(t *testing.T, seed Seed) Seed {
		fx.AddSession(t, seed)
		return seed
	}
	// The name the identity was given is the one the listing shows.
	identityName := func(t *testing.T, l *models.Listing) string {
		t.Helper()
		if l.Actor.Identity == nil {
			t.Fatalf("actor = %+v, want a machine identity", l.Actor)
		}
		return l.Actor.Identity.Name
	}

	t.Run("FindListing reaches the owner's session and no one else's", func(t *testing.T) {
		projectID := fx.NewProject(t)
		seed, identityID := newSession(t, projectID)
		seed.Record.ActorName = "ignored-by-fake"
		seed = add(t, seed)
		ctx := t.Context()

		l, err := s.FindListing(ctx, projectID, seed.Record.ID, &store.Owner{IdentityID: &identityID}, pgtx.Primary)
		if err != nil || l == nil {
			t.Fatalf("FindListing(owner) = %v, %v", l, err)
		}
		if l.Session.ID() != seed.Record.ID || *l.Session.Label() != "ci" || identityName(t, l) == "" {
			t.Fatalf("listing = %+v", l)
		}
		other := uuid.New()
		if l, err := s.FindListing(ctx, projectID, seed.Record.ID, &store.Owner{IdentityID: &other}, pgtx.Primary); err != nil || l != nil {
			t.Fatalf("FindListing(other owner) = %v, %v", l, err)
		}
		if l, err := s.FindListing(ctx, projectID, seed.Record.ID, &store.Owner{UserID: &identityID}, pgtx.Primary); err != nil || l != nil {
			t.Fatalf("FindListing(user owner) = %v, %v", l, err)
		}
		if l, err := s.FindListing(ctx, fx.NewProject(t), seed.Record.ID, nil, pgtx.Primary); err != nil || l != nil {
			t.Fatalf("FindListing(other project) = %v, %v", l, err)
		}
		if l, err := s.FindListing(ctx, projectID, seed.Record.ID, nil, pgtx.Primary); err != nil || l == nil {
			t.Fatalf("FindListing(any) = %v, %v", l, err)
		}
	})

	t.Run("FindByTokenHash and FindByID", func(t *testing.T) {
		projectID := fx.NewProject(t)
		seed, _ := newSession(t, projectID)
		add(t, seed)
		ctx := t.Context()
		got, err := s.FindByTokenHash(ctx, seed.TokenHash, pgtx.Primary)
		if err != nil || got == nil || got.ID() != seed.Record.ID {
			t.Fatalf("FindByTokenHash = %v, %v", got, err)
		}
		if got, err := s.FindByTokenHash(ctx, models.HashToken("agv_unknown"), pgtx.Primary); err != nil || got != nil {
			t.Fatalf("FindByTokenHash(unknown) = %v, %v", got, err)
		}
		if got, err := s.FindByID(ctx, projectID, seed.Record.ID, pgtx.Primary); err != nil || got == nil {
			t.Fatalf("FindByID = %v, %v", got, err)
		}
		if got, err := s.FindByID(ctx, fx.NewProject(t), seed.Record.ID, pgtx.Primary); err != nil || got != nil {
			t.Fatalf("FindByID(other project) = %v, %v", got, err)
		}
	})

	t.Run("RevokeIfActive revokes once and skips orphaned sessions", func(t *testing.T) {
		projectID := fx.NewProject(t)
		seed, _ := newSession(t, projectID)
		add(t, seed)
		ctx := t.Context()
		at := time.Now().UTC().Truncate(time.Millisecond)
		got, err := s.RevokeIfActive(ctx, seed.Record.ID, at)
		if err != nil || got == nil || got.RevokedAt() == nil || !got.RevokedAt().Equal(at) {
			t.Fatalf("RevokeIfActive = %v, %v", got, err)
		}
		if got, err := s.RevokeIfActive(ctx, seed.Record.ID, at.Add(time.Minute)); err != nil || got != nil {
			t.Fatalf("second RevokeIfActive = %v, %v", got, err)
		}
		stored, _ := s.FindByID(ctx, projectID, seed.Record.ID, pgtx.Primary)
		if stored == nil || !stored.RevokedAt().Equal(at) || stored.Status(time.Now()) != models.StatusRevoked {
			t.Fatalf("stored = %+v", stored)
		}

		orphan, _ := newSession(t, projectID)
		orphan.Record.IdentityID = nil
		add(t, orphan)
		if got, err := s.RevokeIfActive(ctx, orphan.Record.ID, at); err != nil || got != nil {
			t.Fatalf("RevokeIfActive(orphan) = %v, %v", got, err)
		}
		if stored, _ := s.FindByID(ctx, projectID, orphan.Record.ID, pgtx.Primary); stored == nil || stored.RevokedAt() != nil {
			t.Fatalf("orphan was written: %+v", stored)
		}
	})

	t.Run("Metadata keeps the order it was sent in", func(t *testing.T) {
		projectID := fx.NewProject(t)
		seed, _ := newSession(t, projectID)
		add(t, seed)
		got, err := s.Metadata(t.Context(), seed.Record.ID)
		if err != nil || len(got) != 2 || got[0].Key != "b" || got[1] != (models.MetadataEntry{Key: "a", Value: "1"}) {
			t.Fatalf("Metadata = %v, %v", got, err)
		}
		if got, err := s.Metadata(t.Context(), uuid.New()); err != nil || len(got) != 0 {
			t.Fatalf("Metadata(unknown) = %v, %v", got, err)
		}
	})

	t.Run("DeleteInlineSecrets on a session with none", func(t *testing.T) {
		projectID := fx.NewProject(t)
		seed, _ := newSession(t, projectID)
		add(t, seed)
		if err := s.DeleteInlineSecrets(t.Context(), seed.Record.ID); err != nil {
			t.Fatalf("DeleteInlineSecrets = %v", err)
		}
	})
}
