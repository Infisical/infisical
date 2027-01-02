package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func (p *Postgres) ListByFolder(ctx context.Context, folderID uuid.UUID) ([]models.NotificationConfig, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "folderId", "workflowIntegrationId", channels, events, "createdAt"
		FROM pam_folder_notification_configs WHERE "folderId" = $1 ORDER BY "createdAt" ASC`, folderID)
	if err != nil {
		return nil, errutil.DatabaseErr("Find PAM folder notification configs by folder ID").WithErrf("store.ListByFolder(folder=%s): %w", folderID, err)
	}
	configs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.NotificationConfig, error) {
		var c models.NotificationConfig
		var channels, events []byte
		err := row.Scan(&c.ID, &c.FolderID, &c.WorkflowIntegrationID, &channels, &events, &c.CreatedAt)
		c.Channels, c.Events = models.ParseChannels(channels), models.ParseEvents(events)
		return c, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find PAM folder notification configs by folder ID").WithErrf("store.ListByFolder(folder=%s): %w", folderID, err)
	}
	return configs, nil
}

func (p *Postgres) DeleteByIDs(ctx context.Context, ids []uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM pam_folder_notification_configs WHERE id = ANY($1)`, ids); err != nil {
		return errutil.DatabaseErr("Delete PAM folder notification configs").WithErrf("store.DeleteByIDs: %w", err)
	}
	return nil
}
