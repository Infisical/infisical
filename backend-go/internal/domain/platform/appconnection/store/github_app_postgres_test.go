//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresGitHubAppStoreContract(t *testing.T) {
	db := pgtest.New(t)
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	conn := pgtx.PoolConn(db)
	var projectID string
	require.NoError(t, db.Primary().QueryRow(t.Context(),
		`INSERT INTO projects (name, slug, "orgId", type) VALUES ('github-test', 'github-test', $1, 'secret-manager') RETURNING id`, orgID).Scan(&projectID))
	appconnectiontest.RunGitHubAppStoreContract(t, store.NewGitHubAppPostgres(conn), orgID, projectID, func(app *models.GitHubApp) {
		var connectionID uuid.UUID
		err := db.Primary().QueryRow(t.Context(), `INSERT INTO app_connections
			("orgId", name, app, method, "encryptedCredentials") VALUES ($1, 'github-test', 'github', 'app', 'test') RETURNING id`, orgID).
			Scan(&connectionID)
		require.NoError(t, err)
		require.NoError(t, store.NewPostgres(conn).LinkGitHubApp(t.Context(), connectionID, new(app.ID())))
	})
}
