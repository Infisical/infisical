package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/keystore"
)

// agentVaultRolesReachingEveryBundle are the project roles that hold every Agent Vault service, so their holders
// keep the personal values they saved.
var agentVaultRolesReachingEveryBundle = []string{"admin"}

const liveGroupsSQL = `SELECT m."actorGroupId" FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
	WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."isActive" = true AND m."actorGroupId" IS NOT NULL
	AND (mr."isTemporary" = false OR mr."temporaryAccessEndTime" > NOW())`

const heldByValueOwnerSQL = `(m."actorUserId" = v."userId" OR m."actorIdentityId" = v."identityId"
	OR m."actorGroupId" IN (SELECT ug."groupId" FROM user_group_membership ug WHERE ug."userId" = v."userId" AND ug."groupId" IN (` + liveGroupsSQL + `))
	OR m."actorGroupId" IN (SELECT ig."groupId" FROM identity_group_membership ig WHERE ig."identityId" = v."identityId" AND ig."groupId" IN (` + liveGroupsSQL + `)))`

const deletePersonalValuesWithoutGrantSQL = `DELETE FROM agent_vault_personal_values v
	WHERE (v."userId" = ANY(@userIds) OR v."identityId" = ANY(@identityIds))
	AND EXISTS (SELECT 1 FROM agent_vault_services s WHERE s."projectId" = @projectId AND s.id = v."serviceId"
		AND NOT EXISTS (SELECT 1 FROM memberships m JOIN agent_vault_access_bundle_services bs ON bs."accessBundleId"::text = m."scopeResourceId"
			WHERE bs."serviceId" = s.id AND m.scope = 'resource' AND m."scopeProjectId" = @projectId
			AND m."scopeResourceType" = 'agent-vault-access-bundle' AND ` + heldByValueOwnerSQL + `)
		AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId
			AND m."scopeResourceType" = 'agent-vault-service' AND m."scopeResourceId" = s.id::text AND ` + heldByValueOwnerSQL + `))
	AND NOT EXISTS (SELECT 1 FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."isActive" = true AND mr.role = ANY(@adminRoles)
		AND (mr."isTemporary" = false OR mr."temporaryAccessEndTime" > NOW()) AND ` + heldByValueOwnerSQL + `)`

// ClearAgentVaultPersonalValues deletes the Agent Vault personal values these actors saved in the project for
// services they no longer hold through any grant, bundle or admin role. Run it in the removal's transaction,
// after the memberships are gone.
// TODO(port): agent-vault — delegate to the personal value cleanup once Agent Vault is ported.
func (c *RemovalCleanup) ClearAgentVaultPersonalValues(ctx context.Context, projectID string, userIDs, identityIDs []uuid.UUID) error {
	if len(userIDs) == 0 && len(identityIDs) == 0 {
		return nil
	}
	if userIDs == nil {
		userIDs = []uuid.UUID{}
	}
	if identityIDs == nil {
		identityIDs = []uuid.UUID{}
	}
	args := pgx.NamedArgs{"projectId": projectID, "userIds": userIDs, "identityIds": identityIDs}
	var hasValues bool
	// Read in the transaction: the memberships it checks were just removed there.
	if err := c.conn.Writer().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM agent_vault_personal_values v
		JOIN agent_vault_services s ON s.id = v."serviceId"
		WHERE s."projectId" = @projectId AND (v."userId" = ANY(@userIds) OR v."identityId" = ANY(@identityIds)))`, args).Scan(&hasValues); err != nil {
		return queryErr("ClearAgentVaultPersonalValues", err)
	}
	if !hasValues {
		return nil
	}
	if _, err := c.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock($1)`,
		keystore.AdvisoryLockHashText("clear-agent-vault-personal-values:"+projectID)); err != nil {
		return queryErr("ClearAgentVaultPersonalValues", err)
	}
	args["adminRoles"] = agentVaultRolesReachingEveryBundle
	if _, err := c.conn.Writer().Exec(ctx, deletePersonalValuesWithoutGrantSQL, args); err != nil {
		return queryErr("ClearAgentVaultPersonalValues", err)
	}
	return nil
}
