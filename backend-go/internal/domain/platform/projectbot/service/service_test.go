package service_test

import (
	"context"
	"encoding/base64"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
	"github.com/infisical/api/internal/domain/platform/projectbot/service"
	projectbottest "github.com/infisical/api/internal/domain/platform/projectbot/testing"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/asymmetric"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
	"github.com/infisical/api/internal/platform/errutil"
)

type access struct {
	actions []service.Action
	deny    bool
}

func (a *access) AssertIntegrations(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	a.actions = append(a.actions, action)
	if a.deny {
		return errutil.Forbidden("Denied")
	}
	return nil
}

type projects struct {
	current  *projectmodels.Project
	botReads int
}

func (p *projects) FindProject(context.Context, string) (*projectmodels.Project, error) {
	return p.current, nil
}

func (p *projects) FindByBotID(context.Context, string) (*projectmodels.Project, error) {
	p.botReads++
	return p.current, nil
}

type memberKeys struct{ key *service.MemberKey }

func (k *memberKeys) FindMemberKey(context.Context, string) (*service.MemberKey, error) {
	return k.key, nil
}

func newService(t *testing.T, fake *projectbottest.FakeStore, p *projects, a *access, keys *memberKeys) (*service.Service, *rootkey.Cipher) {
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	t.Helper()
	cipher := rootkey.New(rootkey.Keys{RootEncryptionKey: base64.StdEncoding.EncodeToString(make([]byte, 32))}, rootkey.Keys{})
	return service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake, Projects: p, Permission: a, Cipher: cipher, LegacyKeys: keys,
	}), cipher
}

func TestFindBotByProjectID_CreatesOnlyForLegacyProjectsAndReusesExistingBot(t *testing.T) {
	const id = "project"
	fake := projectbottest.NewFakeStore()
	p := &projects{current: projectmodels.Restore(projectmodels.Record{ID: id, Version: 3})}
	a := &access{deny: true}
	svc, _ := newService(t, fake, p, a, nil)
	in := service.FindBotInput{ProjectID: id}
	actor := &auth.Identity{ActorID: uuid.New()}
	_, err := svc.FindBotByProjectID(t.Context(), actor, in)
	expectError(t, err, http.StatusForbidden, "Denied")
	a.deny = false
	_, err = svc.FindBotByProjectID(t.Context(), actor, in)
	expectError(t, err, http.StatusBadRequest, "Failed to create bot, project is upgraded.")
	p.current = projectmodels.Restore(projectmodels.Record{ID: id, Version: 2})
	_, err = svc.FindBotByProjectID(t.Context(), actor, in)
	expectError(t, err, http.StatusBadRequest, "Failed to create bot, project is upgraded.")
	found, err := fake.FindByProject(t.Context(), id)
	require.NoError(t, err)
	require.Nil(t, found)

	p.current = projectmodels.Restore(projectmodels.Record{ID: id, Version: 1})
	in.KeyPair = asymmetric.KeyPair{PrivateKey: "private key fixture", PublicKey: "public key fixture"}
	created, err := svc.FindBotByProjectID(t.Context(), actor, in)
	require.NoError(t, err)
	require.False(t, created.Record().Active)
	require.Equal(t, models.DefaultName, created.Record().Name)
	require.Equal(t, in.KeyPair.PublicKey, created.Record().PublicKey)
	plaintext, err := svc.GetBotPrivateKey(t.Context(), created)
	require.NoError(t, err)
	require.Equal(t, in.KeyPair.PrivateKey, plaintext)
	p.current = projectmodels.Restore(projectmodels.Record{ID: id, Version: 3})
	existing, err := svc.FindBotByProjectID(t.Context(), actor, in)
	require.NoError(t, err)
	require.Equal(t, created.Record(), existing.Record())
	require.Equal(t, []service.Action{service.Read, service.Read, service.Read, service.Read, service.Read}, a.actions)
}

