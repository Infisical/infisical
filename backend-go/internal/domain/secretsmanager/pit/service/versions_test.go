package service_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	pittest "github.com/infisical/api/internal/domain/secretsmanager/pit/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type versionFixture struct {
	svc      *service.Service
	store    *pittest.FakeStore
	perm     *permission
	actor    *auth.Identity
	secret   models.Secret
	versions []uuid.UUID
	replica  uuid.UUID
}

func setupVersions(t *testing.T, allowed bool) *versionFixture {
	t.Helper()
	fs := pittest.NewFakeStore()
	projectID := uuid.NewString()
	folderID := uuid.New()
	fx := &versionFixture{store: fs, actor: &auth.Identity{ActorID: uuid.New()}}
	fx.secret = models.Secret{ID: uuid.New(), FolderID: folderID, ProjectID: &projectID, Type: "shared", Key: "DB_URL"}
	fs.SeedSecret(fx.secret)
	base := time.Now()
	for v := 1; v <= 3; v++ {
		row := models.ListedVersion{}
		row.ID, row.SecretID, row.FolderID, row.Version, row.Key, row.Type = uuid.New(), fx.secret.ID, folderID, v, "DB_URL", "shared"
		row.EncryptedValue, row.CreatedAt = []byte("value-"+string(rune('0'+v))), base.Add(time.Duration(v)*time.Minute)
		fs.SeedVersionRow(row)
		fx.versions = append(fx.versions, row.ID)
	}
	replica := models.ListedVersion{}
	replica.ID, replica.SecretID, replica.FolderID, replica.Version, replica.Type = uuid.New(), uuid.New(), uuid.New(), 1, "shared"
	replica.ParentVersionID = &fx.versions[0]
	fs.SeedVersionRow(replica)
	fx.replica = replica.ID

	fx.perm = &permission{allowed: allowed, hiddenKeys: map[string]bool{}}
	f := &folders{locs: map[uuid.UUID]service.Location{folderID: {EnvSlug: "dev", Path: "/app"}}}
	fx.svc = service.New(context.Background(), nil, &service.Deps{
		Commits: fs, Permission: fx.perm, Folders: f, Ciphers: plainCiphers{}, States: &states{},
		Tx: pgtx.NewInMemoryRunner[store.Store](fs, fs.Snapshot),
	})
	return fx
}

func (fx *versionFixture) row(t *testing.T, id uuid.UUID) *models.VersionRecord {
	t.Helper()
	v, err := fx.store.FindVersion(context.Background(), id)
	require.NoError(t, err)
	return v
}

func TestListSecretVersions(t *testing.T) {
	ctx := context.Background()
	t.Run("newest first with values", func(t *testing.T) {
		fx := setupVersions(t, true)
		out, err := fx.svc.ListSecretVersions(ctx, fx.actor, service.ListVersionsInput{SecretID: fx.secret.ID.String(), Limit: 2})
		require.NoError(t, err)
		require.Len(t, out, 2)
		require.Equal(t, 3, out[0].Version)
		require.Equal(t, "value-3", out[0].Value)
		require.False(t, out[0].ValueHidden)
		require.Equal(t, "dev", out[0].Environment)
	})
	t.Run("masks values without read access", func(t *testing.T) {
		fx := setupVersions(t, true)
		fx.perm.hiddenKeys["DB_URL"] = true
		out, err := fx.svc.ListSecretVersions(ctx, fx.actor, service.ListVersionsInput{SecretID: fx.secret.ID.String()})
		require.NoError(t, err)
		require.True(t, out[0].ValueHidden)
		require.Equal(t, service.HiddenSecretValue, out[0].Value)
	})
	t.Run("rejected", func(t *testing.T) {
		fx := setupVersions(t, false)
		_, err := fx.svc.ListSecretVersions(ctx, fx.actor, service.ListVersionsInput{SecretID: fx.secret.ID.String()})
		requireStatus(t, err, http.StatusForbidden, "You do not have permission to read secret versions")
		missing := uuid.NewString()
		_, err = fx.svc.ListSecretVersions(ctx, fx.actor, service.ListVersionsInput{SecretID: missing})
		requireStatus(t, err, http.StatusNotFound, "Secret with ID '"+missing+"' not found")
	})
	t.Run("personal secret of another user", func(t *testing.T) {
		fx := setupVersions(t, true)
		other := uuid.New()
		fx.secret.Type, fx.secret.UserID = "personal", &other
		fx.store.SeedSecret(fx.secret)
		_, err := fx.svc.ListSecretVersions(ctx, fx.actor, service.ListVersionsInput{SecretID: fx.secret.ID.String()})
		requireStatus(t, err, http.StatusForbidden, "You are not allowed to access this secret")
	})
}

func TestRedactSecretVersion(t *testing.T) {
	ctx := context.Background()
	t.Run("redacts the version and its replicas", func(t *testing.T) {
		fx := setupVersions(t, true)
		out, err := fx.svc.RedactSecretVersion(ctx, fx.actor, fx.versions[0].String())
		require.NoError(t, err)
		require.True(t, out.Version.IsRedacted)
		require.Equal(t, "/app", out.SecretPath)
		require.Equal(t, []byte("enc:"), fx.row(t, fx.versions[0]).EncryptedValue)
		require.True(t, fx.row(t, fx.replica).IsRedacted)
		require.False(t, fx.row(t, fx.versions[1]).IsRedacted)
	})
	rejected := []struct {
		name    string
		allowed bool
		version func(fx *versionFixture) string
		status  int
		message func(fx *versionFixture) string
	}{
		{"latest version", true, func(fx *versionFixture) string { return fx.versions[2].String() }, http.StatusBadRequest,
			func(*versionFixture) string { return "Cannot redact the latest version" }},
		{"without edit permission", false, func(fx *versionFixture) string { return fx.versions[0].String() }, http.StatusForbidden,
			func(*versionFixture) string { return "You are not allowed to edit on secrets" }},
		{"unknown version", true, func(*versionFixture) string { return "00000000-0000-0000-0000-000000000001" }, http.StatusNotFound,
			func(*versionFixture) string {
				return "Secret version with ID '00000000-0000-0000-0000-000000000001' not found"
			}},
	}
	for _, tc := range rejected {
		t.Run(tc.name, func(t *testing.T) {
			fx := setupVersions(t, tc.allowed)
			_, err := fx.svc.RedactSecretVersion(ctx, fx.actor, tc.version(fx))
			requireStatus(t, err, tc.status, tc.message(fx))
			for _, id := range append(fx.versions, fx.replica) {
				require.False(t, fx.row(t, id).IsRedacted)
			}
		})
	}
	t.Run("already redacted", func(t *testing.T) {
		fx := setupVersions(t, true)
		_, err := fx.svc.RedactSecretVersion(ctx, fx.actor, fx.versions[0].String())
		require.NoError(t, err)
		_, err = fx.svc.RedactSecretVersion(ctx, fx.actor, fx.versions[0].String())
		requireStatus(t, err, http.StatusBadRequest, "Secret version with ID '"+fx.versions[0].String()+"' is already redacted")
	})
}
