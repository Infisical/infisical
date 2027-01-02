package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by project_templates and its member tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, name, description, roles, environments, "orgId", type, "projectManagedIdentities", "createdAt", "updatedAt"`

type storedRole struct {
	Slug        string          `json:"slug"`
	Name        string          `json:"name"`
	Permissions json.RawMessage `json:"permissions"`
}

type storedEnvironment struct {
	Name     string `json:"name"`
	Slug     string `json:"slug"`
	Position int    `json:"position"`
}

type storedIdentity struct {
	Name  string   `json:"name"`
	Roles []string `json:"roles"`
}

type row struct {
	ID                       uuid.UUID `db:"id"`
	Name                     string    `db:"name"`
	Description              *string   `db:"description"`
	Roles                    []byte    `db:"roles"`
	Environments             []byte    `db:"environments"`
	OrgID                    uuid.UUID `db:"orgId"`
	Type                     string    `db:"type"`
	ProjectManagedIdentities []byte    `db:"projectManagedIdentities"`
	CreatedAt                time.Time `db:"createdAt"`
	UpdatedAt                time.Time `db:"updatedAt"`
}

func (r *row) model() (*models.Template, error) {
	var roles []storedRole
	if err := json.Unmarshal(r.Roles, &roles); err != nil {
		return nil, err
	}
	rec := models.Record{ID: r.ID, OrgID: r.OrgID, Name: r.Name, Description: r.Description,
		Type: projectmodels.Type(r.Type), CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
	for _, role := range roles {
		rec.Roles = append(rec.Roles, models.PackedRole(role))
	}
	if r.Environments != nil && string(r.Environments) != "null" {
		var envs []storedEnvironment
		if err := json.Unmarshal(r.Environments, &envs); err != nil {
			return nil, err
		}
		rec.Environments = []models.Environment{}
		for _, e := range envs {
			rec.Environments = append(rec.Environments, models.Environment(e))
		}
	}
	if r.ProjectManagedIdentities != nil && string(r.ProjectManagedIdentities) != "null" {
		var ids []storedIdentity
		if err := json.Unmarshal(r.ProjectManagedIdentities, &ids); err != nil {
			return nil, err
		}
		rec.ManagedIdentities = []models.ManagedIdentity{}
		for _, i := range ids {
			rec.ManagedIdentities = append(rec.ManagedIdentities, models.ManagedIdentity{Name: i.Name, Roles: nonNil(i.Roles)})
		}
	}
	return models.Restore(rec), nil
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

type serialized struct {
	roles, environments, identities []byte
}

func serialize(t *models.Template) (serialized, error) {
	rec := t.Record()
	roles := make([]storedRole, 0, len(rec.Roles))
	for _, r := range rec.Roles {
		roles = append(roles, storedRole(r))
	}
	var out serialized
	var err error
	if out.roles, err = json.Marshal(roles); err != nil {
		return out, err
	}
	if rec.Environments != nil {
		envs := make([]storedEnvironment, 0, len(rec.Environments))
		for _, e := range rec.Environments {
			envs = append(envs, storedEnvironment(e))
		}
		if out.environments, err = json.Marshal(envs); err != nil {
			return out, err
		}
	}
	if rec.ManagedIdentities != nil {
		ids := make([]storedIdentity, 0, len(rec.ManagedIdentities))
		for _, i := range rec.ManagedIdentities {
			ids = append(ids, storedIdentity{Name: i.Name, Roles: nonNil(i.Roles)})
		}
		if out.identities, err = json.Marshal(ids); err != nil {
			return out, err
		}
	}
	return out, nil
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query project templates").WithErrf("%s: %w", op, err)
}

func collect(rows pgx.Rows, queryErr error, op string) ([]*models.Template, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	rs, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	out := make([]*models.Template, 0, len(rs))
	for i := range rs {
		t, err := rs[i].model()
		if err != nil {
			return nil, dbErr(op, err)
		}
		out = append(out, t)
	}
	return out, nil
}

func first(rows pgx.Rows, queryErr error, op string) (*models.Template, error) {
	list, err := collect(rows, queryErr, op)
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return list[0], nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Template, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM project_templates WHERE id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	return first(rows, err, "FindByID")
}

func (s *postgres) FindByName(ctx context.Context, orgID uuid.UUID, name string) (*models.Template, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM project_templates WHERE "orgId" = @org AND name = @name LIMIT 1`,
		pgx.NamedArgs{"org": orgID, "name": name})
	return first(rows, err, "FindByName")
}

