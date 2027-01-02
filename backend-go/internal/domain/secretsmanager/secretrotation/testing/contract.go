package secretrotationtest

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
)

// Place is somewhere a rotation can live: a folder of a project and a connection of its org.
type Place struct {
	Location   models.Location
	Connection models.Connection
}

// NewRotation builds a PostgreSQL credentials rotation at place.
func NewRotation(t *testing.T, place Place, name string, now time.Time) *models.Rotation {
	t.Helper()
	mapping, err := models.ParseSecretsMapping([]byte(`{"username":"DB_USER","password":"DB_PASS"}`))
	if err != nil {
		t.Fatal(err)
	}
	rotation, err := models.New(models.NewInput{
		Name: name, Type: models.TypePostgresCredentials,
		Parameters:     json.RawMessage(`{"username1":"a","username2":"b"}`),
		SecretsMapping: mapping, EncryptedGeneratedCredentials: []byte("cipher"),
		IsAutoRotationEnabled: true, RotationInterval: 1, Location: place.Location, Connection: place.Connection,
		Now: now,
	}, models.Clock{Now: func() time.Time { return now }, DevelopmentMode: false, TestMode: false})
	if err != nil {
		t.Fatal(err)
	}
	return rotation
}

// RunStoreContract is the behaviour every store.Store must have. newPlace returns a folder and
// connection the store can attach rotations to; insertSecret returns the ID of a secret in it.
func RunStoreContract(t *testing.T, s store.Store, newPlace func(t *testing.T) Place, insertSecret func(t *testing.T, place Place) uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)

	t.Run("create then find by id and name", func(t *testing.T) {
		place := newPlace(t)
		created, err := s.Create(ctx, NewRotation(t, place, "rotation", now))
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.Location != place.Location || rec.Connection != place.Connection || rec.CreatedAt.IsZero() {
			t.Fatalf("unexpected created rotation: %+v", rec)
		}
		if string(rec.SecretsMapping.JSON()) == "" || len(rec.SecretsMapping) != 2 || rec.Status != models.StatusSuccess {
			t.Fatalf("unexpected mapping or status: %+v", rec)
		}
		byID, err := s.FindByID(ctx, rec.ID)
		if err != nil || byID == nil || byID.Name() != "rotation" {
			t.Fatalf("FindByID = %v, %v", byID, err)
		}
		byName, err := s.FindByName(ctx, place.Location.FolderID, "rotation")
		if err != nil || byName == nil || byName.ID() != rec.ID {
			t.Fatalf("FindByName = %v, %v", byName, err)
		}
		missing, err := s.FindByName(ctx, place.Location.FolderID, "other")
		if err != nil || missing != nil {
			t.Fatalf("FindByName(other) = %v, %v", missing, err)
		}
	})

	t.Run("missing id finds nothing", func(t *testing.T) {
		found, err := s.FindByID(ctx, uuid.New())
		if err != nil || found != nil {
			t.Fatalf("FindByID = %v, %v", found, err)
		}
	})

	t.Run("list and count by project, optionally by type", func(t *testing.T) {
		place := newPlace(t)
		first, _ := s.Create(ctx, NewRotation(t, place, "first", now))
		second, _ := s.Create(ctx, NewRotation(t, place, "second", now))
		all, err := s.ListByProject(ctx, place.Location.ProjectID, nil)
		if err != nil || len(all) != 2 || all[0].ID() != first.ID() || all[1].ID() != second.ID() {
			t.Fatalf("ListByProject = %v, %v", all, err)
		}
		other := models.TypeMySQLCredentials
		none, err := s.ListByProject(ctx, place.Location.ProjectID, &other)
		if err != nil || len(none) != 0 {
			t.Fatalf("ListByProject(mysql) = %v, %v", none, err)
		}
		count, err := s.CountByProject(ctx, place.Location.ProjectID)
		if err != nil || count != 2 {
			t.Fatalf("CountByProject = %d, %v", count, err)
		}
	})

	t.Run("save writes mutable columns", func(t *testing.T) {
		place := newPlace(t)
		created, _ := s.Create(ctx, NewRotation(t, place, "saved", now))
		name := "renamed"
		off := false
		clock := models.Clock{Now: func() time.Time { return now }, DevelopmentMode: false, TestMode: false}
		if err := created.Apply(models.Update{Name: &name, IsAutoRotationEnabled: &off}, clock, now); err != nil {
			t.Fatal(err)
		}
		created.MarkFailed([]byte("msg"), nil, now, clock)
		saved, err := s.Save(ctx, created)
		if err != nil || saved == nil {
			t.Fatalf("Save = %v, %v", saved, err)
		}
		rec := saved.Record()
		if rec.Name != "renamed" || rec.IsAutoRotationEnabled || rec.Status != models.StatusFailed || string(rec.EncryptedLastRotationMessage) != "msg" {
			t.Fatalf("unexpected saved rotation: %+v", rec)
		}
	})

	t.Run("list due skips disabled and future rotations", func(t *testing.T) {
		place := newPlace(t)
		due, _ := s.Create(ctx, NewRotation(t, place, "due", now))
		later := NewRotation(t, place, "later", now)
		_, _ = s.Create(ctx, later)
		rotateBy := *due.NextRotationAt()
		found, err := s.ListDue(ctx, rotateBy)
		if err != nil {
			t.Fatal(err)
		}
		seen := false
		for _, r := range found {
			if r.ID() == due.ID() {
				seen = true
			}
		}
		if !seen {
			t.Fatalf("due rotation missing from ListDue")
		}
		before, err := s.ListDue(ctx, rotateBy.Add(-time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range before {
			if r.ID() == due.ID() {
				t.Fatalf("rotation listed before it is due")
			}
		}
	})

	t.Run("secret mappings and delete", func(t *testing.T) {
		place := newPlace(t)
		created, _ := s.Create(ctx, NewRotation(t, place, "mapped", now))
		secret := insertSecret(t, place)
		if err := s.AddSecretMappings(ctx, created.ID(), []uuid.UUID{secret}); err != nil {
			t.Fatal(err)
		}
		ids, err := s.MappedSecretIDs(ctx, created.ID())
		if err != nil || len(ids) != 1 || ids[0] != secret {
			t.Fatalf("MappedSecretIDs = %v, %v", ids, err)
		}
		if err := s.Delete(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		gone, err := s.FindByID(ctx, created.ID())
		if err != nil || gone != nil {
			t.Fatalf("FindByID after delete = %v, %v", gone, err)
		}
		ids, err = s.MappedSecretIDs(ctx, created.ID())
		if err != nil || len(ids) != 0 {
			t.Fatalf("mappings after delete = %v, %v", ids, err)
		}
	})
}
