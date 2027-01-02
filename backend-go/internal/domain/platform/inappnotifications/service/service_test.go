package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	inappnotificationstest "github.com/infisical/api/internal/domain/platform/inappnotifications/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// fakeQueue holds batches until the test runs them, like the worker would.
type fakeQueue struct{ batches [][]service.CreateInput }

func (q *fakeQueue) Enqueue(_ context.Context, notifications []service.CreateInput) error {
	q.batches = append(q.batches, notifications)
	return nil
}

type harness struct {
	svc    *service.Service
	store  *inappnotificationstest.FakeStore
	queue  *fakeQueue
	pauses int
}

func build(t *testing.T) *harness {
	t.Helper()
	h := &harness{store: inappnotificationstest.NewFakeStore(), queue: &fakeQueue{}}
	h.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store, Queue: h.queue,
		Tx: pgtx.NewInMemoryRunner(service.Stores{Notifications: h.store}, h.store.Snapshot), Pause: func(time.Duration) { h.pauses++ },
	})
	return h
}

// seed stores a notification created daysAgo days back.
func (h *harness) seed(t *testing.T, userID, orgID string, daysAgo int) *models.Notification {
	t.Helper()
	n, err := models.New(models.NewInput{UserID: userID, OrgID: orgID, Type: models.TypeImportFailed, Title: "Import failed"},
		time.Now().AddDate(0, 0, -daysAgo))
	if err != nil {
		t.Fatal(err)
	}
	if err := h.store.Insert(t.Context(), []*models.Notification{n}); err != nil {
		t.Fatal(err)
	}
	return n
}

