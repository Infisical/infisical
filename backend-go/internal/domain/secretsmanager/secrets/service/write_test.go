package service_test

import (
	"bytes"
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	secretstest "github.com/infisical/api/internal/domain/secretsmanager/secrets/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type rulesPermission struct {
	rules []gocasl.Rule[project.SecretSubject]
}

func (p rulesPermission) SecretAbility(context.Context, *auth.Identity, string) (*gocasl.Ability, error) {
	b := gocasl.NewAbility()
	gocasl.AddRules(b, p.rules...)
	return b.Build()
}

type plainCipher struct{ prefix string }

func (c plainCipher) Encrypt(p []byte) ([]byte, error) { return append([]byte("enc:"), p...), nil }
func (c plainCipher) Decrypt(p []byte) ([]byte, error) {
	return bytes.TrimPrefix(p, []byte("enc:")), nil
}
func (c plainCipher) SecretBlindIndex(v []byte) (string, error) {
	return c.prefix + string(v), nil
}

type fakeCiphers struct{}

func (fakeCiphers) ProjectCipher(context.Context, string) (service.Cipher, error) {
	return plainCipher{"p:"}, nil
}
func (fakeCiphers) OrganizationCipher(context.Context, uuid.UUID) (service.Cipher, error) {
	return plainCipher{"o:"}, nil
}

type fakeFolders struct{ folder *service.Folder }

func (f fakeFolders) FindFolder(_ context.Context, _, env, path string) (*service.Folder, error) {
	if f.folder == nil || env != f.folder.Environment || path != "/" {
		return nil, nil
	}
	return f.folder, nil
}

type fakeTags map[uuid.UUID]string

func (t fakeTags) ByID(_ context.Context, _ string, ids []uuid.UUID) ([]service.Tag, error) {
	var out []service.Tag
	for _, id := range ids {
		if slug, ok := t[id]; ok {
			out = append(out, service.Tag{ID: id, Slug: slug})
		}
	}
	return out, nil
}

type fakeApprovals bool

func (a fakeApprovals) PolicyApplies(context.Context, *auth.Identity, string, string, string) (bool, error) {
	return bool(a), nil
}

type fakeHoneyTokens map[uuid.UUID]bool

func (f fakeHoneyTokens) IsHoneyToken(_ context.Context, id uuid.UUID) (bool, error) {
	return f[id], nil
}

type fakeRotations map[uuid.UUID]bool

func (f fakeRotations) IsRotated(_ context.Context, id uuid.UUID) (bool, error) { return f[id], nil }

type recordedEffects struct{ changes []*service.Changed }

func (e *recordedEffects) SecretsChanged(_ context.Context, _ *auth.Identity, c *service.Changed) error {
	e.changes = append(e.changes, c)
	return nil
}

type createHarness struct {
	svc     *service.Service
	store   *secretstest.FakeStore
	effects *recordedEffects
	folder  *service.Folder
	user    *auth.Identity
	tagID   uuid.UUID
	honey   fakeHoneyTokens
}

func newCreateHarness(t *testing.T, approval bool, rules ...gocasl.Rule[project.SecretSubject]) *createHarness {
	t.Helper()
	if rules == nil {
		rules = []gocasl.Rule[project.SecretSubject]{
			{Action: project.SecretActionCreate}, {Action: project.SecretActionDescribeSecret},
		}
	}
	h := &createHarness{
		store:   secretstest.NewFakeStore(),
		effects: &recordedEffects{},
		folder:  &service.Folder{ID: uuid.New(), EnvID: uuid.New(), Environment: "dev", EnvName: "Development"},
		user:    &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		tagID:   uuid.New(),
		honey:   fakeHoneyTokens{},
	}
	h.svc = h.build(approval, rules)
	return h
}

func (h *createHarness) build(approval bool, rules []gocasl.Rule[project.SecretSubject]) *service.Service {
	return service.NewService(context.Background(), slog.Default(), &service.Deps{
		Permission: rulesPermission{rules},
		Writes: &service.WriteDeps{
			Tx: pgtx.NewInMemoryRunner[store.Store](h.store, h.store.Snapshot), Ciphers: fakeCiphers{}, Folders: fakeFolders{h.folder},
			Tags: fakeTags{h.tagID: "prod"}, Approvals: fakeApprovals(approval), HoneyTokens: h.honey, Rotations: fakeRotations{}, Effects: h.effects,
		},
	})
}

func (h *createHarness) input(name string, typ models.Type) *service.CreateInput {
	return &service.CreateInput{ProjectID: "p1", Environment: "dev", SecretPath: "/", SecretName: name, Type: typ, SecretValue: "v"}
}

func (h *createHarness) find(t *testing.T, name string, typ models.Type, userID *uuid.UUID) *models.Secret {
	t.Helper()
	found, err := h.store.Find(context.Background(), store.Key{FolderID: h.folder.ID, Key: name, Type: typ, UserID: userID})
	require.NoError(t, err)
	return found
}