func TestSetBotActiveState_RejectsBeforeWritingAndKeepsSenderOnDeactivation(t *testing.T) {
	const projectID = "project"
	fake := projectbottest.NewFakeStore()
	p := &projects{current: projectmodels.Restore(projectmodels.Record{ID: projectID, Version: 1})}
	a := &access{}
	svc, _ := newService(t, fake, p, a, nil)
	ctx, actor := t.Context(), &auth.Identity{ActorID: uuid.New()}
	bot, err := svc.FindBotByProjectID(ctx, actor, service.FindBotInput{ProjectID: projectID})
	require.NoError(t, err)
	a.actions = nil
	missingID := uuid.NewString()
	_, err = svc.SetBotActiveState(ctx, actor, missingID, false, models.ProjectKey{})
	expectError(t, err, http.StatusNotFound, "Project bot with ID '"+missingID+"' not found")
	require.Empty(t, a.actions)

	botID := bot.ID().String()
	a.deny = true
	_, err = svc.SetBotActiveState(ctx, actor, botID, false, models.ProjectKey{})
	expectError(t, err, http.StatusForbidden, "Denied")
	require.Zero(t, p.botReads)
	a.deny = false
	p.current = nil
	_, err = svc.SetBotActiveState(ctx, actor, botID, false, models.ProjectKey{})
	expectError(t, err, http.StatusNotFound, "Project not found for bot with ID '"+botID+"'")
	p.current = projectmodels.Restore(projectmodels.Record{ID: projectID, Version: 2})
	_, err = svc.SetBotActiveState(ctx, actor, botID, true, models.ProjectKey{})
	expectError(t, err, http.StatusBadRequest, "Failed to set bot active for upgraded project. Bot is already active")
	p.current = projectmodels.Restore(projectmodels.Record{ID: projectID, Version: 3})
	_, err = svc.SetBotActiveState(ctx, actor, botID, true, models.ProjectKey{Nonce: "nonce"})
	expectError(t, err, http.StatusNotFound, "Bot key not found for bot in project with ID '"+botID+"'. Failed to set bot state to active.")
	unchanged, err := fake.FindByID(ctx, botID)
	require.NoError(t, err)
	require.Equal(t, bot.Record(), unchanged.Record())
	require.Equal(t, []service.Action{service.Edit, service.Edit, service.Edit, service.Edit}, a.actions)

	key := models.ProjectKey{Ciphertext: "ciphertext", Nonce: "nonce"}
	activated, err := svc.SetBotActiveState(ctx, actor, botID, true, key)
	require.NoError(t, err)
	require.True(t, activated.HasActiveKey())
	require.Equal(t, key.Ciphertext, *activated.Record().Ciphertext)
	require.Equal(t, key.Nonce, *activated.Record().Nonce)
	require.Equal(t, actor.ActorID, *activated.Record().SenderID)
	deactivated, err := svc.SetBotActiveState(ctx, &auth.Identity{ActorID: uuid.New()}, botID, false, models.ProjectKey{})
	require.NoError(t, err)
	require.False(t, deactivated.Record().Active)
	require.Nil(t, deactivated.Record().Ciphertext)
	require.Nil(t, deactivated.Record().Nonce)
	require.Equal(t, actor.ActorID, *deactivated.Record().SenderID)
}

func TestGetBotKey_V3BridgeAndLegacyRecovery(t *testing.T) {
	const projectID = "project"
	ctx := t.Context()
	fake, p, keys := projectbottest.NewFakeStore(), &projects{}, &memberKeys{}
	svc, cipher := newService(t, fake, p, &access{}, keys)
	_, err := svc.GetBotKey(ctx, projectID, false)
	expectError(t, err, http.StatusNotFound, "Project with ID 'project' not found during bot lookup. Are you sure you are using the correct project ID?")
	p.current = projectmodels.Restore(projectmodels.Record{ID: projectID, Version: 3})
	bridge, err := svc.GetBotKey(ctx, projectID, false)
	require.NoError(t, err)
	require.True(t, bridge.UseSecretV2Bridge)
	_, err = svc.GetBotKey(ctx, projectID, true)
	expectError(t, err, http.StatusNotFound, "Project bot not found for project with ID 'project'. Please ask an administrator to log-in to the Infisical Console.")
	keys.key = &service.MemberKey{}
	_, err = svc.GetBotKey(ctx, projectID, true)
	expectError(t, err, http.StatusNotFound, "Project bot not found for project with ID 'project'. Please ask an administrator to log-in to the Infisical Console and upgrade the project.")
	empty, err := fake.FindByProject(ctx, projectID)
	require.NoError(t, err)
	require.Nil(t, empty)

	member, err := asymmetric.GenerateKeyPair()
	require.NoError(t, err)
	sealed, err := cipher.Encrypt(member.PrivateKey)
	require.NoError(t, err)
	sender, err := asymmetric.GenerateKeyPair()
	require.NoError(t, err)
	const workspaceKey = "workspace key fixture"
	projectKey, err := asymmetric.Encrypt(workspaceKey, member.PublicKey, sender.PrivateKey)
	require.NoError(t, err)
	memberID := uuid.New()
	fake.SetSenderPublicKey(memberID, member.PublicKey)
	keys.key = &service.MemberKey{
		UserID: memberID, PrivateKey: symmetric.Encrypted{Ciphertext: sealed.Ciphertext, IV: sealed.IV, Tag: sealed.Tag},
		Encoding: sealed.Encoding, ProjectKey: models.ProjectKey{Ciphertext: projectKey.Ciphertext, Nonce: projectKey.Nonce},
		SenderPublicKey: sender.PublicKey,
	}
	recovered, err := svc.GetBotKey(ctx, projectID, true)
	require.NoError(t, err)
	require.Equal(t, workspaceKey, recovered.Key)
	bot, err := fake.FindByProject(ctx, projectID)
	require.NoError(t, err)
	require.Equal(t, models.GhostName, bot.Record().Name)
	require.Equal(t, recovered.BotID, bot.ID())
	keys.key = nil
	reopened, err := svc.GetBotKey(ctx, projectID, true)
	require.NoError(t, err)
	require.Equal(t, recovered, reopened)
}

func expectError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, status, refusal.Status)
	require.Equal(t, message, refusal.Message)
}
