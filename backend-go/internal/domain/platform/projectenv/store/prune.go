package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type PruneKind string

const (
	SecretVersions      PruneKind = "secret versions"
	SecretReferences    PruneKind = "secret references"
	ApprovalSecretLinks PruneKind = "approval secret links"
	Secrets             PruneKind = "secrets"
)

func (s *Postgres) PruneBatch(ctx context.Context, envID uuid.UUID, kind PruneKind, limit int) (int, error) {
	tx := s.conn.Writer()
	if _, err := tx.Exec(ctx, `SET LOCAL statement_timeout = '30s'`); err != nil {
		return 0, fmt.Errorf("setting cleanup statement timeout: %w", err)
	}
	const folders = `SELECT id FROM secret_folders WHERE "envId" = $1`
	const secrets = `SELECT id FROM secrets_v2 WHERE "folderId" IN (` + folders + `)`
	var query string
	switch kind {
	case SecretVersions:
		query = `DELETE FROM secret_versions_v2 WHERE id IN (
			SELECT id FROM secret_versions_v2 WHERE "folderId" IN (` + folders + `) LIMIT $2)`
	case SecretReferences:
		query = `DELETE FROM secret_references_v2 WHERE id IN (
			SELECT id FROM secret_references_v2 WHERE "secretId" IN (` + secrets + `) LIMIT $2)`
	case ApprovalSecretLinks:
		query = `UPDATE secret_approval_requests_secrets_v2 SET "secretId" = NULL WHERE id IN (
			SELECT id FROM secret_approval_requests_secrets_v2 WHERE "secretId" IN (` + secrets + `) LIMIT $2)`
	case Secrets:
		ids, err := s.secretBatchIDs(ctx, envID, limit, secrets)
		if err != nil || len(ids) == 0 {
			return 0, err
		}
		// The rotation mapping's deferred FK prevents deleting the secret alone.
		if _, err := tx.Exec(ctx, `DELETE FROM secret_rotation_v2_secret_mappings WHERE "secretId" = ANY($1)`, ids); err != nil {
			return 0, fmt.Errorf("deleting rotation mappings: %w", err)
		}
		tag, err := tx.Exec(ctx, `DELETE FROM secrets_v2 WHERE id = ANY($1)`, ids)
		return int(tag.RowsAffected()), err
	default:
		return 0, fmt.Errorf("unknown environment prune kind %q", kind)
	}
	tag, err := tx.Exec(ctx, query, envID, limit)
	return int(tag.RowsAffected()), err
}

func (s *Postgres) secretBatchIDs(ctx context.Context, envID uuid.UUID, limit int, query string) ([]uuid.UUID, error) {
	rows, err := s.conn.Writer().Query(ctx, query+` LIMIT $2`, envID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}
