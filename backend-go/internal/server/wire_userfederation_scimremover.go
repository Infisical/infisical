package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	eventsmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// orgMembershipRemovedEvent is frozen: the org-access reconcile consumer reads it from the outbox.
const orgMembershipRemovedEvent = "com.infisical.organization.membership.removed.v1"

// scimMemberRemover deletes a user's org membership and what it granted, in one transaction.
// TODO(port): organizations — remove the member through the org user membership service once it is on the base branch.
// TODO(port): alerting — alert recipients the user no longer reaches are not pruned.
// TODO(port): pam — terminated sessions are marked in the table, but the gateway cancellation signal is not sent.
type scimMemberRemover struct {
	db   pg.DB
	emit func(ctx context.Context, tx *pgtx.Tx, events []eventsmodels.Input) error
}

func newScimMemberRemover(w *Wiring) scimMemberRemover {
	return scimMemberRemover{db: w.Infra.DB, emit: func(ctx context.Context, tx *pgtx.Tx, events []eventsmodels.Input) error {
		return Resolve[*eventsservice.Service](w, ProvidedEvents).EmitIn(ctx, tx, events)
	}}
}

func (m scimMemberRemover) FindOrgUserMember(ctx context.Context, orgID, membershipID uuid.UUID) (*scimservice.OrgUserMember, error) {
	member := scimservice.OrgUserMember{MembershipID: membershipID, OrgID: orgID}
	err := m.db.Replica().QueryRow(ctx, `SELECT o."scimEnabled", m."isActive", u.email, u."firstName", u."lastName"
		FROM memberships m JOIN users u ON u.id = m."actorUserId" JOIN organizations o ON o.id = m."scopeOrgId"
		WHERE m.id = @id AND m."scopeOrgId" = @org AND m.scope = 'organization'`,
		pgx.NamedArgs{"id": membershipID, "org": orgID}).
		Scan(&member.ScimEnabled, &member.IsActive, &member.Email, &member.FirstName, &member.LastName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization membership").WithErr(err)
	}
	return &member, nil
}

func (m scimMemberRemover) RemoveOrgUserMember(ctx context.Context, orgID, membershipID uuid.UUID) error {
	runner := pgtx.NewRunner(m.db, func(c pgtx.Conn) pgtx.Conn { return c })
	return runner.Run(ctx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		db := conn.Writer()
		if _, err := db.Exec(ctx, `SELECT pg_advisory_xact_lock(@key)`, pgx.NamedArgs{"key": keystore.PgLockLastAdminGuard("org", orgID.String())}); err != nil {
			return errutil.DatabaseErr("Failed to lock org admins").WithErr(err)
		}
		var userID uuid.UUID
		var isAdmin bool
		err := db.QueryRow(ctx, `SELECT m."actorUserId", EXISTS (SELECT 1 FROM membership_roles r
				WHERE r."membershipId" = m.id AND r.role = 'admin' AND NOT r."isTemporary")
			FROM memberships m WHERE m.id = @id AND m."scopeOrgId" = @org AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL
			FOR UPDATE OF m`, pgx.NamedArgs{"id": membershipID, "org": orgID}).Scan(&userID, &isAdmin)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return errutil.DatabaseErr("Failed to load organization membership").WithErr(err)
		}
		if isAdmin {
			var admins int
			if err := db.QueryRow(ctx, `SELECT count(DISTINCT m.id) FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
				WHERE m."actorUserId" IS NOT NULL AND m."isActive" AND r.role = 'admin' AND NOT r."isTemporary"
				AND m.scope = 'organization' AND m."scopeOrgId" = @org AND m.id <> @id`,
				pgx.NamedArgs{"org": orgID, "id": membershipID}).Scan(&admins); err != nil {
				return errutil.DatabaseErr("Failed to count org admins").WithErr(err)
			}
			if admins < 1 {
				return errutil.BadRequest("This action would leave the organization with no admin. Promote another user to admin first.")
			}
		}

		args := pgx.NamedArgs{"org": orgID, "user": userID, "id": membershipID}
		steps := []struct{ what, sql string }{
			{"remove organization membership", `DELETE FROM memberships WHERE id = @id`},
			{"remove sub-organization memberships", `DELETE FROM memberships WHERE scope = 'organization' AND "actorUserId" = @user
				AND "scopeOrgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org)`},
			{"remove group memberships", `DELETE FROM user_group_membership WHERE "userId" = @user
				AND "groupId" IN (SELECT id FROM groups WHERE "orgId" = @org OR "orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org))`},
			{"remove user aliases", `DELETE FROM user_aliases WHERE "userId" = @user AND "orgId" = @org`},
			{"revoke project access", `DELETE FROM memberships WHERE scope <> 'organization' AND "actorUserId" = @user
				AND ("scopeOrgId" = @org OR "scopeOrgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org))`},
			{"revoke additional privileges", `DELETE FROM additional_privileges WHERE "actorUserId" = @user
				AND ("orgId" = @org OR "orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org))`},
			{"remove project keys", `DELETE FROM project_keys WHERE "receiverId" = @user AND "projectId" IN (SELECT id FROM projects
				WHERE "orgId" = @org OR "orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org))`},
			{"terminate PAM sessions", `UPDATE pam_sessions SET status = 'terminated', "endedAt" = now(), "updatedAt" = now()
				WHERE "userId" = @user AND status IN ('starting', 'active') AND "projectId" IN (SELECT id FROM projects
				WHERE "orgId" = @org OR "orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org))`},
		}
		for _, step := range steps {
			if _, err := db.Exec(ctx, step.sql, args); err != nil {
				return errutil.DatabaseErr("Failed to %s", step.what).WithErr(err)
			}
		}

		return m.emit(ctx, tx, []eventsmodels.Input{{
			ID: uuid.New(), Type: orgMembershipRemovedEvent, Time: time.Now(),
			Data: map[string]any{"actorType": "user", "actorId": userID.String(), "orgId": orgID.String()},
		}})
	})
}
