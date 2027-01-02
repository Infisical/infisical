package projectenvtest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/store"
)

// Fixtures supplies what the contract cannot create through the store.
type Fixtures struct {
	// NewProject returns the id of a fresh project.
	NewProject func(t *testing.T) string
	// NewUser returns the id of a fresh user.
	NewUser func(t *testing.T) uuid.UUID
}

// RunStoreContract is the behavior the in-memory and Postgres stores share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	insert := func(t *testing.T, projectID, slug string, position int) uuid.UUID {
		t.Helper()
		env, err := s.Insert(ctx, store.NewEnvironment{ProjectID: projectID, Name: slug, Slug: slug, Position: position})
		if err != nil || env == nil {
			t.Fatalf("Insert(%s): %v", slug, err)
		}
		return env.ID()
	}
	positionOf := func(t *testing.T, id uuid.UUID) int {
		t.Helper()
		env, err := s.FindIncludingDeleted(ctx, id)
		if err != nil || env == nil {
			t.Fatalf("FindIncludingDeleted: %v", err)
		}
		return env.Position()
	}

	t.Run("inserts and finds an environment", func(t *testing.T) {
		projectID := fx.NewProject(t)
		id := insert(t, projectID, "dev", 1)

		byID, err := s.FindByID(ctx, id)
		if err != nil || byID == nil || byID.Slug() != "dev" || byID.ProjectID() != projectID || byID.Position() != 1 {
			t.Fatalf("FindByID: %+v %v", byID, err)
		}
		if env, _ := s.FindInProject(ctx, id, projectID); env == nil {
			t.Fatal("FindInProject missed the environment")
		}
		if env, _ := s.FindInProject(ctx, id, fx.NewProject(t)); env != nil {
			t.Fatal("FindInProject found the environment in another project")
		}
		if env, _ := s.FindBySlug(ctx, projectID, "dev"); env == nil || env.ID() != id {
			t.Fatal("FindBySlug missed the environment")
		}
		if env, _ := s.FindAtPosition(ctx, projectID, 1); env == nil || env.ID() != id {
			t.Fatal("FindAtPosition missed the environment")
		}
		if env, err := s.FindByID(ctx, uuid.New()); env != nil || err != nil {
			t.Fatalf("missing row: %+v %v", env, err)
		}
		if count, _ := s.CountLive(ctx, projectID); count != 1 {
			t.Fatalf("CountLive = %d", count)
		}
	})

	t.Run("updates only the given fields", func(t *testing.T) {
		projectID := fx.NewProject(t)
		id := insert(t, projectID, "dev", 1)
		name := "Development"

		env, err := s.Update(ctx, id, store.Patch{Name: &name})

		if err != nil || env.Name() != name || env.Slug() != "dev" || env.Position() != 1 {
			t.Fatalf("Update: %+v %v", env, err)
		}
	})

	t.Run("moves positions", func(t *testing.T) {
		projectID := fx.NewProject(t)
		a, b, c := insert(t, projectID, "a", 1), insert(t, projectID, "b", 2), insert(t, projectID, "c", 3)

		if err := s.ShiftPositionsFrom(ctx, projectID, 2); err != nil {
			t.Fatal(err)
		}
		if positionOf(t, a) != 1 || positionOf(t, b) != 3 || positionOf(t, c) != 4 {
			t.Fatal("ShiftPositionsFrom moved the wrong rows")
		}
		if err := s.ClosePositionGap(ctx, projectID, 1); err != nil {
			t.Fatal(err)
		}
		if positionOf(t, a) != 1 || positionOf(t, b) != 2 || positionOf(t, c) != 3 {
			t.Fatal("ClosePositionGap moved the wrong rows")
		}
		// The position constraint is checked when a transaction commits, and the contract runs
		// without one, so the environment being moved is parked out of the way first.
		parked := 100
		if _, err := s.Update(ctx, a, store.Patch{Position: &parked}); err != nil {
			t.Fatal(err)
		}
		// a moves from 1 to 3: b and c move up.
		if err := s.MovePositions(ctx, projectID, 1, 3); err != nil {
			t.Fatal(err)
		}
		if positionOf(t, b) != 1 || positionOf(t, c) != 2 {
			t.Fatal("MovePositions down the list moved the wrong rows")
		}
		third := 3
		if _, err := s.Update(ctx, a, store.Patch{Position: &third}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Update(ctx, c, store.Patch{Position: &parked}); err != nil {
			t.Fatal(err)
		}
		// c moves from 2 to 1: b moves down.
		if err := s.MovePositions(ctx, projectID, 2, 1); err != nil {
			t.Fatal(err)
		}
		if positionOf(t, b) != 2 {
			t.Fatal("MovePositions up the list moved the wrong rows")
		}
		if last, _ := s.LastPosition(ctx, projectID); last != parked {
			t.Fatalf("LastPosition = %d", last)
		}
		if last, _ := s.LastPosition(ctx, fx.NewProject(t)); last != 0 {
			t.Fatalf("LastPosition of an empty project = %d", last)
		}
	})

	t.Run("a deleted environment keeps its slug and can be restored in time", func(t *testing.T) {
		projectID, userID := fx.NewProject(t), fx.NewUser(t)
		id := insert(t, projectID, "dev", 1)
		now := time.Now()

		deleted, err := s.SoftDelete(ctx, id, projectID, now.Add(time.Hour), now, store.DeletedBy{UserID: &userID}, 5)
		if err != nil || deleted == nil || !deleted.IsDeleted() || deleted.Position() != 5 || *deleted.Record().DeletedByUserID != userID {
			t.Fatalf("SoftDelete: %+v %v", deleted, err)
		}
		if again, _ := s.SoftDelete(ctx, id, projectID, now.Add(time.Hour), now, store.DeletedBy{}, 5); again != nil {
			t.Fatal("deleted an environment twice")
		}
		if env, _ := s.FindByID(ctx, id); env != nil {
			t.Fatal("a deleted environment is still live")
		}
		if env, _ := s.FindBySlug(ctx, projectID, "dev"); env != nil {
			t.Fatal("a deleted environment is still found by slug")
		}
		if holder, _ := s.FindSlugHolder(ctx, projectID, "dev"); holder == nil || !holder.IsDeleted() {
			t.Fatal("a deleted environment no longer holds its slug")
		}
		if count, _ := s.CountLive(ctx, projectID); count != 0 {
			t.Fatalf("CountLive = %d", count)
		}

		if late, _ := s.Restore(ctx, id, projectID, 1, now.Add(2*time.Hour)); late != nil {
			t.Fatal("restored after the grace period")
		}
		restored, err := s.Restore(ctx, id, projectID, 1, now)
		if err != nil || restored == nil || restored.IsDeleted() || restored.Position() != 1 || restored.Record().DeletedByUserID != nil {
			t.Fatalf("Restore: %+v %v", restored, err)
		}
		if again, _ := s.Restore(ctx, id, projectID, 1, now); again != nil {
			t.Fatal("restored a live environment")
		}
	})

	t.Run("deletes for good", func(t *testing.T) {
		projectID := fx.NewProject(t)
		id := insert(t, projectID, "dev", 1)

		if wrong, _ := s.Delete(ctx, id, fx.NewProject(t)); wrong != nil {
			t.Fatal("deleted through another project")
		}
		deleted, err := s.Delete(ctx, id, projectID)
		if err != nil || deleted == nil || deleted.ID() != id {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if env, _ := s.FindIncludingDeleted(ctx, id); env != nil {
			t.Fatal("the environment is still there")
		}
		if again, err := s.Delete(ctx, id, projectID); again != nil || err != nil {
			t.Fatalf("second Delete: %+v %v", again, err)
		}
	})

	t.Run("discovers and deletes expired environments only", func(t *testing.T) {
		projectID := fx.NewProject(t)
		oldest := insert(t, projectID, "oldest", 1)
		due := insert(t, projectID, "due", 2)
		future := insert(t, projectID, "future", 3)
		live := insert(t, projectID, "live", 4)
		now := time.Now().Truncate(time.Second)
		for i, id := range []uuid.UUID{oldest, due, future} {
			deadline := now.Add(time.Duration(i-1) * time.Hour)
			if env, err := s.SoftDelete(ctx, id, projectID, deadline, now.Add(-2*time.Hour), store.DeletedBy{}, i+1); err != nil || env == nil {
				t.Fatalf("SoftDelete: %v %v", env, err)
			}
		}
		expired, err := s.ListExpired(ctx, now, 1)
		if err != nil || len(expired) != 1 || expired[0].ID() != oldest {
			t.Fatalf("oldest expired: %v %v", expired, err)
		}
		expired, err = s.ListExpired(ctx, now, 3)
		if err != nil || len(expired) != 2 || expired[1].ID() != due {
			t.Fatalf("all expired: %v %v", expired, err)
		}
		if env, err := s.DeleteIfExpired(ctx, due, fx.NewProject(t), now); err != nil || env != nil {
			t.Fatalf("another project: %v %v", env, err)
		}
		for _, id := range []uuid.UUID{future, live, uuid.New()} {
			if env, err := s.DeleteIfExpired(ctx, id, projectID, now); err != nil || env != nil {
				t.Fatalf("not expired: %v %v", env, err)
			}
		}
		if env, err := s.DeleteIfExpired(ctx, due, projectID, now); err != nil || env == nil || env.ID() != due {
			t.Fatalf("delete due: %v %v", env, err)
		}
		if env, err := s.FindIncludingDeleted(ctx, due); err != nil || env != nil {
			t.Fatalf("deleted row still present: %v %v", env, err)
		}
	})
}
