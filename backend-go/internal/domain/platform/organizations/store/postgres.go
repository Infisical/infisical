package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const organizationColumns = `id, name, slug, "rootOrgId", "parentOrgId", "createdByUserId", "orgWideSecretValueTrackingEnabled",
	"shouldUseNewPrivilegeSystem", "privilegeUpgradeInitiatedAt", "privilegeUpgradeInitiatedByUsername", "createdAt", "updatedAt"`

type organizationRow struct {
	ID                                  uuid.UUID  `db:"id"`
	Name                                string     `db:"name"`
	Slug                                string     `db:"slug"`
	RootOrgID                           *uuid.UUID `db:"rootOrgId"`
	ParentOrgID                         *uuid.UUID `db:"parentOrgId"`
	CreatedByUserID                     *uuid.UUID `db:"createdByUserId"`
	OrgWideSecretValueTrackingEnabled   bool       `db:"orgWideSecretValueTrackingEnabled"`
	ShouldUseNewPrivilegeSystem         bool       `db:"shouldUseNewPrivilegeSystem"`
	PrivilegeUpgradeInitiatedAt         *time.Time `db:"privilegeUpgradeInitiatedAt"`
	PrivilegeUpgradeInitiatedByUsername *string    `db:"privilegeUpgradeInitiatedByUsername"`
	CreatedAt                           time.Time  `db:"createdAt"`
	UpdatedAt                           time.Time  `db:"updatedAt"`
}

const viewColumns = `id, name, "customerId", slug, "createdAt", "updatedAt", "authEnforced", "googleSsoAuthEnforced", "scimEnabled",
	"kmsDefaultKeyId", "defaultMembershipRole", "enforceMfa", "allowedMfaMethods", "ssoMfaTrust", "trustSsoEmails",
	"allowSecretSharingOutsideOrganization", "shouldUseNewPrivilegeSystem", "privilegeUpgradeInitiatedByUsername",
	"privilegeUpgradeInitiatedAt", "bypassOrgAuthEnabled", "userTokenExpiration", "secretsProductEnabled", "pkiProductEnabled",
	"kmsProductEnabled", "scannerProductEnabled", "shareSecretsProductEnabled", "maxSharedSecretLifetime",
	"maxSharedSecretViewLimit", "blockDuplicateSecretSyncDestinations", "allowCrossProjectSecretSharing", "requireGatewayPools",
	"mcpEnabled", "rootOrgId", "parentOrgId", "secretShareBrandConfig"`

type viewRow struct {
	ID                                    uuid.UUID       `db:"id"`
	Name                                  string          `db:"name"`
	CustomerID                            *string         `db:"customerId"`
	Slug                                  string          `db:"slug"`
	CreatedAt                             time.Time       `db:"createdAt"`
	UpdatedAt                             time.Time       `db:"updatedAt"`
	AuthEnforced                          *bool           `db:"authEnforced"`
	GoogleSsoAuthEnforced                 bool            `db:"googleSsoAuthEnforced"`
	ScimEnabled                           *bool           `db:"scimEnabled"`
	KmsDefaultKeyID                       *uuid.UUID      `db:"kmsDefaultKeyId"`
	DefaultMembershipRole                 string          `db:"defaultMembershipRole"`
	EnforceMfa                            bool            `db:"enforceMfa"`
	AllowedMfaMethods                     []string        `db:"allowedMfaMethods"`
	SsoMfaTrust                           string          `db:"ssoMfaTrust"`
	TrustSsoEmails                        bool            `db:"trustSsoEmails"`
	AllowSecretSharingOutsideOrganization *bool           `db:"allowSecretSharingOutsideOrganization"`
	ShouldUseNewPrivilegeSystem           bool            `db:"shouldUseNewPrivilegeSystem"`
	PrivilegeUpgradeInitiatedByUsername   *string         `db:"privilegeUpgradeInitiatedByUsername"`
	PrivilegeUpgradeInitiatedAt           *time.Time      `db:"privilegeUpgradeInitiatedAt"`
	BypassOrgAuthEnabled                  bool            `db:"bypassOrgAuthEnabled"`
	UserTokenExpiration                   *string         `db:"userTokenExpiration"`
	SecretsProductEnabled                 *bool           `db:"secretsProductEnabled"`
	PkiProductEnabled                     *bool           `db:"pkiProductEnabled"`
	KmsProductEnabled                     *bool           `db:"kmsProductEnabled"`
	ScannerProductEnabled                 *bool           `db:"scannerProductEnabled"`
	ShareSecretsProductEnabled            *bool           `db:"shareSecretsProductEnabled"`
	MaxSharedSecretLifetime               *int            `db:"maxSharedSecretLifetime"`
	MaxSharedSecretViewLimit              *int            `db:"maxSharedSecretViewLimit"`
	BlockDuplicateSecretSyncDestinations  bool            `db:"blockDuplicateSecretSyncDestinations"`
	AllowCrossProjectSecretSharing        bool            `db:"allowCrossProjectSecretSharing"`
	RequireGatewayPools                   bool            `db:"requireGatewayPools"`
	McpEnabled                            bool            `db:"mcpEnabled"`
	RootOrgID                             *uuid.UUID      `db:"rootOrgId"`
	ParentOrgID                           *uuid.UUID      `db:"parentOrgId"`
	SecretShareBrandConfig                json.RawMessage `db:"secretShareBrandConfig"`
}

func queryFailed(op string, err error) error {
	return errutil.DatabaseErr("Failed to query organizations").WithErrf("%s: %w", op, err)
}

func (s *postgres) Find(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Organization, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+organizationColumns+` FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, queryFailed("organizations.Find", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[organizationRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, queryFailed("organizations.Find", err)
	}
	return models.Restore(models.Record(row)), nil
}

func (s *postgres) FindRootOrgID(ctx context.Context, id uuid.UUID) (*uuid.UUID, error) {
	var rootOrgID uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT COALESCE("rootOrgId", id) FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": id}).Scan(&rootOrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, queryFailed("organizations.FindRootOrgID", err)
	}
	return &rootOrgID, nil
}

func (s *postgres) FindView(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.View, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+viewColumns+` FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, queryFailed("organizations.FindView", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[viewRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, queryFailed("organizations.FindView", err)
	}
	view := models.View(row)
	return &view, nil
}

func (s *postgres) ListViewsByIDs(ctx context.Context, ids []uuid.UUID) ([]models.View, error) {
	if len(ids) == 0 {
		return []models.View{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+viewColumns+` FROM organizations WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, queryFailed("organizations.ListViewsByIDs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[viewRow])
	if err != nil {
		return nil, queryFailed("organizations.ListViewsByIDs", err)
	}
	views := make([]models.View, len(found))
	for i := range found {
		views[i] = models.View(found[i])
	}
	return views, nil
}

func (s *postgres) SavePrivilegeSystemUpgrade(ctx context.Context, org *models.Organization) (bool, error) {
	rec := org.Record()
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE organizations
		SET "shouldUseNewPrivilegeSystem" = @usesNew, "privilegeUpgradeInitiatedAt" = @at, "privilegeUpgradeInitiatedByUsername" = @by
		WHERE id = @id AND "shouldUseNewPrivilegeSystem" = false`,
		pgx.NamedArgs{"id": rec.ID, "usesNew": rec.ShouldUseNewPrivilegeSystem, "at": rec.PrivilegeUpgradeInitiatedAt, "by": rec.PrivilegeUpgradeInitiatedByUsername})
	if err != nil {
		return false, errutil.DatabaseErr("Failed to update organization").WithErrf("organizations.SavePrivilegeSystemUpgrade: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}
