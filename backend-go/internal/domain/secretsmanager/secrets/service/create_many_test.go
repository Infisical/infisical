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
	"github.com/infisical/api/internal/platform/permission/project"
)

func manyInput(items ...service.CreateManyItem) *service.CreateManyInput {
	return &service.CreateManyInput{ProjectID: "p1", Environment: "dev", SecretPath: "/", Secrets: items}
}

func TestCreateMany_DedupesLastWinsAndCreatesAll(t *testing.T) {
	h := newCreateHarness(t, false)
	created, err := h.svc.CreateMany(context.Background(), h.user, manyInput(
		service.CreateManyItem{SecretName: "A", SecretValue: "first", TagIDs: []uuid.UUID{h.tagID}},
		service.CreateManyItem{SecretName: "B", SecretValue: ""},
		service.CreateManyItem{SecretName: "A", SecretValue: "last"},
	))
	require.NoError(t, err)
	require.Len(t, created, 2)
	assert.Equal(t, "A", created[0].Secret.Key)
	assert.Equal(t, "last", created[0].Value)
	assert.Equal(t, "enc:last", string(h.find(t, "A", models.TypeShared, nil).Record().EncryptedValue))
	assert.Nil(t, h.find(t, "B", models.TypeShared, nil).Record().ValueBlindIndex, "empty values get no blind index")
	require.Len(t, h.effects.changes, 1)
	assert.Len(t, h.effects.changes[0].Secrets, 2)
	assert.True(t, h.effects.changes[0].Shared)
}

func TestCreateMany_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		items   []service.CreateManyItem
		env     string
		rules   bool
		status  int
		message string
	}{
		{name: "existing secrets", items: []service.CreateManyItem{{SecretName: "API_KEY"}, {SecretName: "NEW"}},
			status: http.StatusBadRequest, message: "Secret already exists: 'API_KEY' in path '/' of environment 'dev'"},
		{name: "missing folder", env: "prod", items: []service.CreateManyItem{{SecretName: "NEW"}},
			status: http.StatusNotFound, message: "Folder with path '/' in environment with slug 'prod' not found"},
		{name: "unknown tag", items: []service.CreateManyItem{{SecretName: "NEW", TagIDs: []uuid.UUID{uuid.New()}}},
			status: http.StatusNotFound, message: "Tag not found. Found "},
		{name: "no create permission", rules: true, items: []service.CreateManyItem{{SecretName: "NEW"}}, status: http.StatusForbidden},
		{name: "metadata", items: []service.CreateManyItem{{SecretName: "NEW", HasMetadata: true}}, status: http.StatusNotImplemented},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newCreateHarness(t, false)
			seedShared(t, h)
			svc := h.svc
			if tc.rules {
				svc = h.withRules(t, project.SecretActionDescribeSecret)
			}
			in := manyInput(tc.items...)
			if tc.env != "" {
				in.Environment = tc.env
			}
			effects := len(h.effects.changes)
			_, err := svc.CreateMany(context.Background(), h.user, in)
			requireStatus(t, err, tc.status)
			if tc.message != "" {
				assert.Contains(t, err.Error(), tc.message)
			}
			assert.Nil(t, h.find(t, "NEW", models.TypeShared, nil))
			assert.Len(t, h.effects.changes, effects)
		})
	}
}
