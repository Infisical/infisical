package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/project"
)

var updateRules = []gocasl.Rule[project.SecretSubject]{
	{Action: project.SecretActionCreate}, {Action: project.SecretActionDescribeSecret},
	{Action: project.SecretActionReadValue}, {Action: project.SecretActionEdit},
}

func strPtr(s string) *string { return &s }

func updateInput(typ models.Type) *service.UpdateInput {
	return &service.UpdateInput{ProjectID: "p1", Environment: "dev", SecretPath: "/", SecretName: "API_KEY", Type: typ}
}

func TestUpdate_SharedValueCommentAndTags(t *testing.T) {
	h := newCreateHarness(t, false, updateRules...)
	seedShared(t, h)
	in := updateInput(models.TypeShared)
	in.SecretValue = strPtr("rotated")
	in.TagIDs = []uuid.UUID{h.tagID}
	days := 3
	in.ReminderRepeatDays = &days

	updated, err := h.svc.Update(context.Background(), h.user, in)
	require.NoError(t, err)
	rec := updated.Secret
	assert.Equal(t, 2, rec.Version)
	assert.Equal(t, "enc:rotated", string(rec.EncryptedValue))
	assert.Equal(t, "enc:note", string(rec.EncryptedComment), "comment untouched when absent")
	assert.Equal(t, "p:rotated", *rec.ValueBlindIndex)
	assert.Equal(t, "o:rotated", *rec.OrgValueBlindIndex)
	assert.Equal(t, []uuid.UUID{h.tagID}, rec.TagIDs)
	assert.Equal(t, "rotated", updated.Value)
	assert.Equal(t, "", updated.Comment, "response echoes the request, which sent no comment")
	last := h.effects.changes[len(h.effects.changes)-1]
	assert.Equal(t, service.ChangeUpdated, last.Kind)
	require.NotNil(t, last.Reminder)
	assert.Equal(t, 3, last.Reminder.RepeatDays)
}

func TestUpdate_EmptyCommentClearsIt(t *testing.T) {
	h := newCreateHarness(t, false, updateRules...)
	seedShared(t, h)
	in := updateInput(models.TypeShared)
	in.SecretComment = strPtr("")

	updated, err := h.svc.Update(context.Background(), h.user, in)
	require.NoError(t, err)
	assert.Nil(t, updated.Secret.EncryptedComment)
	assert.Equal(t, "enc:secret", string(updated.Secret.EncryptedValue))
}

func TestUpdate_PersonalOverride(t *testing.T) {
	h := newCreateHarness(t, false, updateRules...)
	seedShared(t, h)
	_, err := h.svc.Create(context.Background(), h.user, h.input("API_KEY", models.TypePersonal))
	require.NoError(t, err)
	in := updateInput(models.TypePersonal)
	in.SecretValue = strPtr("mine")

	_, err = h.svc.Update(context.Background(), h.user, in)
	require.NoError(t, err)
	uid := h.user.ActorID
	assert.Equal(t, "enc:mine", string(h.find(t, "API_KEY", models.TypePersonal, &uid).Record().EncryptedValue))
	assert.Equal(t, "enc:secret", string(h.find(t, "API_KEY", models.TypeShared, nil).Record().EncryptedValue))
}

func TestUpdate_Rejections(t *testing.T) {
	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}
	cases := []struct {
		name    string
		actor   *auth.Identity
		mutate  func(t *testing.T, h *createHarness, in *service.UpdateInput)
		rules   []gocasl.ActionFor[project.SecretSubject]
		status  int
		message string
	}{
		{name: "empty new name", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.NewSecretName = strPtr("") },
			status: http.StatusBadRequest, message: "New secret name cannot be empty"},
		{name: "missing folder", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.Environment = "prod" },
			status: http.StatusNotFound, message: "Folder with path '/' in environment with slug 'prod' not found"},
		{name: "personal by identity", actor: identity, mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.Type = models.TypePersonal },
			status: http.StatusBadRequest, message: "Must be user to create personal secret"},
		{name: "personal rename", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) {
			in.Type = models.TypePersonal
			in.NewSecretName = strPtr("OTHER")
		}, status: http.StatusBadRequest, message: "Personal secret cannot change the key name"},
		{name: "personal missing", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.Type = models.TypePersonal },
			status: http.StatusNotFound, message: "Personal secret with name API_KEY not found"},
		{name: "shared missing", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.SecretName = "NOPE" },
			status: http.StatusNotFound, message: "Secret with name NOPE not found"},
		{name: "honey token value", mutate: func(t *testing.T, h *createHarness, in *service.UpdateInput) {
			h.honey[h.find(t, "API_KEY", models.TypeShared, nil).Record().ID] = true
		}, status: http.StatusBadRequest, message: "Cannot update honey token secret name or value"},
		{name: "unknown tag", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.TagIDs = []uuid.UUID{uuid.New()} },
			status: http.StatusNotFound, message: "Tag not found. Found "},
		{name: "no edit permission", rules: []gocasl.ActionFor[project.SecretSubject]{project.SecretActionDescribeSecret},
			status: http.StatusForbidden},
		{name: "new name taken", mutate: func(t *testing.T, h *createHarness, in *service.UpdateInput) {
			_, err := h.svc.Create(context.Background(), h.user, h.input("OTHER", models.TypeShared))
			require.NoError(t, err)
			in.NewSecretName = strPtr("OTHER")
		}, status: http.StatusBadRequest, message: "Secret with the new name already exists"},
		{name: "shared rename not ported", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.NewSecretName = strPtr("RENAMED") },
			status: http.StatusNotImplemented},
		{name: "metadata not ported", mutate: func(_ *testing.T, _ *createHarness, in *service.UpdateInput) { in.HasMetadata = true },
			status: http.StatusNotImplemented},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCreateHarness(t, false, updateRules...)
			seedShared(t, h)
			in := updateInput(models.TypeShared)
			in.SecretValue = strPtr("changed")
			actor := h.user
			if tc.actor != nil {
				actor = tc.actor
			}
			if tc.mutate != nil {
				tc.mutate(t, h, in)
			}
			svc := h.svc
			if tc.rules != nil {
				svc = h.withRules(t, tc.rules...)
			}
			before := h.find(t, "API_KEY", models.TypeShared, nil).Record()
			effects := len(h.effects.changes)

			_, err := svc.Update(context.Background(), actor, in)
			requireStatus(t, err, tc.status)
			if tc.message != "" {
				assert.Contains(t, err.Error(), tc.message)
			}
			assert.Equal(t, before, h.find(t, "API_KEY", models.TypeShared, nil).Record())
			assert.Len(t, h.effects.changes, effects)
		})
	}
}
