package models_test

import (
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
)

var input = models.NewInput{UserID: "user-1", Type: models.TypeImportFailed, Title: "Import failed"}

func mustNew(t *testing.T, in *models.NewInput) *models.Notification {
	t.Helper()
	notification, err := models.New(*in, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return notification
}

func TestNew_StartsUnreadTiedToNoOrgWithOptionalFieldsEmpty(t *testing.T) {
	rec := mustNew(t, &input).Record()
	if rec.UserID != "user-1" || rec.Type != models.TypeImportFailed || rec.Title != "Import failed" {
		t.Fatalf("unexpected notification: %+v", rec)
	}
	if rec.OrgID != nil || rec.Body != nil || rec.Link != nil || rec.IsRead {
		t.Fatalf("optional fields must be empty and the notification unread: %+v", rec)
	}
	if len(rec.ID.String()) != 36 {
		t.Fatalf("id: %s", rec.ID)
	}
}

func TestNew_RefusesTitleOrLinkTheColumnCannotHold(t *testing.T) {
	long := input
	long.Title = strings.Repeat("a", 256)
	if _, err := models.New(long, time.Now()); err == nil || err.Error() != "Notification title cannot be longer than 255 characters" {
		t.Fatalf("title: %v", err)
	}
	long = input
	long.Link = "/" + strings.Repeat("a", 255)
	if _, err := models.New(long, time.Now()); err == nil || err.Error() != "Notification link cannot be longer than 255 characters" {
		t.Fatalf("link: %v", err)
	}
}

func TestNew_CountsTitleLengthInCharacters(t *testing.T) {
	emoji := input
	emoji.Title = strings.Repeat("🔔", 255)
	mustNew(t, &emoji)
}

func TestIsVisibleIn_OrgNotificationOnlyInItsOrgAndUnscopedEverywhere(t *testing.T) {
	scopedInput := input
	scopedInput.OrgID = "org-1"
	scoped, unscoped := mustNew(t, &scopedInput), mustNew(t, &input)
	if !scoped.IsVisibleIn("org-1") || scoped.IsVisibleIn("org-2") || !unscoped.IsVisibleIn("org-2") {
		t.Fatal("wrong visibility")
	}
}

func TestBelongsTo_OnlyTheUserItWasSentTo(t *testing.T) {
	n := mustNew(t, &input)
	if !n.BelongsTo("user-1") || n.BelongsTo("user-2") {
		t.Fatal("wrong owner")
	}
}

func TestMarkAsRead_MovesBetweenReadAndUnread(t *testing.T) {
	n := mustNew(t, &input)
	n.MarkAsRead(time.Now())
	if !n.IsRead() {
		t.Fatal("expected read")
	}
	n.MarkAsUnread(time.Now())
	if n.IsRead() {
		t.Fatal("expected unread")
	}
}

func TestRetentionCutoff_ThreeMonthsBack(t *testing.T) {
	got := models.RetentionCutoff(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	if want := time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Fatalf("got %s want %s", got, want)
	}
}
