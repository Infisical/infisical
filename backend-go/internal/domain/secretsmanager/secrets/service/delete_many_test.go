package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
)

func deleteManyInput(items ...service.DeleteManyItem) *service.DeleteManyInput {
	return &service.DeleteManyInput{ProjectID: "p1", Environment: "dev", SecretPath: "/", Secrets: items}
}

func TestDeleteMany_DeletesSharedSecrets(t *testing.T) {
	h := newCreateHarness(t, false, deleteRules...)
	seedShared(t, h)
	_, err := h.svc.Create(context.Background(), h.user, h.input("OTHER", models.TypeShared))
	require.NoError(t, err)
	effects := len(h.effects.changes)

	out, err := h.svc.DeleteMany(context.Background(), h.user, deleteManyInput(
		service.DeleteManyItem{SecretName: "API_KEY", Type: models.TypeShared},
		service.DeleteManyItem{SecretName: "OTHER", Type: models.TypeShared},
	))
	require.NoError(t, err)
	require.Len(t, out, 2)
	assert.Equal(t, "secret", out[0].Value)
	assert.Nil(t, h.find(t, "API_KEY", models.TypeShared, nil))
	assert.Nil(t, h.find(t, "OTHER", models.TypeShared, nil))
	require.Len(t, h.effects.changes, effects+1)
	assert.Equal(t, service.ChangeDeleted, h.effects.changes[effects].Kind)
}

func TestDeleteMany_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		items   []service.DeleteManyItem
		honey   bool
		status  int
		message string
	}{
		{name: "missing", items: []service.DeleteManyItem{{SecretName: "API_KEY", Type: models.TypeShared}, {SecretName: "NOPE", Type: models.TypeShared}},
			status: http.StatusNotFound, message: "One or more secrets does not exist: NOPE"},
		{name: "repeated", items: []service.DeleteManyItem{{SecretName: "API_KEY", Type: models.TypeShared}, {SecretName: "API_KEY", Type: models.TypeShared}},
			status: http.StatusBadRequest, message: "Each secret can only be deleted once per request: API_KEY"},
		{name: "honey token", honey: true, items: []service.DeleteManyItem{{SecretName: "API_KEY", Type: models.TypeShared}},
			status: http.StatusBadRequest, message: "Cannot delete honey token secrets: API_KEY"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCreateHarness(t, false, deleteRules...)
			seedShared(t, h)
			before := h.find(t, "API_KEY", models.TypeShared, nil).Record()
			if tc.honey {
				h.honey[before.ID] = true
			}
			effects := len(h.effects.changes)
			_, err := h.svc.DeleteMany(context.Background(), h.user, deleteManyInput(tc.items...))
			requireStatus(t, err, tc.status)
			assert.Contains(t, err.Error(), tc.message)
			assert.Equal(t, before, h.find(t, "API_KEY", models.TypeShared, nil).Record())
			assert.Len(t, h.effects.changes, effects)
		})
	}
}
