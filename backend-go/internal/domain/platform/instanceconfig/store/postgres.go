package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the super_admin table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// TODO(port): organizations, identity-providers: the default auth org's slug, enforcement and active
// SSO method are joined here until those domains expose them, as the TS store does.
const selectConfig = `
	SELECT sa.id, sa."instanceId", sa.initialized, sa."allowSignUp", sa."allowedSignUpDomain", sa."trustLdapEmails",
		sa."defaultAuthOrgId"::text AS "defaultAuthOrgId", sa."enabledLoginMethods", sa."authConsentContent",
		sa."pageFrameContent", sa."adminIdentityIds", sa."fipsEnabled", sa."onboardingCompleted",
		sa."allowedStorageHostnames", sa."slackCommandsEnabled", sa."createdAt", sa."updatedAt",
		sa."encryptedSlackClientId", sa."encryptedSlackClientSecret", sa."encryptedSlackSigningSecret",
		sa."encryptedMicrosoftTeamsAppId", sa."encryptedMicrosoftTeamsClientSecret", sa."encryptedMicrosoftTeamsBotId",
		sa."encryptedGitHubAppConnectionClientId", sa."encryptedGitHubAppConnectionClientSecret",
		sa."encryptedGitHubAppConnectionSlug", sa."encryptedGitHubAppConnectionId",
		sa."encryptedGitHubAppConnectionPrivateKey", sa."encryptedEnvOverrides",
		org.slug AS "defaultAuthOrgSlug", org."authEnforced" AS "defaultAuthOrgAuthEnforced",
		CASE WHEN saml."isActive" IS TRUE THEN 'saml' WHEN oidc."isActive" IS TRUE THEN 'oidc' ELSE NULL END AS "defaultAuthOrgAuthMethod"
	FROM super_admin sa
	LEFT JOIN organizations org ON org.id = sa."defaultAuthOrgId"
	LEFT JOIN saml_configs saml ON saml."orgId" = org.id
	LEFT JOIN oidc_configs oidc ON oidc."orgId" = org.id
	WHERE sa.id = @id`

type row struct {
	ID                      uuid.UUID `db:"id"`
	InstanceID              uuid.UUID `db:"instanceId"`
	Initialized             *bool     `db:"initialized"`
	AllowSignUp             *bool     `db:"allowSignUp"`
	AllowedSignUpDomain     *string   `db:"allowedSignUpDomain"`
	TrustLdapEmails         *bool     `db:"trustLdapEmails"`
	DefaultAuthOrgID        *string   `db:"defaultAuthOrgId"`
	EnabledLoginMethods     []string  `db:"enabledLoginMethods"`
	AuthConsentContent      *string   `db:"authConsentContent"`
	PageFrameContent        *string   `db:"pageFrameContent"`
	AdminIdentityIDs        []string  `db:"adminIdentityIds"`
	FipsEnabled             bool      `db:"fipsEnabled"`
	OnboardingCompleted     bool      `db:"onboardingCompleted"`
	AllowedStorageHostnames []string  `db:"allowedStorageHostnames"`
	SlackCommandsEnabled    bool      `db:"slackCommandsEnabled"`
	CreatedAt               time.Time `db:"createdAt"`
	UpdatedAt               time.Time `db:"updatedAt"`

	EncryptedSlackClientID                   []byte `db:"encryptedSlackClientId"`
	EncryptedSlackClientSecret               []byte `db:"encryptedSlackClientSecret"`
	EncryptedSlackSigningSecret              []byte `db:"encryptedSlackSigningSecret"`
	EncryptedMicrosoftTeamsAppID             []byte `db:"encryptedMicrosoftTeamsAppId"`
	EncryptedMicrosoftTeamsClientSecret      []byte `db:"encryptedMicrosoftTeamsClientSecret"`
	EncryptedMicrosoftTeamsBotID             []byte `db:"encryptedMicrosoftTeamsBotId"`
	EncryptedGitHubAppConnectionClientID     []byte `db:"encryptedGitHubAppConnectionClientId"`
	EncryptedGitHubAppConnectionClientSecret []byte `db:"encryptedGitHubAppConnectionClientSecret"`
	EncryptedGitHubAppConnectionSlug         []byte `db:"encryptedGitHubAppConnectionSlug"`
	EncryptedGitHubAppConnectionID           []byte `db:"encryptedGitHubAppConnectionId"`
	EncryptedGitHubAppConnectionPrivateKey   []byte `db:"encryptedGitHubAppConnectionPrivateKey"`
	EncryptedEnvOverrides                    []byte `db:"encryptedEnvOverrides"`

	DefaultAuthOrgSlug         *string `db:"defaultAuthOrgSlug"`
	DefaultAuthOrgAuthEnforced *bool   `db:"defaultAuthOrgAuthEnforced"`
	DefaultAuthOrgAuthMethod   *string `db:"defaultAuthOrgAuthMethod"`
}

func one(rows pgx.Rows, queryErr error, op string) (*models.InstanceConfig, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query instance config").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query instance config").WithErrf("%s: %w", op, err)
	}
	return models.Restore(models.Record(r)), nil
}

func (s *postgres) Find(ctx context.Context, from pgtx.ReadFrom) (*models.InstanceConfig, error) {
	rows, err := s.conn.Reader(from).Query(ctx, selectConfig, pgx.NamedArgs{"id": models.ID})
	return one(rows, err, "instanceconfig.Find")
}

