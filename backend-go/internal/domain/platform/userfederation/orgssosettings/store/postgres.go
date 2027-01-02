package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, COALESCE("authEnforced", false) AS "authEnforced", COALESCE("scimEnabled", false) AS "scimEnabled",
	"googleSsoAuthEnforced", "googleSsoAuthLastUsed", "bypassOrgAuthEnabled", "ssoMfaTrust", "trustSsoEmails"`

type row struct {
	ID                    uuid.UUID  `db:"id"`
	AuthEnforced          bool       `db:"authEnforced"`
	ScimEnabled           bool       `db:"scimEnabled"`
	GoogleSsoAuthEnforced bool       `db:"googleSsoAuthEnforced"`
	GoogleSsoAuthLastUsed *time.Time `db:"googleSsoAuthLastUsed"`
	BypassOrgAuthEnabled  bool       `db:"bypassOrgAuthEnabled"`
	SsoMfaTrust           string     `db:"ssoMfaTrust"`
	TrustSsoEmails        bool       `db:"trustSsoEmails"`
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Settings, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query organization SSO settings").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query organization SSO settings").WithErrf("%s: %w", op, err)
	}
	return models.Restore(models.Record{
		OrgID: r.ID, AuthEnforced: r.AuthEnforced, ScimEnabled: r.ScimEnabled,
		GoogleSsoAuthEnforced: r.GoogleSsoAuthEnforced, GoogleSsoAuthLastUsed: r.GoogleSsoAuthLastUsed,
		BypassOrgAuthEnabled: r.BypassOrgAuthEnabled, SsoMfaTrust: models.MFATrust(r.SsoMfaTrust), TrustSsoEmails: r.TrustSsoEmails,
	}), nil
}

func (s *postgres) FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Settings, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID})
	return one(rows, err, "orgssosettings.FindByOrgID")
}

func (s *postgres) FindByOrgIDForUpdate(ctx context.Context, orgID uuid.UUID) (*models.Settings, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+columns+` FROM organizations WHERE id = @id FOR NO KEY UPDATE`, pgx.NamedArgs{"id": orgID})
	return one(rows, err, "orgssosettings.FindByOrgIDForUpdate")
}

func (s *postgres) SaveSignInSettings(ctx context.Context, settings *models.Settings) (*models.Settings, error) {
	rec := settings.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE organizations
		SET "authEnforced" = @authEnforced, "googleSsoAuthEnforced" = @googleSsoAuthEnforced,
			"bypassOrgAuthEnabled" = @bypassOrgAuthEnabled, "ssoMfaTrust" = @ssoMfaTrust, "trustSsoEmails" = @trustSsoEmails
		WHERE id = @id
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.OrgID, "authEnforced": rec.AuthEnforced, "googleSsoAuthEnforced": rec.GoogleSsoAuthEnforced,
		"bypassOrgAuthEnabled": rec.BypassOrgAuthEnabled, "ssoMfaTrust": string(rec.SsoMfaTrust), "trustSsoEmails": rec.TrustSsoEmails,
	})
	return one(rows, err, "orgssosettings.SaveSignInSettings")
}

func (s *postgres) SaveEnforcementDisabled(ctx context.Context, settings *models.Settings) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE organizations SET "authEnforced" = @authEnforced, "scimEnabled" = @scimEnabled WHERE id = @id`,
		pgx.NamedArgs{"id": settings.OrgID(), "authEnforced": settings.IsSsoEnforced(), "scimEnabled": settings.IsScimEnabled()})
	if err != nil {
		return errutil.DatabaseErr("Failed to update organization SSO enforcement").WithErrf("orgssosettings.SaveEnforcementDisabled: %w", err)
	}
	return nil
}

func (s *postgres) SaveGoogleSsoLastUsed(ctx context.Context, settings *models.Settings) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE organizations SET "googleSsoAuthLastUsed" = @lastUsed WHERE id = @id`,
		pgx.NamedArgs{"id": settings.OrgID(), "lastUsed": settings.Record().GoogleSsoAuthLastUsed})
	if err != nil {
		return errutil.DatabaseErr("Failed to update Google SSO last used").WithErrf("orgssosettings.SaveGoogleSsoLastUsed: %w", err)
	}
	return nil
}
