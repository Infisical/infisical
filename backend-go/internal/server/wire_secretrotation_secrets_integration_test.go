//go:build integration

package server

import (
	"context"
	"testing"

	"github.com/google/uuid"

	eventsmodels "github.com/infisical/api/internal/domain/platform/events/models"
	reminderstore "github.com/infisical/api/internal/domain/platform/reminder/store"
	rotationmodels "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	rotationservice "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type recordedSecretEvents struct{ data []rotationSecretModifiedData }

func (r *recordedSecretEvents) EmitIn(_ context.Context, _ *pgtx.Tx, events []eventsmodels.Input) error {
	for _, e := range events {
		r.data = append(r.data, e.Data.(rotationSecretModifiedData))
	}
	return nil
}

type recordedReminderDeletes struct{ ids []string }

func (r *recordedReminderDeletes) DeleteBySecret(_ context.Context, _ reminderstore.Store, _ *pgtx.Tx, id string) error {
	r.ids = append(r.ids, id)
	return nil
}

func newRotationFolder(t *testing.T, db pg.DB, projectID, env, name string) rotationmodels.Location {
	t.Helper()
	loc := rotationmodels.Location{ProjectID: projectID, EnvSlug: env, EnvName: env, FolderPath: "/"}
	err := db.Primary().QueryRow(t.Context(), `
		INSERT INTO project_environments (name, slug, "projectId", position)
		VALUES ($1, $1, $2::text, (SELECT count(*) + 1 FROM project_environments WHERE "projectId" = $2::text)) RETURNING id`,
		env, projectID).Scan(&loc.EnvID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Primary().QueryRow(t.Context(), `
		INSERT INTO secret_folders (name, "envId", version) VALUES ($1, $2, 1) RETURNING id`, name, loc.EnvID).Scan(&loc.FolderID); err != nil {
		t.Fatal(err)
	}
	return loc
}

func TestRotationSecrets_WritesVersionsCommitsAndEvents(t *testing.T) {
	ctx := t.Context()
	db := pgtest.New(t)
	events, reminders := &recordedSecretEvents{}, &recordedReminderDeletes{}
	s := rotationSecrets{
		db: db, conns: pgtx.NewRunner(db, func(c pgtx.Conn) pgtx.Conn { return c }),
		events: events, reminders: reminders,
	}
	projectID := pgtest.NewProject(t, db)
	dev := newRotationFolder(t, db, projectID, "dev", "root")
	prod := newRotationFolder(t, db, projectID, "prod", "root")
	identity := &auth.Identity{Actor: auth.ActorTypeIdentity}
	if err := db.Primary().QueryRow(ctx, `INSERT INTO identities (name, "orgId") SELECT 'rotator', "orgId" FROM projects WHERE id = $1 RETURNING id`,
		projectID).Scan(&identity.ActorID); err != nil {
		t.Fatal(err)
	}
	run := func(work func(tx *pgtx.Tx) error) {
		t.Helper()
		if err := s.conns.Run(ctx, func(_ context.Context, _ pgtx.Conn, tx *pgtx.Tx) error { return work(tx) }); err != nil {
			t.Fatal(err)
		}
	}
	scalar := func(dest any, sql string, args ...any) {
		t.Helper()
		if err := db.Primary().QueryRow(ctx, sql, args...).Scan(dest); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	sealed := func(user, password string) []rotationservice.SealedSecret {
		return []rotationservice.SealedSecret{
			{Key: "DB_USER", EncryptedValue: []byte(user), BlindIndex: "idx-" + user, OrgBlindIndex: "org-" + user},
			{Key: "DB_PASSWORD", EncryptedValue: []byte(password), BlindIndex: "idx-" + password, OrgBlindIndex: "org-" + password},
		}
	}
	commitChanges := func(message string) (changes int, actorType string) {
		t.Helper()
		scalar(&actorType, `SELECT "actorType" FROM folder_commits WHERE message = $1 ORDER BY "commitId" DESC LIMIT 1`, message)
		scalar(&changes, `SELECT count(*) FROM folder_commit_changes c JOIN folder_commits f ON f.id = c."folderCommitId"
			WHERE f.id = (SELECT id FROM folder_commits WHERE message = $1 ORDER BY "commitId" DESC LIMIT 1)`, message)
		return changes, actorType
	}

	var ids []uuid.UUID
	run(func(tx *pgtx.Tx) error {
		var err error
		ids, err = s.Insert(ctx, tx, rotationservice.SecretsWrite{Location: dev, Actor: identity, Values: sealed("u1", "p1")})
		return err
	})
	if len(ids) != 2 {
		t.Fatalf("inserted %v", ids)
	}
	if n, actorType := commitChanges("Secret Created"); n != 2 || actorType != "identity" {
		t.Fatalf("create commit: %d changes by %s", n, actorType)
	}
	var actorName string
	scalar(&actorName, `SELECT "actorMetadata"->>'name' FROM folder_commits WHERE message = 'Secret Created'`)
	if actorName != "rotator" {
		t.Fatalf("commit actor name %q", actorName)
	}
	conflicts, err := s.ConflictingKeys(ctx, nil, dev.FolderID, []string{"OTHER", "DB_PASSWORD", "DB_USER"})
	if err != nil || len(conflicts) != 2 || conflicts[0] != "DB_PASSWORD" {
		t.Fatalf("ConflictingKeys = %v %v", conflicts, err)
	}

	t.Run("a rotation bumps the version and commits only the values that changed", func(t *testing.T) {
		run(func(tx *pgtx.Tx) error {
			return s.UpdateValues(ctx, tx, rotationservice.SecretsWrite{Location: dev, Values: sealed("u1", "p2")})
		})
		var version, versions int
		var index string
		scalar(&version, `SELECT version FROM secrets_v2 WHERE "folderId" = $1 AND key = 'DB_PASSWORD'`, dev.FolderID)
		scalar(&index, `SELECT "secretValueBlindIndex" FROM secrets_v2 WHERE "folderId" = $1 AND key = 'DB_PASSWORD'`, dev.FolderID)
		scalar(&versions, `SELECT count(*) FROM secret_versions_v2 WHERE "folderId" = $1`, dev.FolderID)
		if version != 2 || index != "idx-p2" || versions != 4 {
			t.Fatalf("version %d, index %s, %d versions", version, index, versions)
		}
		if n, actorType := commitChanges("Secret Updated"); n != 1 || actorType != "platform" {
			t.Fatalf("update commit: %d changes by %s", n, actorType)
		}
	})

	t.Run("a missing secret fails the update", func(t *testing.T) {
		err := s.conns.Run(ctx, func(ctx context.Context, _ pgtx.Conn, tx *pgtx.Tx) error {
			return s.UpdateValues(ctx, tx, rotationservice.SecretsWrite{Location: dev, Values: []rotationservice.SealedSecret{{Key: "GONE"}}})
		})
		if err == nil || err.Error() != "Failed to update document" {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("renaming keeps the value", func(t *testing.T) {
		run(func(tx *pgtx.Tx) error {
			return s.Rename(ctx, tx, rotationservice.SecretsRename{Location: dev, Actor: identity,
				NewKeys: map[string]string{"DB_USER": "DB_USER", "DB_PASSWORD": "DB_PASS"}})
		})
		var value string
		scalar(&value, `SELECT convert_from("encryptedValue", 'UTF8') FROM secrets_v2 WHERE "folderId" = $1 AND key = 'DB_PASS'`, dev.FolderID)
		if value != "p2" {
			t.Fatalf("renamed value %q", value)
		}
		if n, _ := commitChanges("Secret Updated"); n != 1 {
			t.Fatalf("want only the renamed secret committed, got %d", n)
		}
	})

	t.Run("a move takes the versions along and replaces the destination", func(t *testing.T) {
		run(func(tx *pgtx.Tx) error {
			_, err := s.Insert(ctx, tx, rotationservice.SecretsWrite{Location: prod, Values: sealed("old", "old")[:1]})
			return err
		})
		events.data = nil
		run(func(tx *pgtx.Tx) error {
			return s.Move(ctx, tx, rotationservice.SecretsMove{From: dev, To: prod, Keys: []string{"DB_USER", "DB_PASS"}, OverwriteKeys: []string{"DB_USER"}})
		})
		var inProd, versionsInDev int
		scalar(&inProd, `SELECT count(*) FROM secrets_v2 WHERE "folderId" = $1`, prod.FolderID)
		scalar(&versionsInDev, `SELECT count(*) FROM secret_versions_v2 WHERE "folderId" = $1`, dev.FolderID)
		if inProd != 2 || versionsInDev != 0 {
			t.Fatalf("%d secrets in prod, %d versions left in dev", inProd, versionsInDev)
		}
		if len(events.data) != 3 || events.data[0].ModificationType != "deleted" || events.data[1].Previous == nil || events.data[1].Previous.Environment != "dev" {
			t.Fatalf("events %+v", events.data)
		}
	})

	t.Run("deleting removes the secrets and their reminders and commits the deletion", func(t *testing.T) {
		run(func(tx *pgtx.Tx) error {
			return s.DeleteShared(ctx, tx, prod, []string{"DB_USER", "DB_PASS"})
		})
		var left int
		scalar(&left, `SELECT count(*) FROM secrets_v2 WHERE "folderId" = $1`, prod.FolderID)
		if left != 0 || len(reminders.ids) != 2 {
			t.Fatalf("%d secrets left, reminders deleted for %v", left, reminders.ids)
		}
		if n, _ := commitChanges("Secret Deleted"); n != 2 {
			t.Fatalf("delete commit has %d changes", n)
		}
	})
}