func TestCreate_SharedSecret(t *testing.T) {
	h := newCreateHarness(t, false)
	in := h.input(" DB_URL ", models.TypeShared)
	in.SecretComment = "note"
	in.TagIDs = []uuid.UUID{h.tagID}

	created, err := h.svc.Create(context.Background(), h.user, in)
	require.NoError(t, err)
	rec := created.Secret
	assert.Equal(t, "DB_URL", rec.Key)
	assert.Equal(t, 1, rec.Version)
	assert.Equal(t, "enc:v", string(rec.EncryptedValue))
	assert.Equal(t, "enc:note", string(rec.EncryptedComment))
	assert.Equal(t, "p:v", *rec.ValueBlindIndex)
	assert.Equal(t, "o:v", *rec.OrgValueBlindIndex)
	assert.Equal(t, []service.Tag{{ID: h.tagID, Slug: "prod"}}, created.Tags)
	require.Len(t, h.effects.changes, 1)
	assert.True(t, h.effects.changes[0].Shared)
	assert.NotNil(t, h.find(t, "DB_URL", models.TypeShared, nil))
}

func TestCreate_PersonalOverride(t *testing.T) {
	h := newCreateHarness(t, false)
	_, err := h.svc.Create(context.Background(), h.user, h.input("A", models.TypeShared))
	require.NoError(t, err)

	created, err := h.svc.Create(context.Background(), h.user, h.input("A", models.TypePersonal))
	require.NoError(t, err)
	assert.Equal(t, &h.user.ActorID, created.Secret.UserID)
	assert.False(t, h.effects.changes[1].Shared)
}

func TestCreate_Rejections(t *testing.T) {
	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}
	cases := []struct {
		name     string
		approval bool
		rules    []gocasl.Rule[project.SecretSubject]
		seed     bool
		actor    func(h *createHarness) *auth.Identity
		mutate   func(h *createHarness, in *service.CreateInput)
		status   int
		message  string
	}{
		{name: "invalid name", mutate: func(_ *createHarness, in *service.CreateInput) { in.SecretName = "A/B" }, status: 400, message: "Secret name cannot contain colon or forward slash."},
		{name: "folder missing", mutate: func(_ *createHarness, in *service.CreateInput) { in.Environment = "prod" }, status: 404, message: "Folder with path '/' in environment with slug 'prod' not found"},
		{name: "personal by identity", actor: func(*createHarness) *auth.Identity { return identity }, mutate: func(_ *createHarness, in *service.CreateInput) { in.Type = models.TypePersonal }, status: 400, message: "Must be user to create personal secret"},
		{name: "duplicate shared", seed: true, status: 400, message: "Secret 'A' already exists in path '/' of environment 'dev'"},
		{name: "override without shared", mutate: func(_ *createHarness, in *service.CreateInput) { in.Type = models.TypePersonal }, status: 400, message: "Failed to create personal secret override for no corresponding shared secret"},
		{name: "unknown tag", mutate: func(_ *createHarness, in *service.CreateInput) { in.TagIDs = []uuid.UUID{uuid.New()} }, status: 404, message: "Tag not found"},
		{name: "no create permission", rules: []gocasl.Rule[project.SecretSubject]{{Action: project.SecretActionDescribeSecret}}, status: 403, message: "You are not allowed to create"},
		{name: "approval policy", approval: true, status: 501},
		{name: "metadata", mutate: func(_ *createHarness, in *service.CreateInput) { in.HasMetadata = true }, status: 501},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCreateHarness(t, tc.approval, tc.rules...)
			if tc.seed {
				_, err := newCreateHarnessSeed(h)
				require.NoError(t, err)
			}
			before := len(h.effects.changes)
			in := h.input("A", models.TypeShared)
			if tc.mutate != nil {
				tc.mutate(h, in)
			}
			actor := h.user
			if tc.actor != nil {
				actor = tc.actor(h)
			}
			_, err := h.svc.Create(context.Background(), actor, in)
			var appErr *errutil.Error
			require.ErrorAs(t, err, &appErr)
			assert.Equal(t, tc.status, appErr.Status)
			assert.Contains(t, appErr.Message, tc.message)
			assert.Len(t, h.effects.changes, before, "no side effects on rejection")
			if !tc.seed {
				assert.Nil(t, h.find(t, "A", models.TypeShared, nil), "store unchanged")
			}
			assert.Nil(t, h.find(t, "A", models.TypePersonal, &h.user.ActorID), "store unchanged")
		})
	}
}

func newCreateHarnessSeed(h *createHarness) (*service.Created, error) {
	return h.svc.Create(context.Background(), h.user, h.input("A", models.TypeShared))
}
