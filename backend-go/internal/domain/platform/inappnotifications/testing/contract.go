package inappnotificationstest

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures returns ids the store can reference: real user and org rows for Postgres, any uuid for the fake.
type Fixtures struct {
	NewUser func(t *testing.T) string
	NewOrg  func(t *testing.T) string
}

type notificationOpts struct {
	orgID   string
	daysAgo int
	isRead  bool
}

func notificationFor(t *testing.T, userID string, opts notificationOpts) *models.Notification {
	t.Helper()
	// Postgres keeps microseconds, so the fixtures do too.
	createdAt := time.Now().AddDate(0, 0, -opts.daysAgo).UTC().Truncate(time.Microsecond)
	n, err := models.New(models.NewInput{UserID: userID, OrgID: opts.orgID, Type: models.TypeImportFailed, Title: "Import failed"}, createdAt)
	if err != nil {
		t.Fatal(err)
	}
	rec := n.Record()
	rec.IsRead = opts.isRead
	return models.Restore(rec)
}

func ids(notifications ...*models.Notification) []uuid.UUID {
	out := make([]uuid.UUID, len(notifications))
	for i, n := range notifications {
		out[i] = n.ID()
	}
	return out
}

// RunStoreContract is the behavior every store.Store must have. tx runs work on a store bound to
// one transaction.
// Spec: backend/src/domains/platform/in-app-notifications/ce/testing/user-notification-store-contract.ts.
func RunStoreContract(t *testing.T, s store.Store, tx pgtx.Runner[store.Store], fixtures Fixtures) {
	t.Helper()
	ctx := t.Context()

	insert := func(t *testing.T, notifications ...*models.Notification) {
		t.Helper()
		if err := s.Insert(ctx, notifications); err != nil {
			t.Fatal(err)
		}
	}
	find := func(t *testing.T, n *models.Notification) *models.Notification {
		t.Helper()
		found, err := s.FindByID(ctx, n.ID())
		if err != nil {
			t.Fatal(err)
		}
		return found
	}
	everything := func(userID, orgID string) *store.ListQuery {
		return &store.ListQuery{
			InboxScope: store.InboxScope{UserID: userID, OrgID: orgID}, CreatedFrom: time.Unix(0, 0),
			CreatedBefore: time.Now().AddDate(0, 0, 1), Limit: 100,
		}
	}
	list := func(t *testing.T, query *store.ListQuery) []uuid.UUID {
		t.Helper()
		listed, err := s.ListVisible(ctx, query)
		if err != nil {
			t.Fatal(err)
		}
		return ids(listed...)
	}

	t.Run("stores a notification as it was created", func(t *testing.T) {
		now := time.Now().UTC().Truncate(time.Microsecond)
		n, err := models.New(models.NewInput{
			UserID: fixtures.NewUser(t), OrgID: fixtures.NewOrg(t), Type: models.TypeSecretSyncFailed,
			Title: "Sync failed", Body: "The **sync** failed", Link: "/organizations/org/projects",
		}, now)
		if err != nil {
			t.Fatal(err)
		}
		insert(t, n)
		found := find(t, n)
		if found == nil {
			t.Fatal("not found")
		}
		got := found.Record()
		got.CreatedAt, got.UpdatedAt = got.CreatedAt.UTC(), got.UpdatedAt.UTC()
		if !reflect.DeepEqual(got, n.Record()) {
			t.Fatalf("got %+v want %+v", got, n.Record())
		}
	})

	t.Run("finds nothing for an id that was never stored", func(t *testing.T) {
		found, err := s.FindByID(ctx, uuid.MustParse("1f0d6f0e-6b1c-4a52-9a36-0c7f1b1d0a11"))
		if err != nil || found != nil {
			t.Fatalf("got %+v %v", found, err)
		}
	})

	t.Run("lists a user's notifications for the org and the ones tied to no org, newest first", func(t *testing.T) {
		user, otherUser, org, otherOrg := fixtures.NewUser(t), fixtures.NewUser(t), fixtures.NewOrg(t), fixtures.NewOrg(t)
		inOrg := notificationFor(t, user, notificationOpts{orgID: org, daysAgo: 2})
		everywhere := notificationFor(t, user, notificationOpts{daysAgo: 1})
		insert(t, inOrg, everywhere,
			notificationFor(t, user, notificationOpts{orgID: otherOrg}), notificationFor(t, otherUser, notificationOpts{orgID: org}))

		if got, want := list(t, everything(user, org)), ids(everywhere, inOrg); !reflect.DeepEqual(got, want) {
			t.Fatalf("got %v want %v", got, want)
		}
	})

	t.Run("lists only what was created inside the window, up to the limit", func(t *testing.T) {
		user, org := fixtures.NewUser(t), fixtures.NewOrg(t)
		old := notificationFor(t, user, notificationOpts{daysAgo: 10})
		middle := notificationFor(t, user, notificationOpts{daysAgo: 5})
		recent := notificationFor(t, user, notificationOpts{daysAgo: 1})
		insert(t, old, middle, recent)

		inWindow := list(t, &store.ListQuery{
			InboxScope: store.InboxScope{UserID: user, OrgID: org}, CreatedFrom: middle.CreatedAt(), CreatedBefore: recent.CreatedAt(), Limit: 100,
		})
		limitedQuery := everything(user, org)
		limitedQuery.Limit = 2
		limited := list(t, limitedQuery)

		if !reflect.DeepEqual(inWindow, ids(middle)) || !reflect.DeepEqual(limited, ids(recent, middle)) {
			t.Fatalf("inWindow %v limited %v", inWindow, limited)
		}
	})

	t.Run("saves a change to the read state", func(t *testing.T) {
		n := notificationFor(t, fixtures.NewUser(t), notificationOpts{})
		insert(t, n)

		n.MarkAsRead(time.Now())
		saved, err := s.Save(ctx, n)
		if err != nil {
			t.Fatal(err)
		}

		stored := find(t, n)
		if stored == nil || !stored.IsRead() || saved == nil || saved.ID() != stored.ID() || !saved.IsRead() {
			t.Fatalf("stored %+v saved %+v", stored, saved)
		}
	})

	t.Run("saves nothing for a notification that is no longer stored", func(t *testing.T) {
		n := notificationFor(t, fixtures.NewUser(t), notificationOpts{})
		saved, err := s.Save(ctx, n)
		if err != nil || saved != nil || find(t, n) != nil {
			t.Fatalf("saved %+v err %v", saved, err)
		}
	})

	t.Run("deletes one notification and leaves the rest", func(t *testing.T) {
		user := fixtures.NewUser(t)
		removed, kept := notificationFor(t, user, notificationOpts{}), notificationFor(t, user, notificationOpts{})
		insert(t, removed, kept)

		if err := s.Delete(ctx, removed); err != nil {
			t.Fatal(err)
		}
		if find(t, removed) != nil || find(t, kept) == nil {
			t.Fatal("wrong rows deleted")
		}
	})

	t.Run("marks as read only what the user sees in the org", func(t *testing.T) {
		user, otherUser, org, otherOrg := fixtures.NewUser(t), fixtures.NewUser(t), fixtures.NewOrg(t), fixtures.NewOrg(t)
		inOrg := notificationFor(t, user, notificationOpts{orgID: org})
		everywhere := notificationFor(t, user, notificationOpts{})
		inOtherOrg := notificationFor(t, user, notificationOpts{orgID: otherOrg})
		someoneElses := notificationFor(t, otherUser, notificationOpts{orgID: org})
		insert(t, inOrg, everywhere, inOtherOrg, someoneElses)

		if err := s.MarkAllVisibleAsRead(ctx, store.InboxScope{UserID: user, OrgID: org}); err != nil {
			t.Fatal(err)
		}
		got := []bool{find(t, inOrg).IsRead(), find(t, everywhere).IsRead(), find(t, inOtherOrg).IsRead(), find(t, someoneElses).IsRead()}
		if !reflect.DeepEqual(got, []bool{true, true, false, false}) {
			t.Fatalf("read states %v", got)
		}
	})

	t.Run("deletes only the read notifications the user sees in the org", func(t *testing.T) {
		user, otherUser, org, otherOrg := fixtures.NewUser(t), fixtures.NewUser(t), fixtures.NewOrg(t), fixtures.NewOrg(t)
		read := notificationFor(t, user, notificationOpts{orgID: org, isRead: true})
		readEverywhere := notificationFor(t, user, notificationOpts{isRead: true})
		unread := notificationFor(t, user, notificationOpts{orgID: org})
		readInOtherOrg := notificationFor(t, user, notificationOpts{orgID: otherOrg, isRead: true})
		someoneElses := notificationFor(t, otherUser, notificationOpts{orgID: org, isRead: true})
		insert(t, read, readEverywhere, unread, readInOtherOrg, someoneElses)

		if err := s.DeleteVisibleRead(ctx, store.InboxScope{UserID: user, OrgID: org}); err != nil {
			t.Fatal(err)
		}
		got := []bool{find(t, read) != nil, find(t, readEverywhere) != nil, find(t, unread) != nil, find(t, readInOtherOrg) != nil, find(t, someoneElses) != nil}
		if !reflect.DeepEqual(got, []bool{false, false, true, true, true}) {
			t.Fatalf("existing %v", got)
		}
	})

	t.Run("deletes what was created before the cutoff, a batch at a time", func(t *testing.T) {
		user := fixtures.NewUser(t)
		kept := notificationFor(t, user, notificationOpts{daysAgo: 50})
		insert(t, notificationFor(t, user, notificationOpts{daysAgo: 90}), notificationFor(t, user, notificationOpts{daysAgo: 80}),
			notificationFor(t, user, notificationOpts{daysAgo: 70}), kept)
		// Pruning ignores the user and every subtest shares one database, so the cutoff is older than
		// anything the other subtests insert.
		prune := func() int {
			deleted := 0
			err := tx.Run(ctx, func(ctx context.Context, bound store.Store, _ *pgtx.Tx) error {
				var err error
				deleted, err = bound.DeleteCreatedBefore(ctx, time.Now().AddDate(0, 0, -60), 2)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			return deleted
		}

		if got := []int{prune(), prune(), prune()}; !reflect.DeepEqual(got, []int{2, 1, 0}) {
			t.Fatalf("batches %v", got)
		}
		if find(t, kept) == nil {
			t.Fatal("kept notification was pruned")
		}
	})
}
