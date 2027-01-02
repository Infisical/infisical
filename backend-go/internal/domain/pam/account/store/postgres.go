package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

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
	a."heartbeatStatus", a."createdAt", a."updatedAt"`

func scanTargets(r *models.Record) []any {
	return []any{&r.ID, &r.ProjectID, &r.FolderID, &r.TemplateID, &r.Name, &r.Description,
		&r.EncryptedConnectionDetails, &r.EncryptedCredentials, &r.GatewayID, &r.GatewayPoolID,
		&r.RecordingConnectionID, &r.SettingsOverrides, &r.CredentialConfigured, &r.RotationAccountID,
		&r.HeartbeatStatus, &r.CreatedAt, &r.UpdatedAt}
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
	return models.Restore(out), nil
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
	return &models.Detail{Account: models.Restore(r), Template: t, FolderName: folder, IsStale: isStale}, nil
}
