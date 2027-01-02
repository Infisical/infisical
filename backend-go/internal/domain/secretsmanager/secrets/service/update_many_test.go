package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
)

func updateManyInput(mode service.UpdateMode, items ...service.UpdateManyItem) *service.UpdateManyInput {
	return &service.UpdateManyInput{ProjectID: "p1", Environment: "dev", SecretPath: "/", Mode: mode, Secrets: items}
}

func TestUpdateMany_UpsertUpdatesAndCreates(t *testing.T) {
	h := newCreateHarness(t, false, updateRules...)
	seedShared(t, h)
	effects := len(h.effects.changes)
	out, err := h.svc.UpdateMany(context.Background(), h.user, updateManyInput(service.UpdateModeUpsert,
		service.UpdateManyItem{SecretName: "API_KEY", SecretValue: strPtr("first")},
		service.UpdateManyItem{SecretName: "NEW", SecretValue: strPtr("fresh")},
		service.UpdateManyItem{SecretName: "API_KEY", SecretValue: strPtr("new")},
	))
	require.NoError(t, err)
	require.Len(t, out, 2)
	assert.Equal(t, 2, out[0].Secret.Version)
	assert.Equal(t, "new", out[0].Value, "returns the stored value, last duplicate wins")
	assert.Equal(t, "note", out[0].Comment)
	assert.Equal(t, 1, out[1].Secret.Version)
	assert.Equal(t, "enc:fresh", string(h.find(t, "NEW", models.TypeShared, nil).Record().EncryptedValue))
	require.Len(t, h.effects.changes, effects+1)
	assert.Len(t, h.effects.changes[effects].Secrets, 2)
}

func TestUpdateMany_IgnoreSkipsMissing(t *testing.T) {
	h := newCreateHarness(t, false, updateRules...)
	seedShared(t, h)
	out, err := h.svc.UpdateMany(context.Background(), h.user, updateManyInput(service.UpdateModeIgnore,
		service.UpdateManyItem{SecretName: "NOPE", SecretValue: strPtr("x")},
		service.UpdateManyItem{SecretName: "API_KEY", SecretComment: strPtr("")},
	))
	require.NoError(t, err)
	require.Len(t, out, 1)
	assert.Nil(t, h.find(t, "NOPE", models.TypeShared, nil))
	assert.Nil(t, h.find(t, "API_KEY", models.TypeShared, nil).Record().EncryptedComment)
}

func TestUpdateMany_HoneyTokenKeepsValueSilently(t *testing.T) {
	h := newCreateHarness(t, false, updateRules...)
	seedShared(t, h)
	h.honey[h.find(t, "API_KEY", models.TypeShared, nil).Record().ID] = true
	_, err := h.svc.UpdateMany(context.Background(), h.user, updateManyInput(service.UpdateModeFailOnNotFound,
		service.UpdateManyItem{SecretName: "API_KEY", SecretValue: strPtr("leak"), SecretComment: strPtr("c")},
	))
	require.NoError(t, err)
	rec := h.find(t, "API_KEY", models.TypeShared, nil).Record()
	assert.Equal(t, "enc:secret", string(rec.EncryptedValue))
	assert.Equal(t, "enc:c", string(rec.EncryptedComment))
}

func TestUpdateMany_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		mode    service.UpdateMode
		items   []service.UpdateManyItem
		status  int
		message string
	}{
		{name: "missing secret", mode: service.UpdateModeFailOnNotFound,
			items:  []service.UpdateManyItem{{SecretName: "API_KEY", SecretValue: strPtr("x")}, {SecretName: "NOPE"}},
			status: http.StatusNotFound, message: "Secret does not exist: NOPE"},
		{name: "missing folder", mode: service.UpdateModeUpsert,
			items:  []service.UpdateManyItem{{SecretName: "API_KEY", SecretPath: strPtr("/missing")}},
			status: http.StatusNotFound, message: "Folder with path '/missing' in environment 'dev' not found"},
		{name: "unknown tag", mode: service.UpdateModeFailOnNotFound,
			items:  []service.UpdateManyItem{{SecretName: "API_KEY", TagIDs: []uuid.UUID{uuid.New()}}},
			status: http.StatusNotFound, message: "Tag not found"},
		{name: "rename taken", mode: service.UpdateModeUpsert,
			items:  []service.UpdateManyItem{{SecretName: "API_KEY", NewSecretName: strPtr("OTHER")}},
			status: http.StatusBadRequest, message: "Secret with new name already exists: OTHER"},
		{name: "rename not ported", mode: service.UpdateModeFailOnNotFound,
			items:  []service.UpdateManyItem{{SecretName: "API_KEY", NewSecretName: strPtr("RENAMED")}},
			status: http.StatusNotImplemented},
		{name: "metadata", mode: service.UpdateModeFailOnNotFound,
			items:  []service.UpdateManyItem{{SecretName: "API_KEY", HasMetadata: true}},
			status: http.StatusNotImplemented},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCreateHarness(t, false, updateRules...)
			seedShared(t, h)
			_, err := h.svc.Create(context.Background(), h.user, h.input("OTHER", models.TypeShared))
			require.NoError(t, err)
			before := h.find(t, "API_KEY", models.TypeShared, nil).Record()
			effects := len(h.effects.changes)

			_, err = h.svc.UpdateMany(context.Background(), h.user, updateManyInput(tc.mode, tc.items...))
			requireStatus(t, err, tc.status)
			if tc.message != "" {
				assert.Contains(t, err.Error(), tc.message)
			}
			assert.Equal(t, before, h.find(t, "API_KEY", models.TypeShared, nil).Record())
			assert.Len(t, h.effects.changes, effects)
		})
	}
}
