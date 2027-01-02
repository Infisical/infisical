package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const accountColumns = `a.id, a."projectId", a."folderId", a."templateId", a.name, a.description,
	a."encryptedConnectionDetails", a."encryptedCredentials", a."gatewayId", a."gatewayPoolId",
	a."recordingConnectionId", a."settingsOverrides", a."credentialConfigured", a."rotationAccountId",
	a."heartbeatStatus", a."encryptedInternalMetadata",
	a."lastHeartbeatAt", a."lastHeartbeatHealthyAt", a."nextHeartbeatAt", a."encryptedLastHeartbeatMessage",
	a."lastRotatedAt", a."rotationStatus", a."encryptedLastRotationMessage", a."discoveryFingerprint", a."createdAt", a."updatedAt"`

func scanTargets(r *models.Record) []any {
	return []any{&r.ID, &r.ProjectID, &r.FolderID, &r.TemplateID, &r.Name, &r.Description,
		&r.EncryptedConnectionDetails, &r.EncryptedCredentials, &r.GatewayID, &r.GatewayPoolID,
		&r.RecordingConnectionID, &r.SettingsOverrides, &r.CredentialConfigured, &r.RotationAccountID,
		&r.HeartbeatStatus, &r.EncryptedInternalMetadata,
		&r.LastHeartbeatAt, &r.LastHeartbeatHealthyAt, &r.NextHeartbeatAt, &r.EncryptedHeartbeatMessage,
		&r.LastRotatedAt, &r.RotationStatus, &r.EncryptedRotationMessage, &r.DiscoveryFingerprint, &r.CreatedAt, &r.UpdatedAt}
}

func (p *Postgres) Create(ctx context.Context, a *models.Account) (*models.Account, error) {
	r := a.Record()
	var overrides any
	if len(r.SettingsOverrides) > 0 {
		overrides = r.SettingsOverrides
	}
	var out models.Record
	err := p.conn.Writer().QueryRow(ctx, `
		INSERT INTO pam_accounts AS a (id, "projectId", "folderId", "templateId", name, description,
			"encryptedConnectionDetails", "encryptedCredentials", "gatewayId", "gatewayPoolId",
			"recordingConnectionId", "settingsOverrides", "credentialConfigured")
		VALUES (@id, @projectId, @folderId, @templateId, @name, @description, @connectionDetails, @credentials,
			@gatewayId, @gatewayPoolId, @recordingConnectionId, @settingsOverrides, @credentialConfigured)
		RETURNING `+accountColumns, pgx.NamedArgs{
		"id": r.ID, "projectId": r.ProjectID, "folderId": r.FolderID, "templateId": r.TemplateID, "name": r.Name,
		"description": r.Description, "connectionDetails": r.EncryptedConnectionDetails,
		"credentials": r.EncryptedCredentials, "gatewayId": r.GatewayID, "gatewayPoolId": r.GatewayPoolID,
		"recordingConnectionId": r.RecordingConnectionID, "settingsOverrides": overrides,
		"credentialConfigured": r.CredentialConfigured,
	}).Scan(scanTargets(&out)...)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create PAM account").WithErrf("account.Postgres.Create: %w", err)
	}
	return models.Restore(&out), nil
}

func (p *Postgres) FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error) {
	var (
		r        models.Record
		typ      string
		t        models.Template
		folder   *string
		isStale  bool
		policies []byte
		settings []byte
	)
	targets := append(scanTargets(&r), &typ, &t.Name, &policies, &settings, &t.GatewayID, &t.GatewayPoolID,
		&t.RecordingConnectionID, &folder, &isStale)
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT `+accountColumns+`, t.type, t.name, t.policies, t.settings, t."gatewayId", t."gatewayPoolId",
			t."recordingConnectionId", f.name,
			EXISTS (SELECT 1 FROM pam_discovered_accounts d WHERE d."importedAccountId" = a.id AND d."isStale" = true)
		FROM pam_accounts a
		JOIN pam_account_templates t ON a."templateId" = t.id
		LEFT JOIN pam_folders f ON a."folderId" = f.id
		WHERE a.id = @id`, pgx.NamedArgs{"id": id}).Scan(targets...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM account").WithErrf("account.Postgres.FindDetail(id=%s): %w", id, err)
	}
	t.Type = accounttype.Type(typ)
	t.Policies, t.Settings = json.RawMessage(policies), json.RawMessage(settings)
	return &models.Detail{Account: models.Restore(&r), Template: t, FolderName: folder, IsStale: isStale}, nil
}

func (p *Postgres) HasLiveAccess(ctx context.Context, id uuid.UUID) (bool, error) {
	var live bool
	// Read on the primary: it guards the delete that follows.
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT
		EXISTS (SELECT 1 FROM pam_sessions WHERE "accountId" = @id AND status IN ('active', 'starting'))
		OR EXISTS (SELECT 1 FROM approval_requests WHERE type = 'pam-access' AND status = 'pending'
			AND jsonb_path_exists("requestData", '$.** ? (@ == $id)', jsonb_build_object('id', @id::text)))
		OR EXISTS (SELECT 1 FROM approval_request_grants WHERE type = 'pam-access' AND status = 'active'
			AND jsonb_path_exists(attributes, '$.** ? (@ == $id)', jsonb_build_object('id', @id::text)))`,
		pgx.NamedArgs{"id": id}).Scan(&live)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to check PAM account access").WithErrf("account.Postgres.HasLiveAccess(%s): %w", id, err)
	}
	return live, nil
}

