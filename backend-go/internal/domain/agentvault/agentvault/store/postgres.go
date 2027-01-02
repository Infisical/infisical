package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the projects and memberships tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const liveAgentVaultProjects = `p."orgId" = @orgId AND p.type = 'agent-vault' AND p."deleteAfter" IS NULL`

func (s *postgres) findID(ctx context.Context, query string, args pgx.NamedArgs, op string) (string, error) {
	var id string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, query, args).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find Agent Vault project").WithErrf("%s: %w", op, err)
	}
	return id, nil
}

func (s *postgres) FindProjectID(ctx context.Context, orgID uuid.UUID, projectID string) (string, error) {
	return s.findID(ctx, `SELECT p.id FROM projects p WHERE `+liveAgentVaultProjects+` AND p.id = @projectId LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID}, "agentvault.FindProjectID")
}

func (s *postgres) FindOriginalProjectID(ctx context.Context, orgID uuid.UUID) (string, error) {
	return s.findID(ctx, `SELECT p.id FROM projects p WHERE `+liveAgentVaultProjects+` AND p."isAgentVaultOriginal" = true LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID}, "agentvault.FindOriginalProjectID")
}

func (s *postgres) FilterProjectIDs(ctx context.Context, orgID uuid.UUID, projectIDs []string) ([]string, error) {
	if len(projectIDs) == 0 {
		return []string{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT p.id FROM projects p WHERE `+liveAgentVaultProjects+` AND p.id = ANY(@projectIds)`,
		pgx.NamedArgs{"orgId": orgID, "projectIds": projectIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Agent Vault projects").WithErrf("agentvault.FilterProjectIDs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Agent Vault projects").WithErrf("agentvault.FilterProjectIDs: %w", err)
	}
	return ids, nil
}

func (s *postgres) FindResourceProjectID(ctx context.Context, lookup ResourceLookup) (string, error) {
	table := string(lookup.Resource)
	query := `SELECT p.id FROM ` + table + ` r JOIN projects p ON r."projectId" = p.id WHERE r.id::text = @id AND ` + liveAgentVaultProjects
	if lookup.Resource == ResourceService || lookup.Resource == ResourceSkill {
		query += ` AND r."sessionId" IS NULL`
	}
	args := pgx.NamedArgs{"id": lookup.ID, "orgId": lookup.OrgID}
	if lookup.ProxyType != "" {
		query += ` AND r.type = @proxyType`
		args["proxyType"] = lookup.ProxyType
	}
	return s.findID(ctx, query+` LIMIT 1`, args, "agentvault.FindResourceProjectID")
}

type grantRow struct {
	ResourceType string  `db:"scopeResourceType"`
	ResourceID   string  `db:"scopeResourceId"`
	IsActive     bool    `db:"isActive"`
	ViaGroupID   *string `db:"viaGroupId"`
}

func (s *postgres) ListResourceGrants(ctx context.Context, projectID string, actorID uuid.UUID, resourceTypes []string) ([]models.ResourceGrant, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT m."scopeResourceType", m."scopeResourceId", m."isActive", m."actorGroupId"::text AS "viaGroupId"
		FROM memberships m
		WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = ANY(@resourceTypes)
		  AND (m."actorUserId" = @actorId OR m."actorIdentityId" = @actorId OR m."actorGroupId" IN (
		    SELECT "groupId" FROM user_group_membership WHERE "userId" = @actorId AND "isPending" = false
		    UNION SELECT "groupId" FROM identity_group_membership WHERE "identityId" = @actorId))`,
		pgx.NamedArgs{"projectId": projectID, "actorId": actorID, "resourceTypes": resourceTypes})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Agent Vault grants").WithErrf("agentvault.ListResourceGrants: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[grantRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Agent Vault grants").WithErrf("agentvault.ListResourceGrants: %w", err)
	}
	grants := make([]models.ResourceGrant, len(found))
	for i, r := range found {
		grants[i] = models.ResourceGrant{ResourceType: r.ResourceType, ResourceID: r.ResourceID, IsActive: r.IsActive, ViaGroupID: r.ViaGroupID}
	}
	return grants, nil
}
