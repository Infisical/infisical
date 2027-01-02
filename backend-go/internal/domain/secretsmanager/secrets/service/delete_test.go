package service_test

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
)

var deleteRules = []gocasl.Rule[project.SecretSubject]{
	{Action: project.SecretActionCreate}, {Action: project.SecretActionDescribeSecret},
	{Action: project.SecretActionReadValue}, {Action: project.SecretActionDelete},
}

func seedShared(t *testing.T, h *createHarness) *service.Created {
	t.Helper()
	in := h.input("API_KEY", models.TypeShared)
	in.SecretValue = "secret"
	in.SecretComment = "note"
	created, err := h.svc.Create(context.Background(), h.user, in)
	require.NoError(t, err)
	return created
}

func (h *createHarness) withRules(t *testing.T, actions ...gocasl.ActionFor[project.SecretSubject]) *service.Service {
	t.Helper()
	rules := make([]gocasl.Rule[project.SecretSubject], 0, len(actions))
	for _, a := range actions {
		rules = append(rules, gocasl.Rule[project.SecretSubject]{Action: a})
	}
	return h.build(false, rules)
}

func (h *createHarness) withApproval(t *testing.T) *service.Service {
	t.Helper()
	return h.build(true, deleteRules)
}

func deleteInput(typ models.Type) *service.DeleteInput {
	return &service.DeleteInput{ProjectID: "p1", Environment: "dev", SecretPath: "/", SecretName: "API_KEY", Type: typ}
}

func requireStatus(t *testing.T, err error, status int) {
	t.Helper()
	var appErr *errutil.Error
	require.True(t, errors.As(err, &appErr), "want *errutil.Error, got %v", err)
	assert.Equal(t, status, appErr.Status)
}

func TestDelete_SharedRemovesOverridesAndReturnsPlaintext(t *testing.T) {
	h := newCreateHarness(t, false, deleteRules...)
	created := seedShared(t, h)
	_, err := h.svc.Create(context.Background(), h.user, h.input("API_KEY", models.TypePersonal))
	require.NoError(t, err)

	deleted, err := h.svc.Delete(context.Background(), h.user, deleteInput(models.TypeShared))
	require.NoError(t, err)
	assert.Equal(t, created.Secret.ID, deleted.Secret.ID)
	assert.Equal(t, "secret", deleted.Value)
	assert.Equal(t, "note", deleted.Comment)
	assert.False(t, deleted.ValueHidden)
	assert.Nil(t, h.find(t, "API_KEY", models.TypeShared, nil))
	uid := h.user.ActorID
	assert.Nil(t, h.find(t, "API_KEY", models.TypePersonal, &uid))
	last := h.effects.changes[len(h.effects.changes)-1]
	assert.Equal(t, service.ChangeDeleted, last.Kind)
	assert.True(t, last.Shared)
}

func TestDelete_HidesValueWithoutReadValue(t *testing.T) {
	h := newCreateHarness(t, false, deleteRules...)
	seedShared(t, h)
	h2 := *h
	h2.svc = h.withRules(t, project.SecretActionDescribeSecret, project.SecretActionDelete)

	deleted, err := h2.svc.Delete(context.Background(), h.user, deleteInput(models.TypeShared))
	require.NoError(t, err)
	assert.True(t, deleted.ValueHidden)
	assert.Equal(t, "<hidden-by-infisical>", deleted.Value)
}

func TestDelete_PersonalOverrideKeepsShared(t *testing.T) {
	h := newCreateHarness(t, false, deleteRules...)
	seedShared(t, h)
	_, err := h.svc.Create(context.Background(), h.user, h.input("API_KEY", models.TypePersonal))
	require.NoError(t, err)

	_, err = h.svc.Delete(context.Background(), h.user, deleteInput(models.TypePersonal))
	require.NoError(t, err)
	uid := h.user.ActorID
	assert.Nil(t, h.find(t, "API_KEY", models.TypePersonal, &uid))
	assert.NotNil(t, h.find(t, "API_KEY", models.TypeShared, nil))
	assert.False(t, h.effects.changes[len(h.effects.changes)-1].Shared)
}

func TestDelete_Rejections(t *testing.T) {
	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}
	cases := []struct {
		name    string
		actor   func(h *createHarness) *auth.Identity
		mutate  func(t *testing.T, h *createHarness, in *service.DeleteInput)
		svc     func(t *testing.T, h *createHarness) *service.Service
		status  int
		message string
	}{
		{name: "missing folder", mutate: func(_ *testing.T, _ *createHarness, in *service.DeleteInput) { in.Environment = "prod" },
			status: http.StatusNotFound, message: "Folder with path '/' in environment with slug 'prod' not found"},
		{name: "personal by identity", actor: func(*createHarness) *auth.Identity { return identity },
			mutate: func(_ *testing.T, _ *createHarness, in *service.DeleteInput) { in.Type = models.TypePersonal },
			status: http.StatusBadRequest, message: "Must be user to delete personal secret"},
		{name: "unknown secret", mutate: func(_ *testing.T, _ *createHarness, in *service.DeleteInput) { in.SecretName = "NOPE" },
			status: http.StatusNotFound, message: "Secret not found"},
		{name: "personal without override", mutate: func(_ *testing.T, _ *createHarness, in *service.DeleteInput) { in.Type = models.TypePersonal },
			status: http.StatusNotFound, message: "Secret not found"},
		{name: "honey token", mutate: func(t *testing.T, h *createHarness, _ *service.DeleteInput) {
			h.honey[h.find(t, "API_KEY", models.TypeShared, nil).Record().ID] = true
		}, status: http.StatusBadRequest, message: "Cannot delete honey token secrets"},
		{name: "no delete permission", svc: func(t *testing.T, h *createHarness) *service.Service {
			return h.withRules(t, project.SecretActionDescribeSecret, project.SecretActionReadValue)
		}, status: http.StatusForbidden},
		{name: "approval policy", svc: func(t *testing.T, h *createHarness) *service.Service {
			return h.withApproval(t)
		}, status: http.StatusNotImplemented},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCreateHarness(t, false, deleteRules...)
			seedShared(t, h)
			before := len(h.effects.changes)
			in := deleteInput(models.TypeShared)
			actor := h.user
			if tc.actor != nil {
				actor = tc.actor(h)
			}
			if tc.mutate != nil {
				tc.mutate(t, h, in)
			}
			svc := h.svc
			if tc.svc != nil {
				svc = tc.svc(t, h)
			}

			_, err := svc.Delete(context.Background(), actor, in)
			requireStatus(t, err, tc.status)
			if tc.message != "" {
				assert.Contains(t, err.Error(), tc.message)
			}
			assert.NotNil(t, h.find(t, "API_KEY", models.TypeShared, nil))
			assert.Len(t, h.effects.changes, before)
		})
	}
}
