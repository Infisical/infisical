package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) FindFederatedUsername(ctx context.Context, projectID, identifier string) (string, bool, error) {
	// TODO(port): user-accounts — delegate alias resolution to the federated accounts service.
	const query = `
		WITH project_org AS (
			SELECT p."orgId", o."rootOrgId" FROM projects p
			JOIN organizations o ON o.id = p."orgId" WHERE p.id = @projectId
		), direct_user AS (
			SELECT username FROM users WHERE username = @identifier
		), matched_aliases AS (
			SELECT DISTINCT a."userId" FROM user_aliases a
			JOIN project_org o ON a."orgId" IN (o."orgId", o."rootOrgId")
			JOIN users u ON u.id = a."userId" AND NOT u."isGhost"
			WHERE @identifier <> '' AND a."externalId" = @identifier AND a."aliasType" IN ('oidc', 'saml', 'ldap')
			  AND NOT EXISTS (SELECT 1 FROM direct_user)
		)
		SELECT COALESCE((SELECT username FROM direct_user LIMIT 1),
			(SELECT u.username FROM users u JOIN matched_aliases a ON a."userId" = u.id
			 WHERE NOT u."isGhost" LIMIT 1), @identifier),
			(SELECT count(*) > 1 FROM matched_aliases)
		WHERE EXISTS (SELECT 1 FROM direct_user) OR EXISTS (SELECT 1 FROM project_org)`
	var username string
	var ambiguous bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, query, pgx.NamedArgs{"projectId": projectID, "identifier": identifier}).Scan(&username, &ambiguous)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err != nil {
		return "", false, queryErr("FindFederatedUsername", err)
	}
	if ambiguous {
		return "", true, nil
	}
	return username, false, nil
}
