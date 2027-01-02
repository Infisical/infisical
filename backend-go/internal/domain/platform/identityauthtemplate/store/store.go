// Package store reads and writes identity_auth_templates and the template links on the LDAP, OIDC
// and Kubernetes auth config tables.
// Spec: backend/src/domains/platform/machine-identities/ee/data-access/auth-template-store.ts.
package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Usage is an identity whose config of the template's method links it.
type Usage struct {
	IdentityID        string
	IdentityName      string
	IdentityProjectID *string
}

// Change writes only the columns an edit sets, so a rename never rewrites fields a concurrent edit
// changed and an edit that leaves the gateway alone never restores one a gateway delete cleared.
type Change struct {
	Name            *string
	EncryptedFields []byte
	Gateway         *models.GatewayColumns
}

// Page narrows a listing. Search matches the name case-insensitively, as a LIKE pattern.
type Page struct {
	Limit  *int
	Offset *int
	Search string
}

type Store interface {
	Insert(ctx context.Context, template *models.Template) (*models.Template, error)
	// Update with an empty change writes nothing and answers the row. Nil when the template is gone.
	Update(ctx context.Context, id string, change Change) (*models.Template, error)
	DeleteByID(ctx context.Context, id string) (*models.Template, error)
	FindInOrg(ctx context.Context, id, orgID string, from pgtx.ReadFrom) (*models.Template, error)
	// FindByIDForUpdate locks the row until the transaction ends.
	FindByIDForUpdate(ctx context.Context, id string) (*models.Template, error)
	// ListByOrg is newest first.
	ListByOrg(ctx context.Context, orgID string, page Page) ([]*models.Template, int, error)
	// CountInOrgTree counts across the root org and its sub-orgs, for the plan cap.
	CountInOrgTree(ctx context.Context, rootOrgID string) (int, error)
	ListByAuthMethod(ctx context.Context, orgID, authMethod string) ([]*models.Template, error)
	// FindUsages is only for a method templates support.
	FindUsages(ctx context.Context, templateID, authMethod string, from pgtx.ReadFrom) ([]Usage, error)
}

var configTableByMethod = map[string]string{
	string(models.MethodLDAP):       "identity_ldap_auths",
	string(models.MethodKubernetes): "identity_kubernetes_auths",
	string(models.MethodOIDC):       "identity_oidc_auths",
}

const columns = `id, "orgId", name, "authMethod", "templateFields", "gatewayId", "gatewayV2Id", "gatewayPoolId", "createdAt", "updatedAt"`

type row struct {
	ID             uuid.UUID  `db:"id"`
	OrgID          uuid.UUID  `db:"orgId"`
	Name           string     `db:"name"`
	AuthMethod     string     `db:"authMethod"`
	TemplateFields []byte     `db:"templateFields"`
	GatewayID      *uuid.UUID `db:"gatewayId"`
	GatewayV2ID    *uuid.UUID `db:"gatewayV2Id"`
	GatewayPoolID  *uuid.UUID `db:"gatewayPoolId"`
	CreatedAt      time.Time  `db:"createdAt"`
	UpdatedAt      time.Time  `db:"updatedAt"`
}

