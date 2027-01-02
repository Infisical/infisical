package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

var _ Store = (*Postgres)(nil)

func (p *Postgres) FindLive(ctx context.Context, id uuid.UUID) (*models.HoneyToken, error) {
	var (
		ht                       models.HoneyToken
		mapping, config          []byte
		envID                    *uuid.UUID
		envName, envSlug, folder *string
	)
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT ht.id, ht.name, ht.description, ht.type, ht.status, ht."projectId", ht."folderId", ht."secretsMapping", ht.config,
			ht."lastCheckError", ht."lastResetAt", ht."createdAt", ht."updatedAt", e.id, e.name, e.slug, CASE WHEN e.id IS NOT NULL THEN f.name END
		FROM honey_tokens ht
		LEFT JOIN secret_folders f ON f.id = ht."folderId"
		LEFT JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE ht.id = @id AND ht."folderId" IS NOT NULL`, pgx.NamedArgs{"id": id}).
		Scan(&ht.ID, &ht.Name, &ht.Description, &ht.Type, &ht.Status, &ht.ProjectID, &ht.FolderID, &mapping, &config,
			&ht.LastCheckError, &ht.LastResetAt, &ht.CreatedAt, &ht.UpdatedAt, &envID, &envName, &envSlug, &folder)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err == nil {
		err = json.Unmarshal(mapping, &ht.SecretsMapping)
	}
	if err == nil {
		err = json.Unmarshal(config, &ht.Config)
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find honey token").WithErrf("honeytoken.FindLive(id=%s): %w", id, err)
	}
	if envID != nil {
		ht.Environment = &models.Environment{ID: *envID, Name: *envName, Slug: *envSlug}
		ht.FolderName = folder
	}
	return &ht, nil
}

// maxFolderDepth stops the walk up a corrupt, cyclic folder tree.
const maxFolderDepth = 100

func (p *Postgres) FolderLocation(ctx context.Context, projectID string, folderID uuid.UUID) (*models.Location, error) {
	var loc models.Location
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		WITH RECURSIVE ancestry AS (
			SELECT id, "parentId", name, 0 AS depth FROM secret_folders WHERE id = @folderId
			UNION ALL
			SELECT parent.id, parent."parentId", parent.name, ancestry.depth + 1
			FROM secret_folders parent JOIN ancestry ON parent.id = ancestry."parentId"
			WHERE ancestry.depth < @maxDepth
		)
		SELECT e.slug,
			'/' || COALESCE((SELECT string_agg(name, '/' ORDER BY depth DESC) FROM ancestry WHERE "parentId" IS NOT NULL), '')
		FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
		WHERE f.id = @folderId AND e."projectId" = @projectId AND e."deleteAfter" IS NULL`,
		pgx.NamedArgs{"folderId": folderID, "projectId": projectID, "maxDepth": maxFolderDepth}).Scan(&loc.EnvironmentSlug, &loc.SecretPath)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("honeytoken.FolderLocation(folder=%s): %w", folderID, err)
	}
	return &loc, nil
}

func (p *Postgres) CountLiveByOrg(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(ht.id) FROM honey_tokens ht JOIN projects p ON p.id = ht."projectId"
		WHERE p."orgId" = @orgId AND p."deleteAfter" IS NULL AND ht.status <> 'revoked' AND ht."folderId" IS NOT NULL`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count honey tokens").WithErrf("honeytoken.CountLiveByOrg(org=%s): %w", orgID, err)
	}
	return count, nil
}

func (p *Postgres) ListEvents(ctx context.Context, honeyTokenID uuid.UUID, since *time.Time, offset, limit int) ([]models.Event, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "honeyTokenId", "eventType", metadata, "createdAt", "updatedAt" FROM honey_token_events
		WHERE "honeyTokenId" = @id AND (@since::timestamptz IS NULL OR "createdAt" > @since)
		ORDER BY "createdAt" DESC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"id": honeyTokenID, "since": since, "offset": offset, "limit": limit})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list honey token events").WithErrf("honeytoken.ListEvents(id=%s): %w", honeyTokenID, err)
	}
	events, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Event, error) {
		var e models.Event
		err := row.Scan(&e.ID, &e.HoneyTokenID, &e.EventType, &e.Metadata, &e.CreatedAt, &e.UpdatedAt)
		return e, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list honey token events").WithErrf("honeytoken.ListEvents(id=%s): %w", honeyTokenID, err)
	}
	return events, nil
}

func (p *Postgres) CountEvents(ctx context.Context, honeyTokenID uuid.UUID, since *time.Time) (int, error) {
	var count int
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(id) FROM honey_token_events WHERE "honeyTokenId" = @id AND (@since::timestamptz IS NULL OR "createdAt" > @since)`,
		pgx.NamedArgs{"id": honeyTokenID, "since": since}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count honey token events").WithErrf("honeytoken.CountEvents(id=%s): %w", honeyTokenID, err)
	}
	return count, nil
}