func (s *postgres) FindForUpdate(ctx context.Context) (*models.InstanceConfig, error) {
	rows, err := s.conn.Writer().Query(ctx, selectConfig+` FOR UPDATE OF sa`, pgx.NamedArgs{"id": models.ID})
	return one(rows, err, "instanceconfig.FindForUpdate")
}

func (s *postgres) CreateIfMissing(ctx context.Context, config *models.InstanceConfig) error {
	rec := config.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO super_admin (id, "instanceId", initialized, "allowSignUp", "defaultAuthOrgId", "fipsEnabled", "onboardingCompleted")
		VALUES (@id, @instanceId, @initialized, @allowSignUp, @defaultAuthOrgId, @fipsEnabled, @onboardingCompleted)
		ON CONFLICT (id) DO NOTHING`, pgx.NamedArgs{
		"id": rec.ID, "instanceId": rec.InstanceID, "initialized": rec.Initialized, "allowSignUp": rec.AllowSignUp,
		"defaultAuthOrgId": rec.DefaultAuthOrgID, "fipsEnabled": rec.FipsEnabled, "onboardingCompleted": rec.OnboardingCompleted,
	})
	if err != nil {
		return errutil.DatabaseErr("Failed to create instance config").WithErrf("instanceconfig.CreateIfMissing: %w", err)
	}
	return nil
}

func (s *postgres) Save(ctx context.Context, config *models.InstanceConfig) error {
	rec := config.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE super_admin SET
			initialized = @initialized, "allowSignUp" = @allowSignUp, "allowedSignUpDomain" = @allowedSignUpDomain,
			"trustLdapEmails" = @trustLdapEmails, "defaultAuthOrgId" = @defaultAuthOrgId::uuid,
			"enabledLoginMethods" = @enabledLoginMethods, "authConsentContent" = @authConsentContent,
			"pageFrameContent" = @pageFrameContent, "adminIdentityIds" = @adminIdentityIds,
			"onboardingCompleted" = @onboardingCompleted, "allowedStorageHostnames" = @allowedStorageHostnames,
			"encryptedSlackClientId" = @encryptedSlackClientId, "encryptedSlackClientSecret" = @encryptedSlackClientSecret,
			"encryptedSlackSigningSecret" = @encryptedSlackSigningSecret,
			"encryptedMicrosoftTeamsAppId" = @encryptedMicrosoftTeamsAppId,
			"encryptedMicrosoftTeamsClientSecret" = @encryptedMicrosoftTeamsClientSecret,
			"encryptedMicrosoftTeamsBotId" = @encryptedMicrosoftTeamsBotId,
			"encryptedGitHubAppConnectionClientId" = @encryptedGitHubAppConnectionClientId,
			"encryptedGitHubAppConnectionClientSecret" = @encryptedGitHubAppConnectionClientSecret,
			"encryptedGitHubAppConnectionSlug" = @encryptedGitHubAppConnectionSlug,
			"encryptedGitHubAppConnectionId" = @encryptedGitHubAppConnectionId,
			"encryptedGitHubAppConnectionPrivateKey" = @encryptedGitHubAppConnectionPrivateKey,
			"encryptedEnvOverrides" = @encryptedEnvOverrides, "slackCommandsEnabled" = @slackCommandsEnabled
		WHERE id = @id`, pgx.NamedArgs{
		"id": rec.ID, "initialized": rec.Initialized, "allowSignUp": rec.AllowSignUp,
		"allowedSignUpDomain": rec.AllowedSignUpDomain, "trustLdapEmails": rec.TrustLdapEmails,
		"defaultAuthOrgId": rec.DefaultAuthOrgID, "enabledLoginMethods": rec.EnabledLoginMethods,
		"authConsentContent": rec.AuthConsentContent, "pageFrameContent": rec.PageFrameContent,
		"adminIdentityIds": rec.AdminIdentityIDs, "onboardingCompleted": rec.OnboardingCompleted,
		"allowedStorageHostnames":                  rec.AllowedStorageHostnames,
		"encryptedSlackClientId":                   rec.EncryptedSlackClientID,
		"encryptedSlackClientSecret":               rec.EncryptedSlackClientSecret,
		"encryptedSlackSigningSecret":              rec.EncryptedSlackSigningSecret,
		"encryptedMicrosoftTeamsAppId":             rec.EncryptedMicrosoftTeamsAppID,
		"encryptedMicrosoftTeamsClientSecret":      rec.EncryptedMicrosoftTeamsClientSecret,
		"encryptedMicrosoftTeamsBotId":             rec.EncryptedMicrosoftTeamsBotID,
		"encryptedGitHubAppConnectionClientId":     rec.EncryptedGitHubAppConnectionClientID,
		"encryptedGitHubAppConnectionClientSecret": rec.EncryptedGitHubAppConnectionClientSecret,
		"encryptedGitHubAppConnectionSlug":         rec.EncryptedGitHubAppConnectionSlug,
		"encryptedGitHubAppConnectionId":           rec.EncryptedGitHubAppConnectionID,
		"encryptedGitHubAppConnectionPrivateKey":   rec.EncryptedGitHubAppConnectionPrivateKey,
		"encryptedEnvOverrides":                    rec.EncryptedEnvOverrides,
		"slackCommandsEnabled":                     rec.SlackCommandsEnabled,
	})
	if err != nil {
		return errutil.DatabaseErr("Failed to save instance config").WithErrf("instanceconfig.Save: %w", err)
	}
	return nil
}