func (s *postgres) ListByOrg(ctx context.Context, orgID uuid.UUID, typ projectmodels.Type) ([]*models.Template, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM project_templates
		WHERE "orgId" = @org AND (@type = '' OR type = @type)`, pgx.NamedArgs{"org": orgID, "type": string(typ)})
	return collect(rows, err, "ListByOrg")
}

func (s *postgres) CountByTypeInOrgTree(ctx context.Context, rootOrgID uuid.UUID, typ projectmodels.Type) (int, error) {
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(id) FROM project_templates WHERE type = @type
		AND "orgId" IN (SELECT id FROM organizations WHERE id = @root OR "rootOrgId" = @root)`,
		pgx.NamedArgs{"type": string(typ), "root": rootOrgID}).Scan(&n)
	if err != nil {
		return 0, dbErr("CountByTypeInOrgTree", err)
	}
	return n, nil
}

func (s *postgres) FindMembers(ctx context.Context, templateID uuid.UUID, from pgtx.ReadFrom) (models.Members, error) {
	m := models.Members{Users: []models.UserMember{}, Groups: []models.GroupMember{}, Identities: []models.IdentityMember{}}
	q := s.conn.Reader(from)
	args := pgx.NamedArgs{"id": templateID}
	rows, err := q.Query(ctx, `SELECT t."membershipId", t.roles, u.username FROM project_template_user_memberships t
		JOIN memberships m ON t."membershipId" = m.id JOIN users u ON m."actorUserId" = u.id
		WHERE t."projectTemplateId" = @id`, args)
	if err != nil {
		return m, dbErr("FindMembers.users", err)
	}
	for rows.Next() {
		var u models.UserMember
		if err := rows.Scan(&u.MembershipID, &u.Roles, &u.Username); err != nil {
			rows.Close()
			return m, dbErr("FindMembers.users", err)
		}
		m.Users = append(m.Users, u)
	}
	if err := rows.Err(); err != nil {
		return m, dbErr("FindMembers.users", err)
	}
	rows, err = q.Query(ctx, `SELECT t."groupId", t.roles, g.slug FROM project_template_group_memberships t
		JOIN groups g ON t."groupId" = g.id WHERE t."projectTemplateId" = @id`, args)
	if err != nil {
		return m, dbErr("FindMembers.groups", err)
	}
	for rows.Next() {
		var g models.GroupMember
		if err := rows.Scan(&g.GroupID, &g.Roles, &g.GroupSlug); err != nil {
			rows.Close()
			return m, dbErr("FindMembers.groups", err)
		}
		m.Groups = append(m.Groups, g)
	}
	if err := rows.Err(); err != nil {
		return m, dbErr("FindMembers.groups", err)
	}
	rows, err = q.Query(ctx, `SELECT t."identityId", t.roles, i.name FROM project_template_identity_memberships t
		JOIN identities i ON t."identityId" = i.id WHERE t."projectTemplateId" = @id`, args)
	if err != nil {
		return m, dbErr("FindMembers.identities", err)
	}
	for rows.Next() {
		var i models.IdentityMember
		if err := rows.Scan(&i.IdentityID, &i.Roles, &i.IdentityName); err != nil {
			rows.Close()
			return m, dbErr("FindMembers.identities", err)
		}
		m.Identities = append(m.Identities, i)
	}
	if err := rows.Err(); err != nil {
		return m, dbErr("FindMembers.identities", err)
	}
	return m, nil
}

func (s *postgres) Insert(ctx context.Context, t *models.Template) (*models.Template, error) {
	ser, err := serialize(t)
	if err != nil {
		return nil, dbErr("Insert", err)
	}
	rec := t.Record()
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO project_templates
		(id, name, description, roles, environments, "orgId", type, "projectManagedIdentities", "createdAt", "updatedAt")
		VALUES (@id, @name, @description, @roles, @environments, @org, @type, @identities, @createdAt, @updatedAt)
		RETURNING `+columns, pgx.NamedArgs{"id": rec.ID, "name": rec.Name, "description": rec.Description,
		"roles": string(ser.roles), "environments": jsonOrNil(ser.environments), "org": rec.OrgID, "type": string(rec.Type),
		"identities": jsonOrNil(ser.identities), "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt})
	return first(rows, err, "Insert")
}

func jsonOrNil(b []byte) *string {
	if b == nil {
		return nil
	}
	return new(string(b))
}

func (s *postgres) Save(ctx context.Context, t *models.Template) (*models.Template, error) {
	ser, err := serialize(t)
	if err != nil {
		return nil, dbErr("Save", err)
	}
	rec := t.Record()
	rows, err := s.conn.Writer().Query(ctx, `UPDATE project_templates SET name = @name, description = @description,
		roles = @roles, environments = @environments, type = @type, "projectManagedIdentities" = @identities,
		"updatedAt" = @updatedAt WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": rec.ID, "name": rec.Name,
		"description": rec.Description, "roles": string(ser.roles), "environments": jsonOrNil(ser.environments),
		"type": string(rec.Type), "identities": jsonOrNil(ser.identities), "updatedAt": rec.UpdatedAt})
	return first(rows, err, "Save")
}

