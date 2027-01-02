package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const bindingColumns = `id::text AS id, method, "gatewayId"::text AS "gatewayId", "relayId"::text AS "relayId",
	"kmipServerId"::text AS "kmipServerId", "agentVaultProxyId"::text AS "agentVaultProxyId", "createdAt", "updatedAt"`

type bindingRow struct {
	ID                string    `db:"id"`
	Method            string    `db:"method"`
	GatewayID         *string   `db:"gatewayId"`
	RelayID           *string   `db:"relayId"`
	KmipServerID      *string   `db:"kmipServerId"`
	AgentVaultProxyID *string   `db:"agentVaultProxyId"`
	CreatedAt         time.Time `db:"createdAt"`
	UpdatedAt         time.Time `db:"updatedAt"`
}

func (r *bindingRow) resource() models.ResourceRef {
	switch {
	case r.GatewayID != nil:
		return models.ResourceRef{Type: models.ResourceGateway, ID: *r.GatewayID}
	case r.RelayID != nil:
		return models.ResourceRef{Type: models.ResourceRelay, ID: *r.RelayID}
	case r.AgentVaultProxyID != nil:
		return models.ResourceRef{Type: models.ResourceAgentVaultProxy, ID: *r.AgentVaultProxyID}
	case r.KmipServerID != nil:
		return models.ResourceRef{Type: models.ResourceKmip, ID: *r.KmipServerID}
	}
	return models.ResourceRef{Type: models.ResourceKmip, ID: ""}
}

type awsRow struct {
	ID                   string    `db:"id"`
	AuthMethodID         string    `db:"authMethodId"`
	AllowedPrincipalArns string    `db:"allowedPrincipalArns"`
	AllowedAccountIDs    string    `db:"allowedAccountIds"`
	CreatedAt            time.Time `db:"createdAt"`
	UpdatedAt            time.Time `db:"updatedAt"`
}

type gcpRow struct {
	ID                     string    `db:"id"`
	AuthMethodID           string    `db:"authMethodId"`
	Type                   string    `db:"type"`
	AllowedServiceAccounts string    `db:"allowedServiceAccounts"`
	AllowedProjects        string    `db:"allowedProjects"`
	AllowedZones           string    `db:"allowedZones"`
	CreatedAt              time.Time `db:"createdAt"`
	UpdatedAt              time.Time `db:"updatedAt"`
}

type kubernetesRow struct {
	ID                   string    `db:"id"`
	AuthMethodID         string    `db:"authMethodId"`
	KubernetesHost       *string   `db:"kubernetesHost"`
	TokenReviewMode      string    `db:"tokenReviewMode"`
	GatewayV2ID          *string   `db:"gatewayV2Id"`
	GatewayPoolID        *string   `db:"gatewayPoolId"`
	AllowedNamespaces    string    `db:"allowedNamespaces"`
	AllowedNames         string    `db:"allowedNames"`
	AllowedAudience      string    `db:"allowedAudience"`
	VerifyTLSCertificate bool      `db:"verifyTlsCertificate"`
	EncryptedCa          []byte    `db:"encryptedKubernetesCaCertificate"`
	EncryptedReviewerJwt []byte    `db:"encryptedKubernetesTokenReviewerJwt"`
	CreatedAt            time.Time `db:"createdAt"`
	UpdatedAt            time.Time `db:"updatedAt"`
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (s *bindings) FindByResource(ctx context.Context, resource models.ResourceRef, from pgtx.ReadFrom) (*models.Binding, error) {
	column := resourceColumn(resource.Type)
	if column == "" || !isUUID(resource.ID) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Bindings
	}
	db := s.conn.Reader(from)
	binding, err := s.findOne(ctx, db, `SELECT `+bindingColumns+` FROM resource_auth_methods WHERE `+column+` = @id LIMIT 1`, resource.ID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find resource auth method").WithErrf("FindByResource(%s=%s): %w", resource.Type, resource.ID, err)
	}
	return binding, nil
}

func (s *bindings) FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Binding, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Bindings
	}
	binding, err := s.findOne(ctx, s.conn.Reader(from), `SELECT `+bindingColumns+` FROM resource_auth_methods WHERE id = @id LIMIT 1`, id)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find resource auth method").WithErrf("FindByID(id=%s): %w", id, err)
	}
	return binding, nil
}

