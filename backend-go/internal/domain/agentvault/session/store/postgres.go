package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by agent_vault_sessions.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const sessionColumns = `s.id, s."projectId", s."userId", s."identityId", s."actorType", s."actorName", s."actorEmail",
	s."onBehalfOfUserId", s."onBehalfOfUserName", s."onBehalfOfUserEmail", s.label, s.source, s."oauthTokenSessionId",
	s."oauthClientId", s."oauthClientName", s."expiresAt", s."revokedAt", s."createdAt"`

type sessionRow struct {
	ID                  uuid.UUID  `db:"id"`
	ProjectID           string     `db:"projectId"`
	UserID              *uuid.UUID `db:"userId"`
	IdentityID          *uuid.UUID `db:"identityId"`
	ActorType           *string    `db:"actorType"`
	ActorName           string     `db:"actorName"`
	ActorEmail          *string    `db:"actorEmail"`
	OnBehalfOfUserID    *uuid.UUID `db:"onBehalfOfUserId"`
	OnBehalfOfUserName  *string    `db:"onBehalfOfUserName"`
	OnBehalfOfUserEmail *string    `db:"onBehalfOfUserEmail"`
	Label               *string    `db:"label"`
	Source              string     `db:"source"`
	OauthTokenSessionID *uuid.UUID `db:"oauthTokenSessionId"`
	OauthClientID       *string    `db:"oauthClientId"`
	OauthClientName     *string    `db:"oauthClientName"`
	ExpiresAt           *time.Time `db:"expiresAt"`
	RevokedAt           *time.Time `db:"revokedAt"`
	CreatedAt           time.Time  `db:"createdAt"`
}

func (r sessionRow) record() models.Record {
	return models.Record{
		ID: r.ID, ProjectID: r.ProjectID, UserID: r.UserID, IdentityID: r.IdentityID, ActorType: r.ActorType,
		ActorName: r.ActorName, ActorEmail: r.ActorEmail, OnBehalfOfUserID: r.OnBehalfOfUserID,
		OnBehalfOfUserName: r.OnBehalfOfUserName, OnBehalfOfUserEmail: r.OnBehalfOfUserEmail, Label: r.Label,
		Source: models.Source(r.Source), OauthTokenSessionID: r.OauthTokenSessionID, OauthClientID: r.OauthClientID,
		OauthClientName: r.OauthClientName, ExpiresAt: r.ExpiresAt, RevokedAt: r.RevokedAt, CreatedAt: r.CreatedAt,
	}
}

type listingRow struct {
	sessionRow
	UserUsername              *string    `db:"userUsername"`
	UserEmail                 *string    `db:"userEmail"`
	UserFirstName             *string    `db:"userFirstName"`
	UserLastName              *string    `db:"userLastName"`
	IdentityName              *string    `db:"identityName"`
	OnBehalfOfLiveUsername    *string    `db:"onBehalfOfLiveUsername"`
	OnBehalfOfLiveEmail       *string    `db:"onBehalfOfLiveEmail"`
	OnBehalfOfLiveFirstName   *string    `db:"onBehalfOfLiveFirstName"`
	OnBehalfOfLiveLastName    *string    `db:"onBehalfOfLiveLastName"`
	AccessBundleID            *uuid.UUID `db:"accessBundleId"`
	AccessBundleName          *string    `db:"accessBundleName"`
	LiveAccessBundleName      *string    `db:"liveAccessBundleName"`
}

func (r listingRow) listing() *models.Listing {
	rec := r.record()
	// The joined user's id comes from the session's own column, which is SET NULL with the account.
	user := models.LiveUser{Username: r.UserUsername, Email: r.UserEmail, FirstName: r.UserFirstName, LastName: r.UserLastName}
	if r.UserUsername != nil {
		user.ID = r.UserID
	}
	onBehalfOf := models.LiveUser{Username: r.OnBehalfOfLiveUsername, Email: r.OnBehalfOfLiveEmail,
		FirstName: r.OnBehalfOfLiveFirstName, LastName: r.OnBehalfOfLiveLastName}
	if r.OnBehalfOfLiveUsername != nil {
		onBehalfOf.ID = r.OnBehalfOfUserID
	}
	l := &models.Listing{
		Session:    models.RestoreSession(rec),
		Actor:      models.ActorOf(rec, user, r.IdentityName),
		OnBehalfOf: models.OnBehalfOfOf(rec, onBehalfOf),
	}
	if r.AccessBundleName != nil {
		name := *r.AccessBundleName
		if r.LiveAccessBundleName != nil {
			name = *r.LiveAccessBundleName
		}
		l.AccessBundle = &models.BundleRef{ID: r.AccessBundleID, Name: name}
	}
	return l
}