func (h *harness) stored(t *testing.T, id uuid.UUID) *models.Notification {
	t.Helper()
	n, err := h.store.FindByID(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func assertNotFound(t *testing.T, err error) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Error() != "Notification not found" {
		t.Fatalf("expected not found, got %v", err)
	}
}

var (
	inbox = store.InboxScope{UserID: "user-1", OrgID: "org-1"}
	input = service.CreateInput{UserID: "user-1", OrgID: "org-1", Type: models.TypeImportFailed, Title: "Import failed"}
)

func TestCreateUserNotifications_PutsNothingInTheInboxUntilTheQueuedJobRuns(t *testing.T) {
	h := build(t)

	if err := h.svc.CreateUserNotifications(t.Context(), []service.CreateInput{input}); err != nil {
		t.Fatal(err)
	}
	if len(h.store.All()) != 0 || len(h.queue.batches) != 1 {
		t.Fatalf("stored %d queued %d", len(h.store.All()), len(h.queue.batches))
	}

	if err := h.svc.DeliverUserNotifications(t.Context(), h.queue.batches[0]); err != nil {
		t.Fatal(err)
	}
	if len(h.store.All()) != 1 {
		t.Fatal("expected the notification to be delivered")
	}
}

func TestDeliverUserNotifications_DeliversEachNotificationUnread(t *testing.T) {
	h := build(t)
	second := input
	second.UserID, second.Body, second.Link = "user-2", "details", "/link"

	if err := h.svc.DeliverUserNotifications(t.Context(), []service.CreateInput{input, second}); err != nil {
		t.Fatal(err)
	}

	all := h.store.All()
	if len(all) != 2 {
		t.Fatalf("stored %d", len(all))
	}
	for _, n := range all {
		if n.IsRead() || *n.Record().OrgID != "org-1" {
			t.Fatalf("unexpected %+v", n)
		}
	}
}

func TestDeliverUserNotifications_DeliversNoneOfABatchHoldingOneTheInboxCannotStore(t *testing.T) {
	h := build(t)
	tooLong := input
	tooLong.Title = strings.Repeat("a", 256)

	err := h.svc.DeliverUserNotifications(t.Context(), []service.CreateInput{input, tooLong})

	if err == nil || err.Error() != "Notification title cannot be longer than 255 characters" {
		t.Fatalf("got %v", err)
	}
	if len(h.store.All()) != 0 {
		t.Fatal("nothing must be stored")
	}
}

func TestPruneExpiredNotifications_PrunesPastRetentionAndKeepsTheRest(t *testing.T) {
	h := build(t)
	expired := h.seed(t, "user-1", "org-1", 100)
	kept := h.seed(t, "user-1", "org-1", 30)

	h.svc.PruneExpiredNotifications(t.Context())

	if h.stored(t, expired.ID()) != nil || h.stored(t, kept.ID()) == nil {
		t.Fatal("wrong notifications pruned")
	}
}

func TestPruneExpiredNotifications_StopsAfterThreeFailedBatchesInARow(t *testing.T) {
	h := build(t)
	expired := h.seed(t, "user-1", "org-1", 100)
	h.store.FailDeleteCreatedBefore = errors.New("database unavailable")
	h.store.FailDeleteCreatedBeforeTimes = 1000

	h.svc.PruneExpiredNotifications(t.Context())

	if h.pauses != 3 || h.store.FailDeleteCreatedBeforeTimes != 997 {
		t.Fatalf("pauses %d remaining failures %d", h.pauses, h.store.FailDeleteCreatedBeforeTimes)
	}
	if h.stored(t, expired.ID()) == nil {
		t.Fatal("nothing must be pruned")
	}
}

func TestListNotifications_ListsWhatTheUserSeesNewestFirstWithoutWhatIsPastRetention(t *testing.T) {
	h := build(t)
	older := h.seed(t, "user-1", "org-1", 2)
	newer := h.seed(t, "user-1", "", 1)
	h.seed(t, "user-1", "org-1", 100)
	h.seed(t, "user-1", "org-2", 1)
	h.seed(t, "user-2", "org-1", 1)

	listed, err := h.svc.ListNotifications(t.Context(), inbox)
	if err != nil {
		t.Fatal(err)
	}

	got := []uuid.UUID{}
	for _, n := range listed {
		got = append(got, n.ID())
	}
	if want := []uuid.UUID{newer.ID(), older.ID()}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestChangeReadState_MarksReadAndUnreadAgain(t *testing.T) {
	h := build(t)
	n := h.seed(t, "user-1", "org-1", 0)

	read, err := h.svc.ChangeReadState(t.Context(), "user-1", n.ID(), true)
	if err != nil || !read.IsRead() || !h.stored(t, n.ID()).IsRead() {
		t.Fatalf("read: %+v %v", read, err)
	}
	unread, err := h.svc.ChangeReadState(t.Context(), "user-1", n.ID(), false)
	if err != nil || unread.IsRead() || h.stored(t, n.ID()).IsRead() {
		t.Fatalf("unread: %+v %v", unread, err)
	}
}

func TestInbox_AnswersAnotherUsersNotificationAsNotFoundAndLeavesItAlone(t *testing.T) {
	h := build(t)
	n := h.seed(t, "user-2", "org-1", 0)

	_, err := h.svc.ChangeReadState(t.Context(), "user-1", n.ID(), true)
	assertNotFound(t, err)
	_, err = h.svc.DeleteNotification(t.Context(), "user-1", n.ID())
	assertNotFound(t, err)
	_, err = h.svc.DeleteNotification(t.Context(), "user-1", uuid.New())
	assertNotFound(t, err)

	if stored := h.stored(t, n.ID()); stored == nil || stored.IsRead() {
		t.Fatalf("notification changed: %+v", stored)
	}
}

func TestDeleteNotification_DeletesAndReturnsIt(t *testing.T) {
	h := build(t)
	n := h.seed(t, "user-1", "org-1", 0)
	kept := h.seed(t, "user-1", "org-1", 0)

	deleted, err := h.svc.DeleteNotification(t.Context(), "user-1", n.ID())

	if err != nil || deleted.ID() != n.ID() {
		t.Fatalf("got %+v %v", deleted, err)
	}
	if h.stored(t, n.ID()) != nil || h.stored(t, kept.ID()) == nil {
		t.Fatal("wrong notification deleted")
	}
}

func TestMarkAllAsRead_ThenClear_WithoutTouchingAnotherOrgOrUser(t *testing.T) {
	h := build(t)
	inOrg := h.seed(t, "user-1", "org-1", 0)
	everywhere := h.seed(t, "user-1", "", 0)
	otherOrg := h.seed(t, "user-1", "org-2", 0)
	otherUser := h.seed(t, "user-2", "org-1", 0)

	if err := h.svc.MarkAllAsRead(t.Context(), inbox); err != nil {
		t.Fatal(err)
	}
	if !h.stored(t, inOrg.ID()).IsRead() || !h.stored(t, everywhere.ID()).IsRead() || h.stored(t, otherOrg.ID()).IsRead() || h.stored(t, otherUser.ID()).IsRead() {
		t.Fatal("wrong notifications marked read")
	}

	if err := h.svc.DeleteReadNotifications(t.Context(), inbox); err != nil {
		t.Fatal(err)
	}
	if h.stored(t, inOrg.ID()) != nil || h.stored(t, everywhere.ID()) != nil || h.stored(t, otherOrg.ID()) == nil || h.stored(t, otherUser.ID()) == nil {
		t.Fatal("wrong notifications cleared")
	}
}

func TestDeleteReadNotifications_KeepsUnread(t *testing.T) {
	h := build(t)
	unread := h.seed(t, "user-1", "org-1", 0)

	if err := h.svc.DeleteReadNotifications(t.Context(), inbox); err != nil {
		t.Fatal(err)
	}
	if h.stored(t, unread.ID()) == nil {
		t.Fatal("unread notification was cleared")
	}
}
