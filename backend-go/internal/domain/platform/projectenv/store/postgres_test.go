//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectenv/store"
	projectenvtest "github.com/infisical/api/internal/domain/platform/projectenv/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectenvtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), projectenvtest.Fixtures{
		NewProject: func(t *testing.T) string { return pgtest.NewProject(t, db) },
		NewUser: func(t *testing.T) uuid.UUID {
			userID := uuid.New()
			if _, err := db.Primary().Exec(t.Context(),
				`INSERT INTO users (id, username) VALUES ($1, $2)`, userID, "user-"+userID.String()); err != nil {
				t.Fatalf("NewUser: %v", err)
			}
			return userID
		},
	})
}

func TestPostgresPrunesSecretTreeInBatches(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	projectID := pgtest.NewProject(t, db)
	st := store.NewPostgres(pgtx.PoolConn(db))
	target, err := st.Insert(ctx, store.NewEnvironment{ProjectID: projectID, Name: "Target", Slug: "target", Position: 1})
	require.NoError(t, err)
	other, err := st.Insert(ctx, store.NewEnvironment{ProjectID: projectID, Name: "Other", Slug: "other", Position: 2})
	require.NoError(t, err)
	insert := func(sql string, args ...any) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		require.NoError(t, db.Primary().QueryRow(ctx, sql, args...).Scan(&id))
		return id
	}
	folder := insert(`INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id`, target.ID())
	otherFolder := insert(`INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id`, other.ID())
	secret := insert(`INSERT INTO secrets_v2 (key, "folderId") VALUES ('one', $1) RETURNING id`, folder)
	_ = insert(`INSERT INTO secrets_v2 (key, "folderId") VALUES ('two', $1) RETURNING id`, folder)
	otherSecret := insert(`INSERT INTO secrets_v2 (key, "folderId") VALUES ('one', $1) RETURNING id`, otherFolder)
	_ = insert(`INSERT INTO secret_versions_v2 (key, "folderId", "secretId") VALUES ('one', $1, $2) RETURNING id`, folder, secret)
	otherVersion := insert(`INSERT INTO secret_versions_v2 (key, "folderId", "secretId") VALUES ('one', $1, $2) RETURNING id`, otherFolder, otherSecret)
	_ = insert(`INSERT INTO secret_references_v2 (environment, "secretPath", "secretKey", "secretId")
		VALUES ('other', '/', 'one', $1) RETURNING id`, secret)

	policy := insert(`INSERT INTO secret_approval_policies (name, "secretPath", "envId")
		VALUES ('policy', '/', $1) RETURNING id`, target.ID())
	request := insert(`INSERT INTO secret_approval_requests ("policyId", slug, "folderId") VALUES ($1, 'request', $2) RETURNING id`, policy, folder)
	link := insert(`INSERT INTO secret_approval_requests_secrets_v2 (key, op, "requestId", "secretId")
		VALUES ('one', 'update', $1, $2) RETURNING id`, request, secret)
	conn := insert(`INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId")
		SELECT 'connection', 'test', 'test', '', "orgId" FROM projects WHERE id = $1 RETURNING id`, projectID)
	rotation := insert(`INSERT INTO secret_rotations_v2 (name, type, parameters, "secretsMapping", "encryptedGeneratedCredentials",
		"folderId", "connectionId", "rotationInterval", "rotateAtUtc", "rotationStatus", "lastRotationAttemptedAt", "lastRotatedAt")
		VALUES ('rotation', 'test', '{}', '{}', '', $1, $2, 1, '{}', 'success', now(), now()) RETURNING id`, folder, conn)
	mapping := insert(`INSERT INTO secret_rotation_v2_secret_mappings ("secretId", "rotationId") VALUES ($1, $2) RETURNING id`, secret, rotation)

	tx := pgtx.NewRunner(db, store.NewPostgres)
	for _, batch := range []struct {
		kind store.PruneKind
		want int
	}{
		{store.SecretVersions, 1}, {store.SecretReferences, 1}, {store.ApprovalSecretLinks, 1},
		{store.Secrets, 1}, {store.Secrets, 1}, {store.Secrets, 0},
	} {
		var affected int
		require.NoError(t, tx.Run(ctx, func(ctx context.Context, st *store.Postgres, _ *pgtx.Tx) error {
			var err error
			affected, err = st.PruneBatch(ctx, target.ID(), batch.kind, 1)
			return err
		}))
		require.Equal(t, batch.want, affected, batch.kind)
	}
	var unlinked, removedMapping, keptOtherSecret, keptOtherVersion bool
	require.NoError(t, db.Primary().QueryRow(ctx, `SELECT
		EXISTS(SELECT FROM secret_approval_requests_secrets_v2 WHERE id = $1 AND "secretId" IS NULL),
		NOT EXISTS(SELECT FROM secret_rotation_v2_secret_mappings WHERE id = $2),
		EXISTS(SELECT FROM secrets_v2 WHERE id = $3),
		EXISTS(SELECT FROM secret_versions_v2 WHERE id = $4)`, link, mapping, otherSecret, otherVersion).
		Scan(&unlinked, &removedMapping, &keptOtherSecret, &keptOtherVersion))
	require.True(t, unlinked)
	require.True(t, removedMapping)
	require.True(t, keptOtherSecret)
	require.True(t, keptOtherVersion)
}
