package scimtokentest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunTokenStoreContract is the behaviour every store.TokenStore must have.
func RunTokenStoreContract(t *testing.T, s store.TokenStore, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	insert := func(t *testing.T, orgID uuid.UUID, ttlDays int64, createdAt time.Time) *models.Token {
		t.Helper()
		saved, err := s.Insert(ctx, models.NewToken(orgID, "okta", ttlDays, createdAt))
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}

	t.Run("finds an inserted token, and nothing for an unknown or malformed id", func(t *testing.T) {
		orgID := newOrg(t)
		saved := insert(t, orgID, 30, time.Now())
		found, err := s.FindByID(ctx, saved.ID(), pgtx.Primary)
		if err != nil || found == nil || found.OrgID() != orgID || found.TTLDays() != 30 || found.Description() != "okta" || found.IsExpiryNotified() {
			t.Fatalf("got %+v %v", found, err)
		}
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if found, err := s.FindByID(ctx, id, pgtx.Primary); err != nil || found != nil {
				t.Fatalf("FindByID(%s) = %+v %v", id, found, err)
			}
		}
	})

	t.Run("lists and counts an org's tokens only", func(t *testing.T) {
		orgID, other := newOrg(t), newOrg(t)
		insert(t, orgID, 0, time.Now())
		insert(t, orgID, 0, time.Now())
		insert(t, other, 0, time.Now())
		listed, err := s.ListByOrgID(ctx, orgID)
		if err != nil || len(listed) != 2 {
			t.Fatalf("got %d %v", len(listed), err)
		}
		count, err := s.CountInOrgTree(ctx, orgID, pgtx.Primary)
		if err != nil || count != 2 {
			t.Fatalf("count = %d %v", count, err)
		}
	})

	t.Run("delete returns the token once", func(t *testing.T) {
		saved := insert(t, newOrg(t), 0, time.Now())
		deleted, err := s.Delete(ctx, saved.ID())
		if err != nil || deleted == nil || deleted.ID() != saved.ID() {
			t.Fatalf("got %+v %v", deleted, err)
		}
		for _, id := range []string{saved.ID(), "not-a-uuid"} {
			if again, err := s.Delete(ctx, id); err != nil || again != nil {
				t.Fatalf("Delete(%s) = %+v %v", id, again, err)
			}
		}
	})

	t.Run("lists unnotified tokens that expire within a week until they are marked", func(t *testing.T) {
		orgID := newOrg(t)
		now := time.Now()
		soon := insert(t, orgID, 30, now.AddDate(0, 0, -27))
		insert(t, orgID, 30, now)
		insert(t, orgID, 30, now.AddDate(0, 0, -31))
		insert(t, orgID, 0, now.AddDate(0, 0, -27))
		ids := func() map[string]bool {
			found, err := s.ListExpiring(ctx, 1000, 0, pgtx.Primary)
			if err != nil {
				t.Fatal(err)
			}
			out := map[string]bool{}
			for i, token := range found {
				out[token.ID()] = true
				if i > 0 && found[i-1].ID() > token.ID() {
					t.Fatal("not ordered by id")
				}
			}
			return out
		}
		if got := ids(); !got[soon.ID()] {
			t.Fatalf("expiring token missing from %v", got)
		}
		for id := range ids() {
			if id != soon.ID() {
				if other, _ := s.FindByID(ctx, id, pgtx.Primary); other != nil && other.OrgID() == orgID {
					t.Fatalf("listed token %s, which is not expiring within a week", id)
				}
			}
		}
		if err := s.MarkExpiryNotified(ctx, []string{soon.ID()}); err != nil {
			t.Fatal(err)
		}
		if err := s.MarkExpiryNotified(ctx, nil); err != nil {
			t.Fatal(err)
		}
		if got := ids(); got[soon.ID()] {
			t.Fatal("notified token still listed")
		}
	})
}

// RunEventStoreContract is the behaviour every store.EventStore must have.
func RunEventStoreContract(t *testing.T, s store.EventStore, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := t.Context()

	t.Run("lists an org's events since a time, newest first and paged", func(t *testing.T) {
		orgID, other := newOrg(t), newOrg(t)
		for _, in := range []struct {
			org uuid.UUID
			typ models.EventType
		}{{orgID, models.EventCreateUser}, {orgID, models.EventDeleteUser}, {other, models.EventListUsers}} {
			event, err := models.NewEvent(in.org, in.typ, map[string]any{"n": 1}, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			saved, err := s.Insert(ctx, event)
			if err != nil || saved.ID != event.ID || saved.CreatedAt.IsZero() {
				t.Fatalf("got %+v %v", saved, err)
			}
			time.Sleep(5 * time.Millisecond)
		}
		found, err := s.ListSince(ctx, orgID, time.Now().Add(-time.Hour), 30, 0, pgtx.Primary)
		if err != nil || len(found) != 2 || *found[0].EventType != "delete-user" || *found[1].EventType != "create-user" {
			t.Fatalf("got %+v %v", found, err)
		}
		if string(found[0].Event) != `{"n": 1}` && string(found[0].Event) != `{"n":1}` {
			t.Fatalf("payload = %s", found[0].Event)
		}
		paged, err := s.ListSince(ctx, orgID, time.Now().Add(-time.Hour), 1, 1, pgtx.Primary)
		if err != nil || len(paged) != 1 || *paged[0].EventType != "create-user" {
			t.Fatalf("got %+v %v", paged, err)
		}
		none, err := s.ListSince(ctx, orgID, time.Now().Add(time.Hour), 30, 0, pgtx.Primary)
		if err != nil || len(none) != 0 {
			t.Fatalf("got %+v %v", none, err)
		}
	})
}
