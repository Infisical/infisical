//go:build integration

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/store"
	honeytokentest "github.com/infisical/api/internal/domain/secretscanning/honeytoken/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func (s seeder) insert(ctx context.Context, sql string, args pgx.NamedArgs) (uuid.UUID, error) {
	var id uuid.UUID
	err := pgtx.PoolConn(s.db).Writer().QueryRow(ctx, sql+" RETURNING id", args).Scan(&id)
	return id, err
}

func (s seeder) Environment(ctx context.Context, projectID, slug string) (uuid.UUID, uuid.UUID, error) {
	envID, err := s.insert(ctx, `INSERT INTO project_environments (name, slug, position, "projectId") VALUES (@slug, @slug, 1, @projectId)`,
		pgx.NamedArgs{"slug": slug, "projectId": projectID})
	if err != nil {
		return uuid.Nil, uuid.Nil, err
	}
	root, err := s.insert(ctx, `INSERT INTO secret_folders (name, "envId") VALUES ('root', @envId)`, pgx.NamedArgs{"envId": envID})
	return envID, root, err
}

func (s seeder) Folder(ctx context.Context, parentID uuid.UUID, name string) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO secret_folders (name, "envId", "parentId") SELECT @name, "envId", id FROM secret_folders WHERE id = @parentId`,
		pgx.NamedArgs{"name": name, "parentId": parentID})
}

func (s seeder) SoftDeleteEnvironment(ctx context.Context, envID uuid.UUID) error {
	_, err := pgtx.PoolConn(s.db).Writer().Exec(ctx, `UPDATE project_environments SET "deleteAfter" = now() + interval '1 day' WHERE id = @id`,
		pgx.NamedArgs{"id": envID})
	return err
}

func (s seeder) HoneyToken(ctx context.Context, h honeytokentest.HoneyTokenSeed) (uuid.UUID, error) {
	status := string(h.Status)
	if status == "" {
		status = "active"
	}
	return s.insert(ctx, `INSERT INTO honey_tokens (name, type, status, "projectId", "folderId", "encryptedCredentials", "secretsMapping", config, "lastResetAt")
		VALUES (@name, 'aws', @status, @projectId, @folderId, '\x00', '{"accessKeyId":"AWS_ACCESS_KEY_ID"}', '{"managedBy":"instance"}', @lastResetAt)`,
		pgx.NamedArgs{"name": h.Name, "status": status, "projectId": h.ProjectID, "folderId": h.FolderID, "lastResetAt": h.LastResetAt})
}

func (s seeder) Event(ctx context.Context, honeyTokenID uuid.UUID, createdAt time.Time) (uuid.UUID, error) {
	return s.insert(ctx, `INSERT INTO honey_token_events ("honeyTokenId", "eventType", "createdAt", "updatedAt") VALUES (@id, 'aws.access-key-used', @at, @at)`,
		pgx.NamedArgs{"id": honeyTokenID, "at": createdAt})
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	honeytokentest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db}, func(t *testing.T) (string, uuid.UUID) {
		project := pgtest.NewProject(t, db)
		var org uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, project).Scan(&org); err != nil {
			t.Fatal(err)
		}
		return project, org
	})
}