func (s *postgres) ReplaceMembers(ctx context.Context, templateID uuid.UUID, w models.MemberWrites) error {
	q := s.conn.Writer()
	args := pgx.NamedArgs{"id": templateID}
	if w.Users != nil {
		if _, err := q.Exec(ctx, `DELETE FROM project_template_user_memberships WHERE "projectTemplateId" = @id`, args); err != nil {
			return dbErr("ReplaceMembers.users", err)
		}
		for _, u := range w.Users {
			if _, err := q.Exec(ctx, `INSERT INTO project_template_user_memberships ("projectTemplateId", "membershipId", roles)
				VALUES (@id, @member, @roles)`, pgx.NamedArgs{"id": templateID, "member": u.MembershipID, "roles": nonNil(u.Roles)}); err != nil {
				return dbErr("ReplaceMembers.users", err)
			}
		}
	}
	if w.Groups != nil {
		if _, err := q.Exec(ctx, `DELETE FROM project_template_group_memberships WHERE "projectTemplateId" = @id`, args); err != nil {
			return dbErr("ReplaceMembers.groups", err)
		}
		for _, g := range w.Groups {
			if _, err := q.Exec(ctx, `INSERT INTO project_template_group_memberships ("projectTemplateId", "groupId", roles)
				VALUES (@id, @group, @roles)`, pgx.NamedArgs{"id": templateID, "group": g.GroupID, "roles": nonNil(g.Roles)}); err != nil {
				return dbErr("ReplaceMembers.groups", err)
			}
		}
	}
	if w.Identities != nil {
		if _, err := q.Exec(ctx, `DELETE FROM project_template_identity_memberships WHERE "projectTemplateId" = @id`, args); err != nil {
			return dbErr("ReplaceMembers.identities", err)
		}
		for _, i := range w.Identities {
			if _, err := q.Exec(ctx, `INSERT INTO project_template_identity_memberships ("projectTemplateId", "identityId", roles)
				VALUES (@id, @identity, @roles)`, pgx.NamedArgs{"id": templateID, "identity": i.IdentityID, "roles": nonNil(i.Roles)}); err != nil {
				return dbErr("ReplaceMembers.identities", err)
			}
		}
	}
	return nil
}

func (s *postgres) DeleteByID(ctx context.Context, id uuid.UUID) (*models.Template, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM project_templates WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return first(rows, err, "DeleteByID")
}

func (s *postgres) FindOrgUserMemberships(ctx context.Context, orgID uuid.UUID, usernames []string) ([]models.UserMember, error) {
	out := []models.UserMember{}
	if len(usernames) == 0 {
		return out, nil
	}
	lower := make([]string, 0, len(usernames))
	for _, u := range usernames {
		lower = append(lower, strings.ToLower(u))
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT m.id, u.username FROM memberships m
		JOIN users u ON m."actorUserId" = u.id
		WHERE m."scopeOrgId" = @org AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL
		AND u."isGhost" = false AND lower(u.username) = ANY(@names)`, pgx.NamedArgs{"org": orgID, "names": lower})
	if err != nil {
		return nil, dbErr("FindOrgUserMemberships", err)
	}
	for rows.Next() {
		var u models.UserMember
		if err := rows.Scan(&u.MembershipID, &u.Username); err != nil {
			rows.Close()
			return nil, dbErr("FindOrgUserMemberships", err)
		}
		out = append(out, u)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("FindOrgUserMemberships", err)
	}
	return out, nil
}

func (s *postgres) FindOrgGroups(ctx context.Context, orgID uuid.UUID, slugs []string) ([]models.GroupMember, error) {
	out := []models.GroupMember{}
	if len(slugs) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, slug FROM groups WHERE "orgId" = @org AND slug = ANY(@slugs)`,
		pgx.NamedArgs{"org": orgID, "slugs": slugs})
	if err != nil {
		return nil, dbErr("FindOrgGroups", err)
	}
	for rows.Next() {
		var g models.GroupMember
		if err := rows.Scan(&g.GroupID, &g.GroupSlug); err != nil {
			rows.Close()
			return nil, dbErr("FindOrgGroups", err)
		}
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("FindOrgGroups", err)
	}
	return out, nil
}

func (s *postgres) FindOrgIdentities(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error) {
	if len(ids) == 0 {
		return []uuid.UUID{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id FROM identities WHERE "orgId" = @org AND id = ANY(@ids)`,
		pgx.NamedArgs{"org": orgID, "ids": ids})
	if err != nil {
		return nil, dbErr("FindOrgIdentities", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, dbErr("FindOrgIdentities", err)
	}
	return found, nil
}
