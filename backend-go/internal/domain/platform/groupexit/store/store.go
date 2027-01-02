// Package store reads and deletes what a member leaves behind in an org's projects after losing a group or the org.
package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	projectmemberstore "github.com/infisical/api/internal/domain/platform/projectmember/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const cleanupStatementTimeoutMs = 30_000

// Store is what a group exit cleanup works with. Every delete re-checks live reach, so a replayed event or a
// member re-added before it runs deletes nothing.
type Store interface {
	// FindRootOrgID returns nil when the org is gone.
	FindRootOrgID(ctx context.Context, orgID uuid.UUID) (*uuid.UUID, error)
	// LockOrgAccess caps the transaction's statements and takes the actors' org-access locks, the ones every group
	// or project add takes, so a re-add commits before the cleanup's live check or waits for it.
	LockOrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error
	// DeleteUnreachablePrivileges returns the approval grants behind the deleted privileges.
	DeleteUnreachablePrivileges(ctx context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) ([]uuid.UUID, error)
	DeleteUnreachableProjectKeys(ctx context.Context, orgID uuid.UUID, userIDs []uuid.UUID) error
	ClearAgentVaultPersonalValues(ctx context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) error
}

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func queryErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to clean up after a group exit").WithErrf("groupexit.%s: %w", op, err)
}

func orEmpty(ids []uuid.UUID) []uuid.UUID {
	if ids == nil {
		return []uuid.UUID{}
	}
	return ids
}

func (s *postgres) FindRootOrgID(ctx context.Context, orgID uuid.UUID) (*uuid.UUID, error) {
	var id uuid.UUID
	var root *uuid.UUID
	// The primary: an org the replica has not seen would mark the event delivered with nothing done.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT id, "rootOrgId" FROM organizations WHERE id = $1`, orgID).Scan(&id, &root)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, queryErr("FindRootOrgID", err)
	}
	if root == nil {
		root = &id
	}
	return root, nil
}

func (s *postgres) LockOrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, cleanupStatementTimeoutMs)); err != nil {
		return queryErr("LockOrgAccess", err)
	}
	return accessstore.NewLocksPostgres(s.conn).OrgAccess(ctx, rootOrgID, actorIDs)
}

type memberColumns struct{ privilege, membership, groupTable, groupColumn string }

var userColumns = memberColumns{"actorUserId", "actorUserId", "user_group_membership", "userId"}
var identityColumns = memberColumns{"actorIdentityId", "actorIdentityId", "identity_group_membership", "identityId"}

// reachesProjectSQL holds when the actor in actorRef has a project membership in projectRef, its own or through a
// group it is in, pending group members included.
func reachesProjectSQL(c memberColumns, projectRef, actorRef string) string {
	return `SELECT 1 FROM memberships reach WHERE reach.scope = 'project' AND reach."scopeProjectId" = ` + projectRef +
		` AND (reach."` + c.membership + `" = ` + actorRef + ` OR EXISTS (SELECT 1 FROM ` + c.groupTable +
		` member WHERE member."groupId" = reach."actorGroupId" AND member."` + c.groupColumn + `" = ` + actorRef + `))`
}

func (s *postgres) DeleteUnreachablePrivileges(ctx context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) ([]uuid.UUID, error) {
	var grantIDs []uuid.UUID
	for _, batch := range []struct {
		columns memberColumns
		ids     []uuid.UUID
	}{{userColumns, userIDs}, {identityColumns, identityIDs}} {
		if len(batch.ids) == 0 {
			continue
		}
		actor := `ap."` + batch.columns.privilege + `"`
		rows, err := s.conn.Writer().Query(ctx, `DELETE FROM additional_privileges ap WHERE `+actor+` = ANY(@ids)
			AND ap."projectId" IN (SELECT id FROM projects WHERE "orgId" = @orgId)
			AND NOT EXISTS (`+reachesProjectSQL(batch.columns, `ap."projectId"`, actor)+`)
			RETURNING ap."grantId"`, pgx.NamedArgs{"ids": batch.ids, "orgId": orgID})
		if err != nil {
			return nil, queryErr("DeleteUnreachablePrivileges", err)
		}
		grants, err := pgx.CollectRows(rows, pgx.RowTo[*uuid.UUID])
		if err != nil {
			return nil, queryErr("DeleteUnreachablePrivileges", err)
		}
		for _, grantID := range grants {
			if grantID != nil {
				grantIDs = append(grantIDs, *grantID)
			}
		}
	}
	return grantIDs, nil
}

func (s *postgres) DeleteUnreachableProjectKeys(ctx context.Context, orgID uuid.UUID, userIDs []uuid.UUID) error {
	if len(userIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM project_keys pk WHERE pk."receiverId" = ANY(@userIds)
		AND pk."projectId" IN (SELECT id FROM projects WHERE "orgId" = @orgId)
		AND NOT EXISTS (`+reachesProjectSQL(userColumns, `pk."projectId"`, `pk."receiverId"`)+`)`,
		pgx.NamedArgs{"userIds": userIDs, "orgId": orgID})
	if err != nil {
		return queryErr("DeleteUnreachableProjectKeys", err)
	}
	return nil
}

func (s *postgres) ClearAgentVaultPersonalValues(ctx context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) error {
	if len(userIDs) == 0 && len(identityIDs) == 0 {
		return nil
	}
	// Sorted, so concurrent cleanups take the per-project advisory locks in one order.
	rows, err := s.conn.Writer().Query(ctx, `SELECT DISTINCT s."projectId" FROM agent_vault_personal_values v
		JOIN agent_vault_services s ON s.id = v."serviceId"
		WHERE s."projectId" IN (SELECT id FROM projects WHERE "orgId" = @orgId)
		AND (v."userId" = ANY(@userIds) OR v."identityId" = ANY(@identityIds))
		ORDER BY s."projectId"`, pgx.NamedArgs{"orgId": orgID, "userIds": orEmpty(userIDs), "identityIds": orEmpty(identityIDs)})
	if err != nil {
		return queryErr("ClearAgentVaultPersonalValues", err)
	}
	projectIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return queryErr("ClearAgentVaultPersonalValues", err)
	}
	cleanup := projectmemberstore.NewRemovalCleanup(s.conn)
	for _, projectID := range projectIDs {
		if err := cleanup.ClearAgentVaultPersonalValues(ctx, projectID, userIDs, identityIDs); err != nil {
			return err
		}
	}
	return nil
}