func (s *postgres) FindListing(ctx context.Context, projectID string, id uuid.UUID, owner *Owner, from pgtx.ReadFrom) (*models.Listing, error) {
	args := pgx.NamedArgs{"projectId": projectID, "id": id}
	where := `s."projectId" = @projectId AND s.id = @id`
	if owner != nil {
		switch {
		case owner.UserID != nil:
			where += ` AND s."userId" = @ownerId`
			args["ownerId"] = *owner.UserID
		case owner.IdentityID != nil:
			where += ` AND s."identityId" = @ownerId`
			args["ownerId"] = *owner.IdentityID
		default:
			return nil, nil
		}
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+sessionColumns+`,
			u.username AS "userUsername", u.email AS "userEmail", u."firstName" AS "userFirstName", u."lastName" AS "userLastName",
			i.name AS "identityName",
			ob.username AS "onBehalfOfLiveUsername", ob.email AS "onBehalfOfLiveEmail",
			ob."firstName" AS "onBehalfOfLiveFirstName", ob."lastName" AS "onBehalfOfLiveLastName",
			sab."accessBundleId", sab."accessBundleName", ab.name AS "liveAccessBundleName"
		FROM agent_vault_sessions s
		LEFT JOIN users u ON u.id = s."userId"
		LEFT JOIN identities i ON i.id = s."identityId"
		LEFT JOIN users ob ON ob.id = s."onBehalfOfUserId"
		LEFT JOIN agent_vault_session_access_bundles sab ON sab."sessionId" = s.id
		LEFT JOIN agent_vault_access_bundles ab ON ab.id = sab."accessBundleId"
		WHERE `+where+` ORDER BY sab.position LIMIT 1`, args)
	if err != nil {
		return nil, dbErr("agentvaultsession.FindListing", err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[listingRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("agentvaultsession.FindListing", err)
	}
	return row.listing(), nil
}

func (s *postgres) FindByID(ctx context.Context, projectID string, id uuid.UUID, from pgtx.ReadFrom) (*models.Session, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+sessionColumns+` FROM agent_vault_sessions s
		WHERE s.id = @id AND s."projectId" = @projectId`, pgx.NamedArgs{"id": id, "projectId": projectID})
	return one(rows, err, "agentvaultsession.FindByID")
}

func (s *postgres) FindByTokenHash(ctx context.Context, tokenHash string, from pgtx.ReadFrom) (*models.Session, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+sessionColumns+` FROM agent_vault_sessions s
		WHERE s."tokenHash" = @tokenHash`, pgx.NamedArgs{"tokenHash": tokenHash})
	return one(rows, err, "agentvaultsession.FindByTokenHash")
}

func (s *postgres) RevokeIfActive(ctx context.Context, id uuid.UUID, at time.Time) (*models.Session, error) {
	rows, err := s.conn.Writer().Query(ctx, `UPDATE agent_vault_sessions s SET "revokedAt" = @at
		WHERE s.id = @id AND s."revokedAt" IS NULL
			AND (s."userId" IS NOT NULL OR s."identityId" IS NOT NULL)
			AND (s."onBehalfOfUserName" IS NULL OR s."onBehalfOfUserId" IS NOT NULL)
			AND (s.source <> 'app' OR s."oauthTokenSessionId" IS NOT NULL)
		RETURNING `+sessionColumns, pgx.NamedArgs{"id": id, "at": at})
	return one(rows, err, "agentvaultsession.RevokeIfActive")
}

func (s *postgres) DeleteInlineSecrets(ctx context.Context, sessionID uuid.UUID) error {
	w := s.conn.Writer()
	args := pgx.NamedArgs{"sessionId": sessionID}
	if _, err := w.Exec(ctx, `WITH cleared AS (
			UPDATE agent_vault_services SET "encryptedCredential" = NULL, "encryptedHookSecret" = NULL, "secretsDeletedAt" = now()
			WHERE "sessionId" = @sessionId AND "secretsDeletedAt" IS NULL RETURNING id
		), headers AS (
			UPDATE agent_vault_service_custom_headers SET "encryptedValue" = NULL WHERE "serviceId" IN (SELECT id FROM cleared)
		)
		UPDATE agent_vault_service_substitutions SET "encryptedValue" = NULL WHERE "serviceId" IN (SELECT id FROM cleared)`, args); err != nil {
		return dbErr("agentvaultsession.DeleteInlineSecrets", err)
	}
	if _, err := w.Exec(ctx, `WITH cleared AS (
			UPDATE agent_vault_skills SET "filesDeletedAt" = now()
			WHERE "sessionId" = @sessionId AND "filesDeletedAt" IS NULL RETURNING id
		)
		UPDATE agent_vault_skill_versions SET "encryptedFiles" = NULL WHERE "skillId" IN (SELECT id FROM cleared)`, args); err != nil {
		return dbErr("agentvaultsession.DeleteInlineSkillFiles", err)
	}
	return nil
}

func (s *postgres) Metadata(ctx context.Context, sessionID uuid.UUID) ([]models.MetadataEntry, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT key, COALESCE(value, '') FROM resource_metadata
		WHERE "agentVaultSessionId" = @sessionId ORDER BY "createdAt", id`, pgx.NamedArgs{"sessionId": sessionID})
	if err != nil {
		return nil, dbErr("agentvaultsession.Metadata", err)
	}
	entries, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.MetadataEntry, error) {
		var e models.MetadataEntry
		return e, row.Scan(&e.Key, &e.Value)
	})
	if err != nil {
		return nil, dbErr("agentvaultsession.Metadata", err)
	}
	return entries, nil
}

func one(rows pgx.Rows, err error, op string) (*models.Session, error) {
	if err != nil {
		return nil, dbErr(op, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[sessionRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return models.RestoreSession(row.record()), nil
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access Agent Vault sessions").WithErrf("%s: %w", op, err)
}
