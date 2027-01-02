package store

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
)

func (s *postgres) Create(ctx context.Context, organization *models.Organization) (*models.View, error) {
	rec := organization.Record()
	row, err := readRow(ctx, s.conn.Writer(), "organizations.Create", `
		INSERT INTO organizations (id, name, slug, "createdByUserId", "orgWideSecretValueTrackingEnabled",
			"shouldUseNewPrivilegeSystem", "createdAt", "updatedAt")
		VALUES (@id, @name, @slug, @creator, @track, @useNew, @created, @updated)
		RETURNING `+viewColumns, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "slug": rec.Slug, "creator": rec.CreatedByUserID,
		"track": rec.OrgWideSecretValueTrackingEnabled, "useNew": rec.ShouldUseNewPrivilegeSystem,
		"created": rec.CreatedAt, "updated": rec.UpdatedAt,
	}, pgx.RowToStructByName[viewRow])
	return (*models.View)(row), err
}

func bindSetting[T any](args pgx.NamedArgs, columns *[]string, key string, value *T) {
	if value != nil {
		args[key] = *value
		*columns = append(*columns, `"`+key+`" = @`+key)
	}
}

func (s *postgres) UpdateSettings(ctx context.Context, id uuid.UUID, patch *models.SettingsPatch) (*models.View, error) {
	const op = "organizations.UpdateSettings"
	args := pgx.NamedArgs{"id": id}
	var sets []string
	bindSetting(args, &sets, "name", patch.Name)
	bindSetting(args, &sets, "slug", patch.Slug)
	bindSetting(args, &sets, "scimEnabled", patch.ScimEnabled)
	bindSetting(args, &sets, "defaultMembershipRole", patch.DefaultMembershipRole)
	bindSetting(args, &sets, "enforceMfa", patch.EnforceMfa)
	bindSetting(args, &sets, "allowSecretSharingOutsideOrganization", patch.AllowSecretSharingOutsideOrganization)
	bindSetting(args, &sets, "userTokenExpiration", patch.UserTokenExpiration)
	bindSetting(args, &sets, "secretsProductEnabled", patch.SecretsProductEnabled)
	bindSetting(args, &sets, "pkiProductEnabled", patch.PkiProductEnabled)
	bindSetting(args, &sets, "kmsProductEnabled", patch.KmsProductEnabled)
	bindSetting(args, &sets, "scannerProductEnabled", patch.ScannerProductEnabled)
	bindSetting(args, &sets, "shareSecretsProductEnabled", patch.ShareSecretsProductEnabled)
	bindSetting(args, &sets, "maxSharedSecretLifetime", patch.MaxSharedSecretLifetime)
	bindSetting(args, &sets, "blockDuplicateSecretSyncDestinations", patch.BlockDuplicateSecretSyncDestinations)
	bindSetting(args, &sets, "allowCrossProjectSecretSharing", patch.AllowCrossProjectSecretSharing)
	bindSetting(args, &sets, "requireGatewayPools", patch.RequireGatewayPools)
	bindSetting(args, &sets, "mcpEnabled", patch.McpEnabled)
	bindSetting(args, &sets, "maxSharedSecretViewLimit", patch.MaxSharedSecretViewLimit)
	if patch.AllowedMfaMethods != nil {
		bindSetting(args, &sets, "allowedMfaMethods", &patch.AllowedMfaMethods)
	}
	if patch.SecretShareBrandConfig != nil {
		brand := patch.SecretShareBrandConfig
		if string(brand) == "null" {
			brand = nil
		}
		bindSetting(args, &sets, "secretShareBrandConfig", &brand)
	}
	if len(sets) == 0 {
		return nil, queryFailed(op, errors.New("no organization settings supplied"))
	}
	row, err := readRow(ctx, s.conn.Writer(), op, `UPDATE organizations SET `+strings.Join(sets, ", ")+
		` WHERE id = @id RETURNING `+viewColumns, args, pgx.RowToStructByName[viewRow])
	return (*models.View)(row), err
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.View, error) {
	row, err := readRow(ctx, s.conn.Writer(), "organizations.Delete",
		`DELETE FROM organizations WHERE id = @id RETURNING `+viewColumns, pgx.NamedArgs{"id": id}, pgx.RowToStructByName[viewRow])
	return (*models.View)(row), err
}