func uuidString(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func (r *row) restore() *models.Template {
	return models.RestoreTemplate(&models.Record{
		ID: r.ID.String(), OrgID: r.OrgID.String(), Name: r.Name, AuthMethod: r.AuthMethod, EncryptedFields: r.TemplateFields,
		Gateway:   models.GatewayColumns{GatewayID: uuidString(r.GatewayID), GatewayV2ID: uuidString(r.GatewayV2ID), GatewayPoolID: uuidString(r.GatewayPoolID)},
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func (s *Postgres) one(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) (*models.Template, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErrf("identityauthtemplate: %w", err)
	}
	r, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErrf("identityauthtemplate: %w", err)
	}
	return r.restore(), nil
}

func (s *Postgres) many(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) ([]*models.Template, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErrf("identityauthtemplate: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErrf("identityauthtemplate: %w", err)
	}
	out := make([]*models.Template, len(found))
	for i := range found {
		out[i] = found[i].restore()
	}
	return out, nil
}

func (s *Postgres) Insert(ctx context.Context, t *models.Template) (*models.Template, error) {
	r := t.Record()
	return s.one(ctx, s.conn.Writer(), "Failed to create identity auth template",
		`INSERT INTO identity_auth_templates (id, "orgId", name, "authMethod", "templateFields", "gatewayId", "gatewayV2Id", "gatewayPoolId", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @name, @authMethod, @fields, @gatewayId, @gatewayV2Id, @gatewayPoolId, @createdAt, @updatedAt) RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "orgId": r.OrgID, "name": r.Name, "authMethod": r.AuthMethod, "fields": r.EncryptedFields,
			"gatewayId": r.Gateway.GatewayID, "gatewayV2Id": r.Gateway.GatewayV2ID, "gatewayPoolId": r.Gateway.GatewayPoolID,
			"createdAt": r.CreatedAt, "updatedAt": r.UpdatedAt})
}

func (s *Postgres) Update(ctx context.Context, id string, change Change) (*models.Template, error) {
	var sets []string
	args := pgx.NamedArgs{"id": id}
	if change.Name != nil {
		sets, args["name"] = append(sets, `name = @name`), *change.Name
	}
	if change.EncryptedFields != nil {
		sets, args["fields"] = append(sets, `"templateFields" = @fields`), change.EncryptedFields
	}
	if change.Gateway != nil {
		sets = append(sets, `"gatewayId" = @gatewayId`, `"gatewayV2Id" = @gatewayV2Id`, `"gatewayPoolId" = @gatewayPoolId`)
		args["gatewayId"], args["gatewayV2Id"], args["gatewayPoolId"] = change.Gateway.GatewayID, change.Gateway.GatewayV2ID, change.Gateway.GatewayPoolID
	}
	if len(sets) == 0 {
		return s.one(ctx, s.conn.Writer(), "Failed to update identity auth template",
			`SELECT `+columns+` FROM identity_auth_templates WHERE id = @id`, args)
	}
	sets = append(sets, `"updatedAt" = now()`)
	return s.one(ctx, s.conn.Writer(), "Failed to update identity auth template",
		fmt.Sprintf(`UPDATE identity_auth_templates SET %s WHERE id = @id RETURNING `+columns, strings.Join(sets, ", ")), args)
}

func (s *Postgres) DeleteByID(ctx context.Context, id string) (*models.Template, error) {
	return s.one(ctx, s.conn.Writer(), "Failed to delete identity auth template",
		`DELETE FROM identity_auth_templates WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
}

func (s *Postgres) FindInOrg(ctx context.Context, id, orgID string, from pgtx.ReadFrom) (*models.Template, error) {
	if _, err := uuid.Parse(id); err != nil {
		return nil, nil //nolint:nilnil,nilerr // a malformed id names no template
	}
	return s.one(ctx, s.conn.Reader(from), "Failed to find identity auth template",
		`SELECT `+columns+` FROM identity_auth_templates WHERE id = @id AND "orgId" = @orgId`, pgx.NamedArgs{"id": id, "orgId": orgID})
}

func (s *Postgres) FindByIDForUpdate(ctx context.Context, id string) (*models.Template, error) {
	return s.one(ctx, s.conn.Writer(), "Failed to lock identity auth template",
		`SELECT `+columns+` FROM identity_auth_templates WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": id})
}

func (s *Postgres) ListByOrg(ctx context.Context, orgID string, page Page) ([]*models.Template, int, error) {
	where := `"orgId" = @orgId`
	args := pgx.NamedArgs{"orgId": orgID}
	if page.Search != "" {
		where += ` AND LOWER(name) LIKE @search`
		args["search"] = "%" + strings.ToLower(page.Search) + "%"
	}
	query := `SELECT ` + columns + ` FROM identity_auth_templates WHERE ` + where + ` ORDER BY "createdAt" DESC`
	if page.Limit != nil {
		query += ` LIMIT @limit`
		args["limit"] = *page.Limit
	}
	if page.Offset != nil {
		query += ` OFFSET @offset`
		args["offset"] = *page.Offset
	}
	reader := s.conn.Reader(pgtx.Replica)
	templates, err := s.many(ctx, reader, "Failed to list identity auth templates", query, args)
	if err != nil {
		return nil, 0, err
	}
	var count int
	if err := reader.QueryRow(ctx, `SELECT count(*) FROM identity_auth_templates WHERE `+where, args).Scan(&count); err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to count identity auth templates").WithErr(err)
	}
	return templates, count, nil
}

// CountInOrgTree reads the primary: it guards the create that follows.
func (s *Postgres) CountInOrgTree(ctx context.Context, rootOrgID string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM identity_auth_templates
		WHERE "orgId" IN (SELECT id FROM organizations WHERE id = @rootOrgId OR "rootOrgId" = @rootOrgId)`,
		pgx.NamedArgs{"rootOrgId": rootOrgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count identity auth templates").WithErr(err)
	}
	return count, nil
}

func (s *Postgres) ListByAuthMethod(ctx context.Context, orgID, authMethod string) ([]*models.Template, error) {
	return s.many(ctx, s.conn.Reader(pgtx.Replica), "Failed to list identity auth templates",
		`SELECT `+columns+` FROM identity_auth_templates WHERE "orgId" = @orgId AND "authMethod" = @authMethod ORDER BY "createdAt" DESC`,
		pgx.NamedArgs{"orgId": orgID, "authMethod": authMethod})
}

func (s *Postgres) FindUsages(ctx context.Context, templateID, authMethod string, from pgtx.ReadFrom) ([]Usage, error) {
	table, ok := configTableByMethod[authMethod]
	if !ok {
		return nil, errutil.BadRequest("Templates with auth method '%s' are not supported", authMethod)
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT c."identityId"::text, i.name, i."projectId"::text
		FROM `+table+` c JOIN identities i ON c."identityId" = i.id WHERE c."templateId" = @templateId`,
		pgx.NamedArgs{"templateId": templateID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find identity auth template usages").WithErr(err)
	}
	usages, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Usage, error) {
		var u Usage
		return u, r.Scan(&u.IdentityID, &u.IdentityName, &u.IdentityProjectID)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find identity auth template usages").WithErr(err)
	}
	return usages, nil
}