func (p *Postgres) Delete(ctx context.Context, id uuid.UUID) error {
	args := pgx.NamedArgs{"id": id.String()}
	stmts := []string{
		`DELETE FROM membership_roles WHERE "membershipId" IN (SELECT id FROM memberships
			WHERE scope = 'resource' AND "scopeResourceType" = 'pam-account' AND "scopeResourceId" = @id)`,
		`DELETE FROM memberships WHERE scope = 'resource' AND "scopeResourceType" = 'pam-account' AND "scopeResourceId" = @id`,
		`UPDATE pam_accounts SET "rotationAccountId" = NULL WHERE id = @id::uuid`,
		`DELETE FROM pam_accounts WHERE id = @id::uuid`,
	}
	for _, q := range stmts {
		if _, err := p.conn.Writer().Exec(ctx, q, args); err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23503" {
				return ErrStillReferenced
			}
			return errutil.DatabaseErr("Failed to delete PAM account").WithErrf("account.Postgres.Delete(%s): %w", id, err)
		}
	}
	return nil
}

func (p *Postgres) ListRotationDependents(ctx context.Context, id uuid.UUID) ([]*models.Account, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+accountColumns+` FROM pam_accounts a
		WHERE a."rotationAccountId" = @id AND a.id <> @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM account dependents").WithErrf("account.Postgres.ListRotationDependents(%s): %w", id, err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.Account, error) {
		var r models.Record
		if err := row.Scan(scanTargets(&r)...); err != nil {
			return nil, err
		}
		return models.Restore(&r), nil
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM account dependents").WithErrf("account.Postgres.ListRotationDependents(%s): %w", id, err)
	}
	return out, nil
}

func (p *Postgres) ListDiscoverySourceNames(ctx context.Context, id uuid.UUID) ([]string, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT name FROM pam_discovery_sources WHERE "credentialAccountId" = @id`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM discovery sources").WithErrf("account.Postgres.ListDiscoverySourceNames(%s): %w", id, err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM discovery sources").WithErrf("account.Postgres.ListDiscoverySourceNames(%s): %w", id, err)
	}
	return names, nil
}

func (p *Postgres) SetInternalMetadata(ctx context.Context, id uuid.UUID, blob []byte) error {
	_, err := p.conn.Writer().Exec(ctx, `UPDATE pam_accounts SET "encryptedInternalMetadata" = @blob, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": id, "blob": blob})
	if err != nil {
		return errutil.DatabaseErr("Failed to update PAM account").WithErrf("account.Postgres.SetInternalMetadata(id=%s): %w", id, err)
	}
	return nil
}

func (p *Postgres) listAccounts(ctx context.Context, op, where string, args pgx.NamedArgs) ([]*models.Account, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+accountColumns+` FROM pam_accounts a WHERE `+where+` ORDER BY a."createdAt"`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM accounts").WithErrf("account.Postgres.%s: %w", op, err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.Account, error) {
		var r models.Record
		if err := row.Scan(scanTargets(&r)...); err != nil {
			return nil, err
		}
		return models.Restore(&r), nil
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM accounts").WithErrf("account.Postgres.%s: %w", op, err)
	}
	return out, nil
}

func (p *Postgres) ListByDiscoveryFingerprint(ctx context.Context, projectID, fingerprint string) ([]*models.Account, error) {
	return p.listAccounts(ctx, "ListByDiscoveryFingerprint", `a."projectId" = @projectId AND a."discoveryFingerprint" = @fingerprint`,
		pgx.NamedArgs{"projectId": projectID, "fingerprint": fingerprint})
}

func (p *Postgres) ListDiscoveryCredentials(ctx context.Context, projectID string) ([]DiscoveryCredential, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT name, "credentialAccountId", "discoveryConfiguration"
		FROM pam_discovery_sources WHERE "projectId" = @projectId ORDER BY "createdAt"`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM discovery sources").WithErrf("account.Postgres.ListDiscoveryCredentials: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (DiscoveryCredential, error) {
		var (
			c      DiscoveryCredential
			config []byte
		)
		if err := row.Scan(&c.SourceName, &c.CredentialAccountID, &config); err != nil {
			return c, err
		}
		c.Configuration = config
		return c, nil
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM discovery sources").WithErrf("account.Postgres.ListDiscoveryCredentials: %w", err)
	}
	return out, nil
}