func (s *bindings) findOne(ctx context.Context, db pg.Querier, query, id string) (*models.Binding, error) {
	rows, err := db.Query(ctx, query, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, err
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[bindingRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Bindings
	}
	if err != nil {
		return nil, err
	}
	hydrated, err := hydrate(ctx, db, []bindingRow{row})
	if err != nil {
		return nil, err
	}
	return hydrated[0], nil
}

// hydrate reads each binding's config from the table of its own method; a token binding reads none.
func hydrate(ctx context.Context, db pg.Querier, rows []bindingRow) ([]*models.Binding, error) {
	idsFor := func(method models.MethodType) []string {
		var ids []string
		for i := range rows {
			if rows[i].Method == string(method) {
				ids = append(ids, rows[i].ID)
			}
		}
		return ids
	}
	configs := map[string]models.MethodConfig{}

	if ids := idsFor(models.MethodAws); len(ids) > 0 {
		found, err := collect[awsRow](ctx, db, `
			SELECT id::text AS id, "authMethodId"::text AS "authMethodId", "allowedPrincipalArns", "allowedAccountIds", "createdAt", "updatedAt"
			FROM resource_aws_auths WHERE "authMethodId" = ANY(@ids::uuid[])`, ids)
		if err != nil {
			return nil, err
		}
		for i := range found {
			r := &found[i]
			configs[r.AuthMethodID] = models.MethodConfig{Aws: models.RestoreAwsConfig(&models.AwsConfigRecord{
				ID: r.ID, AllowedPrincipalArns: r.AllowedPrincipalArns, AllowedAccountIDs: r.AllowedAccountIDs,
				CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
			})}
		}
	}
	if ids := idsFor(models.MethodGcp); len(ids) > 0 {
		found, err := collect[gcpRow](ctx, db, `
			SELECT id::text AS id, "authMethodId"::text AS "authMethodId", type, "allowedServiceAccounts", "allowedProjects", "allowedZones", "createdAt", "updatedAt"
			FROM resource_gcp_auths WHERE "authMethodId" = ANY(@ids::uuid[])`, ids)
		if err != nil {
			return nil, err
		}
		for i := range found {
			r := &found[i]
			configs[r.AuthMethodID] = models.MethodConfig{Gcp: models.RestoreGcpConfig(&models.GcpConfigRecord{
				ID: r.ID, Type: models.GcpAuthType(r.Type), AllowedServiceAccounts: r.AllowedServiceAccounts,
				AllowedProjects: r.AllowedProjects, AllowedZones: r.AllowedZones, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
			})}
		}
	}
	if ids := idsFor(models.MethodKubernetes); len(ids) > 0 {
		found, err := collect[kubernetesRow](ctx, db, `
			SELECT id::text AS id, "authMethodId"::text AS "authMethodId", "kubernetesHost", "tokenReviewMode",
				"gatewayV2Id"::text AS "gatewayV2Id", "gatewayPoolId"::text AS "gatewayPoolId", "allowedNamespaces", "allowedNames",
				"allowedAudience", "verifyTlsCertificate", "encryptedKubernetesCaCertificate", "encryptedKubernetesTokenReviewerJwt",
				"createdAt", "updatedAt"
			FROM resource_kubernetes_auths WHERE "authMethodId" = ANY(@ids::uuid[])`, ids)
		if err != nil {
			return nil, err
		}
		for i := range found {
			r := &found[i]
			configs[r.AuthMethodID] = models.MethodConfig{Kubernetes: models.RestoreKubernetesConfig(&models.KubernetesConfigRecord{
				ID: r.ID, KubernetesHost: deref(r.KubernetesHost), TokenReviewMode: models.KubernetesTokenReviewMode(r.TokenReviewMode),
				GatewayV2ID: deref(r.GatewayV2ID), GatewayPoolID: deref(r.GatewayPoolID),
				AllowedNamespaces: r.AllowedNamespaces, AllowedNames: r.AllowedNames, AllowedAudience: r.AllowedAudience,
				VerifyTLSCertificate: r.VerifyTLSCertificate, EncryptedKubernetesCaCertificate: r.EncryptedCa,
				EncryptedKubernetesTokenReviewerJwt: r.EncryptedReviewerJwt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
			})}
		}
	}

	bindings := make([]*models.Binding, 0, len(rows))
	for i := range rows {
		r := &rows[i]
		bindings = append(bindings, models.RestoreBinding(&models.BindingRecord{
			ID: r.ID, Resource: r.resource(), Method: models.MethodType(r.Method), Config: configs[r.ID],
			CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		}))
	}
	return bindings, nil
}

func collect[T any](ctx context.Context, db pg.Querier, query string, ids []string) ([]T, error) {
	rows, err := db.Query(ctx, query, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByName[T])
}

func (s *bindings) Insert(ctx context.Context, binding *models.Binding) error {
	rec := binding.Record()
	column := resourceColumn(rec.Resource.Type)
	if column == "" {
		return errutil.DatabaseErr("Failed to create resource auth method").WithErrf("Insert: unknown resource type %q", rec.Resource.Type)
	}
	db := s.conn.Writer()
	_, err := db.Exec(ctx, `INSERT INTO resource_auth_methods (id, `+column+`, method, "createdAt", "updatedAt")
		VALUES (@id, @resourceId, @method, @createdAt, @updatedAt)`,
		pgx.NamedArgs{"id": rec.ID, "resourceId": rec.Resource.ID, "method": string(rec.Method), "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt})
	if err == nil {
		err = upsertConfig(ctx, db, binding)
	}
	if err != nil {
		return errutil.DatabaseErr("Failed to create resource auth method").WithErrf("Insert(%s=%s): %w", rec.Resource.Type, rec.Resource.ID, err)
	}
	return nil
}

func (s *bindings) Save(ctx context.Context, binding *models.Binding) error {
	rec := binding.Record()
	db := s.conn.Writer()
	fail := func(err error) error {
		return errutil.DatabaseErr("Failed to save resource auth method").WithErrf("Save(id=%s): %w", rec.ID, err)
	}
	if _, err := db.Exec(ctx, `UPDATE resource_auth_methods SET method = @method, "updatedAt" = @updatedAt WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "method": string(rec.Method), "updatedAt": rec.UpdatedAt}); err != nil {
		return fail(err)
	}
	configTables := []struct {
		method models.MethodType
		table  string
	}{
		{models.MethodAws, "resource_aws_auths"},
		{models.MethodGcp, "resource_gcp_auths"},
		{models.MethodKubernetes, "resource_kubernetes_auths"},
	}
	for _, t := range configTables {
		if t.method == rec.Method {
			continue
		}
		if _, err := db.Exec(ctx, `DELETE FROM `+t.table+` WHERE "authMethodId" = @id`, pgx.NamedArgs{"id": rec.ID}); err != nil {
			return fail(err)
		}
	}
	if err := upsertConfig(ctx, db, binding); err != nil {
		return fail(err)
	}
	return nil
}

// upsertConfig writes the binding's config row. The config tables are unique
// on authMethodId, so a save over the same method overwrites its row in place.
func upsertConfig(ctx context.Context, db pg.Querier, binding *models.Binding) error {
	config := binding.Config()
	switch {
	case config.Aws != nil:
		_, err := db.Exec(ctx, `
			INSERT INTO resource_aws_auths ("authMethodId", "allowedPrincipalArns", "allowedAccountIds")
			VALUES (@authMethodId, @allowedPrincipalArns, @allowedAccountIds)
			ON CONFLICT ("authMethodId") DO UPDATE SET
				"allowedPrincipalArns" = EXCLUDED."allowedPrincipalArns", "allowedAccountIds" = EXCLUDED."allowedAccountIds"`,
			pgx.NamedArgs{
				"authMethodId": binding.ID(), "allowedPrincipalArns": config.Aws.AllowedPrincipalArns(),
				"allowedAccountIds": config.Aws.AllowedAccountIDs(),
			})
		return err
	case config.Gcp != nil:
		rec := config.Gcp.Record()
		_, err := db.Exec(ctx, `
			INSERT INTO resource_gcp_auths ("authMethodId", type, "allowedServiceAccounts", "allowedProjects", "allowedZones")
			VALUES (@authMethodId, @type, @allowedServiceAccounts, @allowedProjects, @allowedZones)
			ON CONFLICT ("authMethodId") DO UPDATE SET
				type = EXCLUDED.type, "allowedServiceAccounts" = EXCLUDED."allowedServiceAccounts",
				"allowedProjects" = EXCLUDED."allowedProjects", "allowedZones" = EXCLUDED."allowedZones"`,
			pgx.NamedArgs{
				"authMethodId": binding.ID(), "type": string(rec.Type), "allowedServiceAccounts": rec.AllowedServiceAccounts,
				"allowedProjects": rec.AllowedProjects, "allowedZones": rec.AllowedZones,
			})
		return err
	case config.Kubernetes != nil:
		rec := config.Kubernetes.Record()
		_, err := db.Exec(ctx, `
			INSERT INTO resource_kubernetes_auths ("authMethodId", "kubernetesHost", "tokenReviewMode", "gatewayV2Id", "gatewayPoolId",
				"allowedNamespaces", "allowedNames", "allowedAudience", "verifyTlsCertificate",
				"encryptedKubernetesCaCertificate", "encryptedKubernetesTokenReviewerJwt")
			VALUES (@authMethodId, @kubernetesHost, @tokenReviewMode, @gatewayV2Id, @gatewayPoolId,
				@allowedNamespaces, @allowedNames, @allowedAudience, @verifyTlsCertificate, @encryptedCa, @encryptedReviewerJwt)
			ON CONFLICT ("authMethodId") DO UPDATE SET
				"kubernetesHost" = EXCLUDED."kubernetesHost", "tokenReviewMode" = EXCLUDED."tokenReviewMode",
				"gatewayV2Id" = EXCLUDED."gatewayV2Id", "gatewayPoolId" = EXCLUDED."gatewayPoolId",
				"allowedNamespaces" = EXCLUDED."allowedNamespaces", "allowedNames" = EXCLUDED."allowedNames",
				"allowedAudience" = EXCLUDED."allowedAudience", "verifyTlsCertificate" = EXCLUDED."verifyTlsCertificate",
				"encryptedKubernetesCaCertificate" = EXCLUDED."encryptedKubernetesCaCertificate",
				"encryptedKubernetesTokenReviewerJwt" = EXCLUDED."encryptedKubernetesTokenReviewerJwt"`,
			pgx.NamedArgs{
				"authMethodId": binding.ID(), "kubernetesHost": nullable(rec.KubernetesHost), "tokenReviewMode": string(rec.TokenReviewMode),
				"gatewayV2Id": nullable(rec.GatewayV2ID), "gatewayPoolId": nullable(rec.GatewayPoolID),
				"allowedNamespaces": rec.AllowedNamespaces, "allowedNames": rec.AllowedNames, "allowedAudience": rec.AllowedAudience,
				"verifyTlsCertificate": rec.VerifyTLSCertificate, "encryptedCa": rec.EncryptedKubernetesCaCertificate,
				"encryptedReviewerJwt": rec.EncryptedKubernetesTokenReviewerJwt,
			})
		return err
	}
	return nil
}

func (s *bindings) ListKubernetesReviewers(ctx context.Context, through KubernetesReviewer) ([]*models.Binding, error) {
	column, id := `"gatewayV2Id"`, through.GatewayID
	if through.GatewayID == "" {
		column, id = `"gatewayPoolId"`, through.GatewayPoolID
	}
	if !isUUID(id) {
		return nil, nil
	}
	db := s.conn.Reader(pgtx.Replica)
	fail := func(err error) error {
		return errutil.DatabaseErr("Failed to list Kubernetes reviewer bindings").WithErrf("ListKubernetesReviewers(%s=%s): %w", column, id, err)
	}
	rows, err := db.Query(ctx, `
		SELECT `+bindingColumns+` FROM resource_auth_methods
		WHERE method = 'kubernetes' AND id IN (SELECT "authMethodId" FROM resource_kubernetes_auths WHERE `+column+` = @id)`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, fail(err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[bindingRow])
	if err != nil {
		return nil, fail(err)
	}
	bindings, err := hydrate(ctx, db, found)
	if err != nil {
		return nil, fail(err)
	}
	return bindings, nil
}

// LockResource takes the same advisory lock the TS backend does, so a Go and
// a Node pod saving the same resource's first binding still queue up.
func (s *bindings) LockResource(ctx context.Context, resource models.ResourceRef) error {
	key := "resource-auth-binding:" + string(resource.Type) + ":" + resource.ID
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(@key, 0))`, pgx.NamedArgs{"key": key}); err != nil {
		return errutil.DatabaseErr("Failed to lock resource auth method").WithErrf("LockResource(%s=%s): %w", resource.Type, resource.ID, err)
	}
	return nil
}

type identityNames struct{ conn pgtx.Conn }

// NewPostgresIdentityNames reads identities.name.
// TODO(port): machine-identities owns the identities table.
func NewPostgresIdentityNames(conn pgtx.Conn) IdentityNames { return &identityNames{conn: conn} }

func (s *identityNames) FindName(ctx context.Context, identityID string) (*string, error) {
	if !isUUID(identityID) {
		return nil, nil //nolint:nilnil // absent row is not an error, see IdentityNames
	}
	var name string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT name FROM identities WHERE id = @id`, pgx.NamedArgs{"id": identityID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see IdentityNames
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find identity name").WithErrf("FindName(identityId=%s): %w", identityID, err)
	}
	return &name, nil
}
