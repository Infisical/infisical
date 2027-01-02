package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	connstest "github.com/infisical/api/internal/domain/platform/appconnproviders/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type projectCreateFixture struct {
	scopeFixture
	projectType string
	denied      error
	calls       []string
}

func (f *projectCreateFixture) ProjectType(_ context.Context, id string) (string, error) {
	f.calls = append(f.calls, "project-type:"+id)
	return f.projectType, nil
}
func (f *projectCreateFixture) ScopeAbility(_ context.Context, _ *auth.Identity, id string) (service.ConnectionAbility, error) {
	f.calls = append(f.calls, "permission:"+id)
	return f, nil
}
func (f *projectCreateFixture) Assert(action, subject string, _ map[string]any) error {
	f.calls = append(f.calls, action+":"+subject)
	return f.denied
}
func (f *projectCreateFixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.NoResourceLimits()
}
func (f *projectCreateFixture) ValidateCredentials(context.Context, models.App, string, map[string]json.RawMessage) ([]byte, error) {
	f.calls = append(f.calls, "validate")
	return []byte("{}"), nil
}
func (f *projectCreateFixture) Encrypt(_ context.Context, _ uuid.UUID, id *string, plain []byte) ([]byte, error) {
	f.calls = append(f.calls, "encrypt:"+*id)
	return append([]byte("encrypted:"), plain...), nil
}
func (f *projectCreateFixture) Decrypt(_ context.Context, _ uuid.UUID, id *string, encrypted []byte) ([]byte, error) {
	f.calls = append(f.calls, "decrypt:"+*id)
	return encrypted[len("encrypted:"):], nil
}

func TestCreateProjectConnection(t *testing.T) {
	projectID := uuid.NewString()
	for _, tc := range []struct {
		name, projectType, errorText string
		denied                       error
	}{
		{name: "permitted", projectType: "secret-manager"},
		{name: "permission denied", projectType: "secret-manager", denied: errutil.Forbidden("not allowed"), errorText: "not allowed"},
		{name: "disallowed project type", projectType: "agent-vault", errorText: "Connections can't be used in this project. It supports: AWS."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &projectCreateFixture{projectType: tc.projectType, denied: tc.denied}
			mem := connstest.NewFakeStore()
			s := service.NewCRUD(&service.CRUDDeps{Store: mem, Permission: f, Projects: f, Cipher: f, Validator: f, Limits: f})
			actor := &auth.Identity{OrgID: uuid.New()}
			view, err := s.Create(t.Context(), actor, service.Create{App: models.AppOpenAI, Name: "example", Method: "api-key", ProjectID: projectID})
			calls := []string{"permission:", "project-type:" + projectID, "permission:" + projectID, "create-app-connections:app-connections"}
			rows, listErr := mem.List(t.Context(), models.AppOpenAI, actor.OrgID, projectID, false)
			require.NoError(t, listErr)
			if tc.errorText != "" {
				require.ErrorContains(t, err, tc.errorText)
				require.Empty(t, rows)
				require.Equal(t, calls, f.calls)
				return
			}
			require.NoError(t, err)
			require.Equal(t, &projectID, view.Record.ProjectID)
			require.Len(t, rows, 1)
			require.Equal(t, []byte("encrypted:{}"), rows[0].EncryptedCredentials())
			require.Equal(t, append(calls, "validate", "encrypt:"+projectID, "decrypt:"+projectID), f.calls)
		})
	}
}
