package server

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// projectIdentityMembers writes the project memberships of project-managed identities.
// TODO(port): access-control, project-management — replace with membershipService.within(tx) and the
// project role reads once they are ported.
type projectIdentityMembers struct {
	db     pg.DB
	tx     pgtx.Runner[pgtx.Conn]
	access projectIdentityAccess
}

func newProjectIdentityMembers(db pg.DB, access projectIdentityAccess) projectIdentityMembers {
	return projectIdentityMembers{db: db, tx: pgtx.NewRunner(db, func(c pgtx.Conn) pgtx.Conn { return c }), access: access}
}

func (m projectIdentityMembers) ProjectType(ctx context.Context, projectID string) (string, error) {
	var projectType string
	err := m.db.Replica().QueryRow(ctx, `SELECT type FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&projectType)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Find project").WithErr(err)
	}
	return projectType, nil
}

func (m projectIdentityMembers) AssertCanGrantRoles(ctx context.Context, actor *auth.Identity, projectID string, roleSlugs []string, message string) error {
	rules, err := m.access.Permission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	newPrivilegeSystem, err := m.access.org.usesNewPrivilegeSystem(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	requested, err := m.access.permission.ProjectRolePermissionsBySlugs(ctx, projectID, roleSlugs)
	if err != nil {
		return err
	}
	return casl.NewActorPermission(rules, newPrivilegeSystem).AssertCanGrant(casl.BoundsCheck{
		Actions: []string{"assign-role", "grant-privileges"}, Subject: identitySubject, Message: message,
	}, requested)
}

func (m projectIdentityMembers) ResolveCustomRoles(ctx context.Context, projectID string, slugs []string) (map[string]string, error) {
	rows, err := m.db.Replica().Query(ctx, `SELECT slug, id::text FROM roles WHERE "projectId" = @projectId AND slug = ANY(@slugs)`,
		pgx.NamedArgs{"projectId": projectID, "slugs": slugs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find project roles").WithErr(err)
	}
	defer rows.Close()
	ids := map[string]string{}
	for rows.Next() {
		var slug, id string
		if err := rows.Scan(&slug, &id); err != nil {
			return nil, errutil.DatabaseErr("Find project roles").WithErr(err)
		}
		ids[slug] = id
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Find project roles").WithErr(err)
	}
	return ids, nil
}

func (m projectIdentityMembers) AddProjectMemberIn(ctx context.Context, tx *pgtx.Tx, orgID, projectID, identityID string, roles []miservice.ProjectRoleGrant) error {
	return m.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		var membershipID string
		err := c.Writer().QueryRow(ctx, `
			INSERT INTO memberships (scope, "actorIdentityId", "scopeOrgId", "scopeProjectId", "isActive")
			VALUES ('project', @identityId::uuid, @orgId::uuid, @projectId, true) RETURNING id::text`,
			pgx.NamedArgs{"identityId": identityID, "orgId": orgID, "projectId": projectID}).Scan(&membershipID)
		if err != nil {
			return errutil.DatabaseErr("Add identity project membership").WithErr(err)
		}
		for _, role := range roles {
			args := pgx.NamedArgs{"membershipId": membershipID, "role": role.Role, "customRoleId": role.CustomRoleID, "isTemporary": false}
			if role.CustomRoleID != nil {
				args["role"] = "custom"
			}
			var mode, rangeText *string
			var startsAt, endsAt *time.Time
			if window := role.Temporary; window != nil {
				relative := "relative"
				mode, rangeText, startsAt, endsAt = &relative, &window.Range, &window.StartsAt, &window.EndsAt
				args["isTemporary"] = true
			}
			args["mode"], args["range"], args["startsAt"], args["endsAt"] = mode, rangeText, startsAt, endsAt
			_, err := c.Writer().Exec(ctx, `
				INSERT INTO membership_roles ("membershipId", role, "customRoleId", "isTemporary", "temporaryMode",
					"temporaryRange", "temporaryAccessStartTime", "temporaryAccessEndTime")
				VALUES (@membershipId::uuid, @role, @customRoleId::uuid, @isTemporary, @mode, @range, @startsAt, @endsAt)`, args)
			if err != nil {
				return errutil.DatabaseErr("Add identity project membership role").WithErr(err)
			}
		}
		return nil
	})
}

// AssertKeepsAdminIn takes the last-admin guard lock, then refuses only when the identity is the project's
// last live admin holder (the TS "when-losing-a-holder" rule, users and identities both counted).
func (m projectIdentityMembers) AssertKeepsAdminIn(ctx context.Context, tx *pgtx.Tx, projectID, identityID, refusal string) error {
	return m.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		if _, err := c.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(@key)`, pgx.NamedArgs{"key": keystore.PgLockLastAdminGuard("project", projectID)}); err != nil {
			return errutil.DatabaseErr("LockLastAdminGuard").WithErr(err)
		}
		var others, held int
		err := c.Writer().QueryRow(ctx, `
			SELECT
				count(*) FILTER (WHERE m."actorIdentityId" IS DISTINCT FROM @identityId::uuid),
				count(*) FILTER (WHERE m."actorIdentityId" = @identityId::uuid)
			FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
			WHERE m."isActive" = true AND mr.role = 'admin' AND m.scope = 'project' AND m."scopeProjectId" = @projectId
			  AND (mr."isTemporary" = false OR mr."temporaryAccessEndTime" > now())`,
			pgx.NamedArgs{"projectId": projectID, "identityId": identityID}).Scan(&others, &held)
		if err != nil {
			return errutil.DatabaseErr("Count project admins").WithErr(err)
		}
		if others > 0 || held == 0 {
			return nil
		}
		return errutil.BadRequest("%s", refusal)
	})
}
