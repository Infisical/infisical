package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	pitmodels "github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	pittest "github.com/infisical/api/internal/domain/secretsmanager/pit/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type plainCiphers struct{}

func (plainCiphers) ProjectDecrypter(context.Context, string) (service.Decrypter, error) {
	return plainCiphers{}, nil
}
func (plainCiphers) Decrypt(b []byte) ([]byte, error) { return b, nil }

func (plainCiphers) ProjectEncrypter(context.Context, string) (service.Encrypter, error) {
	return plainCiphers{}, nil
}
func (plainCiphers) Encrypt(b []byte) ([]byte, error) { return append([]byte("enc:"), b...), nil }

type states struct {
	calls int
	diffs []commitmodels.Difference
}

func (s *states) StateAtCommit(context.Context, uuid.UUID, string) ([]commitmodels.Resource, error) {
	s.calls++
	return []commitmodels.Resource{{Kind: commitmodels.ResourceSecret, ID: uuid.New(), Name: "A", Version: 1}}, nil
}

func (s *states) Compare(context.Context, uuid.UUID, uuid.UUID, string) ([]commitmodels.Difference, error) {
	return s.diffs, nil
}

type historyFixture struct {
	svc     *service.Service
	perm    *permission
	states  *states
	seed    pittest.HistorySeed
	commits *pittest.FakeStore
	folders *folders
	actor   *auth.Identity
}

func setupHistory(t *testing.T, allowed bool) *historyFixture {
	t.Helper()
	commits := pittest.NewFakeStore()
	seed := commits.SeedHistory()
	perm := &permission{allowed: allowed, hiddenKeys: map[string]bool{}}
	st := &states{}
	f := &folders{locs: map[uuid.UUID]service.Location{seed.FolderID: {EnvSlug: "dev", Path: "/app"}}}
	svc := service.New(context.Background(), nil, &service.Deps{Commits: commits, Permission: perm, Folders: f, Ciphers: plainCiphers{}, States: st})
	return &historyFixture{svc: svc, perm: perm, states: st, seed: seed, commits: commits, folders: f, actor: &auth.Identity{ActorID: uuid.New()}}
}

// withFolder adds another folder of the same environment with a commit of its own.
func (fx *historyFixture) withFolder(t *testing.T, folderID uuid.UUID) *service.Service {
	t.Helper()
	fx.folders.locs[folderID] = service.Location{EnvSlug: "dev", Path: "/other", FolderName: "other"}
	fx.commits.SeedCommit(fx.seed.ProjectID, pitmodels.Commit{ID: uuid.New(), FolderID: folderID, ActorType: "user", ActorMetadata: []byte(`{}`)}, nil)
	return service.New(context.Background(), nil, &service.Deps{Commits: fx.commits, Permission: fx.perm, Folders: fx.folders, Ciphers: plainCiphers{}, States: fx.states})
}

func requireStatusOnly(t *testing.T, err error, status int) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
}

func TestCommitChangesAttachVersions(t *testing.T) {
	fx := setupHistory(t, true)
	detail, err := fx.svc.CommitChanges(context.Background(), fx.actor, fx.seed.ProjectID, fx.seed.CommitID.String())
	require.NoError(t, err)
	require.True(t, detail.IsLatest)
	require.Len(t, detail.Changes, 2)
	for _, ch := range detail.Changes {
		if ch.Secret != nil {
			require.Len(t, ch.SecretVersions, 2)
			require.Equal(t, 2, ch.SecretVersions[0].Version)
			require.Equal(t, []string{"prod"}, ch.SecretVersions[0].TagSlugs)
			require.Empty(t, ch.SecretVersions[0].Value)
		} else {
			require.Len(t, ch.FolderVersions, 2)
		}
	}
	require.Equal(t, []string{fx.seed.ProjectID + ":dev:/app"}, fx.perm.calls[:1])
}

func TestCommitChangesMaskValuesTheActorCannotRead(t *testing.T) {
	fx := setupHistory(t, true)
	fx.perm.hiddenKeys[fx.seed.SecretKey] = true
	detail, err := fx.svc.CommitChanges(context.Background(), fx.actor, fx.seed.ProjectID, fx.seed.CommitID.String())
	require.NoError(t, err)
	for _, ch := range detail.Changes {
		for _, v := range ch.SecretVersions {
			require.Equal(t, service.HiddenSecretValue, v.Value)
		}
	}
}

func TestCommitReadsRejected(t *testing.T) {
	ctx := context.Background()
	t.Run("without commit read permission", func(t *testing.T) {
		fx := setupHistory(t, false)
		_, err := fx.svc.CommitChanges(ctx, fx.actor, fx.seed.ProjectID, fx.seed.CommitID.String())
		requireStatus(t, err, http.StatusForbidden, "You are not allowed to read on commits")
		_, err = fx.svc.StateAt(ctx, fx.actor, fx.seed.ProjectID, fx.seed.CommitID.String())
		requireStatus(t, err, http.StatusForbidden, "You are not allowed to read on commits")
		require.Zero(t, fx.states.calls)
	})
	t.Run("commit of another project fails like the TS DAL", func(t *testing.T) {
		fx := setupHistory(t, true)
		_, err := fx.svc.CommitChanges(ctx, fx.actor, uuid.NewString(), fx.seed.CommitID.String())
		requireStatusOnly(t, err, http.StatusInternalServerError)
		require.Empty(t, fx.perm.calls)
	})
	t.Run("malformed commit id", func(t *testing.T) {
		fx := setupHistory(t, true)
		_, err := fx.svc.StateAt(ctx, fx.actor, fx.seed.ProjectID, "not-a-uuid")
		requireStatusOnly(t, err, http.StatusInternalServerError)
	})
}

func TestStateAt(t *testing.T) {
	fx := setupHistory(t, true)
	resources, err := fx.svc.StateAt(context.Background(), fx.actor, fx.seed.ProjectID, fx.seed.CommitID.String())
	require.NoError(t, err)
	require.Len(t, resources, 1)
	require.Equal(t, 1, fx.states.calls)
}
