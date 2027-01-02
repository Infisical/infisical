package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	FindProjectBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error)
}

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (s *postgres) FindProjectBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*models.Project, error) {
	// TODO(port): projects and organizations — use their project and privilege-system readers.
	var id, name, kind string
	var legacy, newSystem bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT p.id,p.name,p.type,p."isLegacyAdditionalPrivilegesEnabled",o."shouldUseNewPrivilegeSystem"
 FROM projects p JOIN organizations o ON o.id=p."orgId"
 WHERE p."orgId"=@org AND p.slug=@slug AND p."deleteAfter" IS NULL`, pgx.NamedArgs{"org": orgID, "slug": slug}).Scan(&id, &name, &kind, &legacy, &newSystem)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find project by slug").WithErr(err)
	}
	return models.RestoreProject(id, name, kind, legacy, newSystem), nil
}
