package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestToken(t *testing.T) {
	orgID, now := uuid.New(), time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

	t.Run("a ttl of zero never expires", func(t *testing.T) {
		token := NewToken(orgID, "okta", 0, now)
		if token.ExpiresAt() != nil || token.IsExpired(now.AddDate(50, 0, 0)) {
			t.Fatal("expired")
		}
	})

	t.Run("expires ttlDays after it was created", func(t *testing.T) {
		token := NewToken(orgID, "okta", 30, now)
		want := now.Add(30 * 24 * time.Hour)
		if got := token.ExpiresAt(); got == nil || !got.Equal(want) {
			t.Fatalf("got %v", got)
		}
		if token.IsExpired(want) || !token.IsExpired(want.Add(time.Millisecond)) {
			t.Fatal("wrong expiry boundary")
		}
	})

	t.Run("is new, unnotified and the org's own", func(t *testing.T) {
		token := NewToken(orgID, "okta", 30, now)
		if token.IsExpiryNotified() || !token.BelongsTo(orgID) || token.BelongsTo(uuid.New()) {
			t.Fatalf("got %+v", token.Record())
		}
		if _, err := uuid.Parse(token.ID()); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("a stored row without the notified flag reads as unnotified", func(t *testing.T) {
		if RestoreToken(TokenRecord{ID: uuid.NewString(), OrgID: orgID}).IsExpiryNotified() {
			t.Fatal("notified")
		}
	})
}

func TestNewEvent(t *testing.T) {
	event, err := NewEvent(uuid.New(), EventCreateUser, map[string]any{"userName": "a@b.c"}, time.Now())
	if err != nil || *event.EventType != "create-user" || string(event.Event) != `{"userName":"a@b.c"}` {
		t.Fatalf("got %+v %v", event, err)
	}
}
