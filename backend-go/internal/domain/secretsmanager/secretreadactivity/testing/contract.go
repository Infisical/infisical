package secretreadactivitytest

import (
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/store"
)

func find(t *testing.T, s store.Store, objectID string, since time.Time) []models.LastRead {
	t.Helper()
	reads, err := s.FindLastReads(t.Context(), []string{objectID}, since)
	if err != nil {
		t.Fatal(err)
	}
	sort.Slice(reads, func(i, j int) bool { return reads[i].Key() < reads[j].Key() })
	return reads
}

// RunStoreContract is the behaviour every store.Store must have. The store must hold partitions for
// the current month and the next three, as after the migration.
func RunStoreContract(t *testing.T, s store.Store) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)
	// Reads are kept in the current month so they land in a partition the migration created.
	monthStart := models.MonthStart(now, 0)

	t.Run("upsert keeps the latest read per object, reader and type", func(t *testing.T) {
		secret, actor := uuid.NewString(), uuid.NewString()
		older, newer := monthStart.Add(time.Minute), monthStart.Add(2*time.Minute)
		err := s.UpsertLastReads(ctx, []models.LastRead{
			{ObjectID: secret, ObjectType: models.ObjectSecret, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: newer},
			{ObjectID: secret, ObjectType: models.ObjectSecret, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: older},
			{ObjectID: secret, ObjectType: models.ObjectSecretUnexpanded, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: older},
		})
		if err != nil {
			t.Fatal(err)
		}
		reads := find(t, s, secret, monthStart)
		if len(reads) != 2 || !reads[0].LastReadAt.Equal(newer) || reads[0].ObjectType != models.ObjectSecret ||
			!reads[1].LastReadAt.Equal(older) || reads[1].ObjectType != models.ObjectSecretUnexpanded {
			t.Fatalf("unexpected reads: %+v", reads)
		}
	})

	t.Run("an older read never replaces a newer one", func(t *testing.T) {
		secret, actor := uuid.NewString(), uuid.NewString()
		newer := monthStart.Add(time.Hour)
		read := models.LastRead{ObjectID: secret, ObjectType: models.ObjectSecret, ActorID: actor, ActorType: models.ReaderIdentity, LastReadAt: newer}
		if err := s.UpsertLastReads(ctx, []models.LastRead{read}); err != nil {
			t.Fatal(err)
		}
		read.LastReadAt = monthStart.Add(time.Minute)
		if err := s.UpsertLastReads(ctx, []models.LastRead{read}); err != nil {
			t.Fatal(err)
		}
		reads := find(t, s, secret, monthStart)
		if len(reads) != 1 || !reads[0].LastReadAt.Equal(newer) || reads[0].ActorType != models.ReaderIdentity {
			t.Fatalf("unexpected reads: %+v", reads)
		}
	})

	t.Run("find ignores reads before since and other objects", func(t *testing.T) {
		secret, other, actor := uuid.NewString(), uuid.NewString(), uuid.NewString()
		at := monthStart.Add(time.Minute)
		err := s.UpsertLastReads(ctx, []models.LastRead{
			{ObjectID: secret, ObjectType: models.ObjectFolder, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: at},
			{ObjectID: other, ObjectType: models.ObjectFolder, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: at},
		})
		if err != nil {
			t.Fatal(err)
		}
		if reads := find(t, s, secret, at.Add(time.Second)); len(reads) != 0 {
			t.Fatalf("expected no reads after since, got %+v", reads)
		}
		if reads := find(t, s, secret, at); len(reads) != 1 || reads[0].ObjectID != secret {
			t.Fatalf("unexpected reads: %+v", reads)
		}
	})

	t.Run("partitions are created once and dropped by end date", func(t *testing.T) {
		farMonth := models.MonthStart(now, 24)
		created, err := s.CreateMonthlyPartitions(ctx, farMonth, 2)
		if err != nil || created != 2 {
			t.Fatalf("created=%d err=%v", created, err)
		}
		again, err := s.CreateMonthlyPartitions(ctx, farMonth, 2)
		if err != nil || again != 0 {
			t.Fatalf("recreated=%d err=%v", again, err)
		}
		secret, actor := uuid.NewString(), uuid.NewString()
		readAt := farMonth.Add(time.Hour)
		if err := s.UpsertLastReads(ctx, []models.LastRead{{ObjectID: secret, ObjectType: models.ObjectSecret, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: readAt}}); err != nil {
			t.Fatal(err)
		}
		// Dropping up to the current month's start leaves this month's partition and the far ones.
		if _, err := s.DropPartitionsEndingBefore(ctx, monthStart); err != nil {
			t.Fatal(err)
		}
		if reads := find(t, s, secret, farMonth); len(reads) != 1 {
			t.Fatalf("far partition should survive, got %+v", reads)
		}
		if _, err := s.DropPartitionsEndingBefore(ctx, models.MonthStart(farMonth, 2)); err != nil {
			t.Fatal(err)
		}
		if reads := find(t, s, secret, farMonth); len(reads) != 0 {
			t.Fatalf("dropped partition's reads should be gone, got %+v", reads)
		}
		if _, err := s.CreateMonthlyPartitions(ctx, monthStart, 4); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("a read with no partition is rejected and nothing is stored", func(t *testing.T) {
		secret, actor := uuid.NewString(), uuid.NewString()
		before := models.MonthStart(now, -60).Add(time.Hour)
		err := s.UpsertLastReads(ctx, []models.LastRead{{ObjectID: secret, ObjectType: models.ObjectSecret, ActorID: actor, ActorType: models.ReaderUser, LastReadAt: before}})
		if err == nil {
			t.Fatal("expected an error for a read outside every partition")
		}
		if reads := find(t, s, secret, models.MonthStart(before, 0)); len(reads) != 0 {
			t.Fatalf("expected nothing stored, got %+v", reads)
		}
	})
}
