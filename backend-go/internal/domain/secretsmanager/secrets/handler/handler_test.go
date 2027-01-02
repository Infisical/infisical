package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/handler"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const projectID = "3f1c7c1e-5a55-4b0e-9d0b-6f2f0f6f7a11"

type fakeSecrets struct {
	byID         *service.SecretByID
	deleteManyIn *service.DeleteManyInput
	deletedMany  []service.Deleted
	updateManyIn *service.UpdateManyInput
	updatedMany  []service.UpdatedMany
	manyIn       *service.CreateManyInput
	many         []service.Created
	updateIn     *service.UpdateInput
	updated      *service.Updated
	deleteIn     *service.DeleteInput
	deleted      *service.Deleted
	listIn       *service.ListInput
	getIn        *service.GetInput
	err          error
	secret       *service.ProcessedSecret
	createIn     *service.CreateInput
}

func (f *fakeSecrets) Update(_ context.Context, _ *auth.Identity, in *service.UpdateInput) (*service.Updated, error) {
	f.updateIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.updated, nil
}

func (f *fakeSecrets) CreateMany(_ context.Context, _ *auth.Identity, in *service.CreateManyInput) ([]service.Created, error) {
	f.manyIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.many, nil
}

func (f *fakeSecrets) UpdateMany(_ context.Context, _ *auth.Identity, in *service.UpdateManyInput) ([]service.UpdatedMany, error) {
	f.updateManyIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.updatedMany, nil
}

func (f *fakeSecrets) DeleteMany(_ context.Context, _ *auth.Identity, in *service.DeleteManyInput) ([]service.Deleted, error) {
	f.deleteManyIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.deletedMany, nil
}

func (f *fakeSecrets) GetByID(_ context.Context, _ *auth.Identity, _ uuid.UUID, _ bool) (*service.SecretByID, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.byID, nil
}

func (f *fakeSecrets) Delete(_ context.Context, _ *auth.Identity, in *service.DeleteInput) (*service.Deleted, error) {
	f.deleteIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.deleted, nil
}

func (f *fakeSecrets) Create(_ context.Context, _ *auth.Identity, in *service.CreateInput) (*service.Created, error) {
	f.createIn = in
	if f.err != nil {
		return nil, f.err
	}
	at := time.Date(2025, 1, 2, 3, 4, 5, 0, time.UTC)
	return &service.Created{
		Secret: models.Record{
			ID: uuid.MustParse("22222222-2222-2222-2222-222222222222"), Version: 1, Type: in.Type, Key: strings.TrimSpace(in.SecretName),
			CreatedAt: at, UpdatedAt: at,
		},
		Value: in.SecretValue, Comment: in.SecretComment, Environment: in.Environment, SecretPath: in.SecretPath,
		Tags: []service.Tag{{ID: uuid.New(), Slug: "prod"}},
	}, nil
}

func (f *fakeSecrets) List(_ context.Context, _ *auth.Identity, in *service.ListInput) (*service.ListSecretsResult, error) {
	f.listIn = in
	if f.err != nil {
		return nil, f.err
	}
	return &service.ListSecretsResult{DirectSecrets: []service.ProcessedSecret{*f.secret}}, nil
}

func (f *fakeSecrets) GetByName(_ context.Context, _ *auth.Identity, in *service.GetInput) (*service.ProcessedSecret, error) {
	f.getIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.secret, nil
}

type fakeProjects struct{}

func (fakeProjects) ResolveProjectID(_ context.Context, _ uuid.UUID, id, slug *string) (string, error) {
	if id != nil && *id != "" {
		return *id, nil
	}
	if slug != nil && *slug == "my-project" {
		return projectID, nil
	}
	return "", errutil.BadRequest("You must provide projectSlug or workspaceId")
}

type auditEntry struct {
	projectID string
	kind      audit.EventType
	metadata  map[string]any
}

type fakeRecorder struct{ entries []auditEntry }

func (f *fakeRecorder) Audit(_ context.Context, _ *auth.Identity, projectID string, kind audit.EventType, metadata map[string]any) {
	f.entries = append(f.entries, auditEntry{projectID, kind, metadata})
}

type harness struct {
	mux      *chi.Mux
	secrets  *fakeSecrets
	recorder *fakeRecorder
}

var testBatchMax = 2

func newHarness(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	created := time.Date(2025, 1, 2, 3, 4, 5, 6_000_000, time.UTC)
	secret := &service.ProcessedSecret{
		Secret: &service.Secret{
			ID: uuid.MustParse("11111111-1111-1111-1111-111111111111"), Key: "DB_URL", Type: "shared", Version: 3,
			CreatedAt: created, UpdatedAt: created,
		},
		Environment: "dev", SecretPath: "/app", Value: "postgres://", Comment: "primary",
	}
	h := &harness{mux: chi.NewRouter(), secrets: &fakeSecrets{secret: secret}, recorder: &fakeRecorder{}}
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	ew := httpx.NewErrorWriter(logger)
	r := route.NewRouter(h.mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	hd := handler.New(h.secrets, fakeProjects{}, h.recorder, &testBatchMax)
	r.Route("/api/v4/secrets", hd.RegisterV4)
	r.Route("/api/v3/secrets", hd.RegisterV3)
	return h
}

func (h *harness) get(t *testing.T, method, path string) (int, map[string]any) {
	t.Helper()
	return h.send(t, method, path, "")
}

func (h *harness) send(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestListV4_DefaultsAndWireShape(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets?projectId="+projectID+"&environment=dev&secretPath=/app/")
	require.Equal(t, http.StatusOK, status, out)

	in := h.secrets.listIn
	assert.Equal(t, "/app", in.SecretPath)
	assert.True(t, in.ViewSecretValue)
	assert.True(t, in.ExpandSecretReferences)
	assert.True(t, in.IncludeImports)
	assert.False(t, in.Recursive)
	assert.Equal(t, service.PersonalOverridesNeverInclude, in.PersonalOverrides)

	secrets := out["secrets"].([]any)
	require.Len(t, secrets, 1)
	secret := secrets[0].(map[string]any)
	assert.Equal(t, "DB_URL", secret["secretKey"])
	assert.Equal(t, secret["id"], secret["_id"])
	assert.Equal(t, projectID, secret["workspace"])
	assert.Equal(t, "2025-01-02T03:04:05.006Z", secret["createdAt"])
	assert.Equal(t, false, secret["secretValueHidden"])
	assert.Equal(t, []any{}, out["imports"])

	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeGetSecrets, h.recorder.entries[0].kind)
	assert.Equal(t, 1, h.recorder.entries[0].metadata["numberOfSecrets"])
}

func TestListV4_PersonalOverridesAndFilters(t *testing.T) {
	h := newHarness(t)
	status, _ := h.get(t, http.MethodGet, "/api/v4/secrets?projectId="+projectID+
		"&environment=dev&includePersonalOverrides=true&includeImports=false&tagSlugs=a,%20b&metadataFilter=key=team,value=core|key=x")
	require.Equal(t, http.StatusOK, status)
	in := h.secrets.listIn
	assert.Equal(t, service.PersonalOverridesPriority, in.PersonalOverrides)
	assert.False(t, in.IncludeImports)
	assert.Equal(t, []string{"a", "b"}, in.TagSlugs)
	assert.Equal(t, []service.MetadataFilter{{Key: "team", Value: "core"}}, in.MetadataFilter)
}

func TestListV3_DefaultsAndProjectSlug(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v3/secrets/raw?workspaceSlug=my-project&environment=dev")
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.listIn
	assert.Equal(t, projectID, in.ProjectID)
	assert.False(t, in.ExpandSecretReferences)
	assert.False(t, in.IncludeImports)
	assert.Equal(t, service.PersonalOverridesIncludeAll, in.PersonalOverrides)
	assert.Equal(t, []any{}, out["imports"])
}

func TestListV3_RejectsMissingEnvironment(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v3/secrets/raw?workspaceId="+projectID)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "Missing project id or environment", out["message"])
	assert.Nil(t, h.secrets.listIn)
	assert.Empty(t, h.recorder.entries)
}

func TestGetV4_AuditsAndReturnsSecret(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets/DB_URL?projectId="+projectID+"&environment=dev")
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, "DB_URL", h.secrets.getIn.SecretName)
	assert.Equal(t, "shared", h.secrets.getIn.Type)
	assert.True(t, h.secrets.getIn.IncludeImports)
	assert.Equal(t, "postgres://", out["secret"].(map[string]any)["secretValue"])
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeGetSecret, h.recorder.entries[0].kind)
}

func TestGet_ServiceErrorIsNotAudited(t *testing.T) {
	h := newHarness(t)
	h.secrets.err = errutil.Forbidden("Permission denied to access this secret")
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets/DB_URL?projectId="+projectID+"&environment=dev")
	assert.Equal(t, http.StatusForbidden, status)
	assert.Equal(t, "Permission denied to access this secret", out["message"])
	assert.Empty(t, h.recorder.entries)
}

func TestUnportedRoutesAnswer501(t *testing.T) {
	h := newHarness(t)
	for _, tc := range []struct{ method, path string }{
		{http.MethodDelete, "/api/v3/secrets/batch"},
		{http.MethodPost, "/api/v3/secrets/batch"},
	} {
		status, out := h.get(t, tc.method, tc.path)
		assert.Equal(t, http.StatusNotImplemented, status, tc.path)
		assert.Equal(t, "NotImplemented", out["error"], tc.path)
	}
}

func TestCreateV4_TransformsBodyAndAudits(t *testing.T) {
	h := newHarness(t)
	status, out := h.send(t, http.MethodPost, "/api/v4/secrets/DB_URL",
		`{"projectId":"`+projectID+`","environment":"dev","secretPath":"/app/","secretValue":"  v \n","secretComment":" c "}`)
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.createIn
	assert.Equal(t, "/app", in.SecretPath)
	assert.Equal(t, "v\n", in.SecretValue)
	assert.Equal(t, "c", in.SecretComment)
	assert.Equal(t, models.TypeShared, in.Type)
	secret := out["secret"].(map[string]any)
	assert.Equal(t, "22222222-2222-2222-2222-222222222222", secret["_id"])
	assert.Equal(t, projectID, secret["workspace"])
	assert.Equal(t, "2025-01-02T03:04:05.000Z", secret["createdAt"])
	assert.Contains(t, secret, "secretReminderNote")
	assert.NotContains(t, secret, "tags")
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeCreateSecret, h.recorder.entries[0].kind)
	assert.Equal(t, []string{"prod"}, h.recorder.entries[0].metadata["secretTags"])
}

func TestCreateV3_ResolvesProjectSlug(t *testing.T) {
	h := newHarness(t)
	status, out := h.send(t, http.MethodPost, "/api/v3/secrets/raw/DB_URL",
		`{"projectSlug":"my-project","environment":"dev","secretValue":"v","type":"personal"}`)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, projectID, h.secrets.createIn.ProjectID)
	assert.Equal(t, models.TypePersonal, h.secrets.createIn.Type)
	assert.Equal(t, "/", h.secrets.createIn.SecretPath)
}

func TestCreate_RejectsInvalidBodyWithoutCallingService(t *testing.T) {
	h := newHarness(t)
	for name, body := range map[string]string{
		"long reminder note": `{"projectId":"p","environment":"dev","secretValue":"v","secretReminderNote":"` + strings.Repeat("n", 1025) + `"}`,
		"long comment":       `{"projectId":"p","environment":"dev","secretValue":"v","secretComment":"` + strings.Repeat("c", 10001) + `"}`,
		"bad type":           `{"projectId":"p","environment":"dev","secretValue":"v","type":"other"}`,
		"missing project":    `{"environment":"dev","secretValue":"v"}`,
	} {
		status, out := h.send(t, http.MethodPost, "/api/v4/secrets/DB_URL", body)
		assert.Equal(t, http.StatusUnprocessableEntity, status, name, out)
		assert.Nil(t, h.secrets.createIn, name)
		assert.Empty(t, h.recorder.entries, name)
	}
}

func TestDeleteV4_ReturnsHiddenFlagAndAudits(t *testing.T) {
	h := newHarness(t)
	id := uuid.MustParse("33333333-3333-3333-3333-333333333333")
	h.secrets.deleted = &service.Deleted{
		Secret: models.Record{ID: id, Version: 4, Type: models.TypeShared, Key: "DB_URL"}, Value: "<hidden-by-infisical>", ValueHidden: true,
	}
	status, out := h.send(t, http.MethodDelete, "/api/v4/secrets/DB_URL", `{"projectId":"`+projectID+`","environment":"dev"}`)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, &service.DeleteInput{ProjectID: projectID, Environment: "dev", SecretPath: "/", SecretName: "DB_URL", Type: models.TypeShared}, h.secrets.deleteIn)
	secret := out["secret"].(map[string]any)
	assert.Equal(t, true, secret["secretValueHidden"])
	assert.Equal(t, "<hidden-by-infisical>", secret["secretValue"])
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeDeleteSecret, h.recorder.entries[0].kind)
	assert.Equal(t, 4, h.recorder.entries[0].metadata["secretVersion"])
}

func TestDelete_ServiceErrorLeavesNoAudit(t *testing.T) {
	h := newHarness(t)
	h.secrets.err = errutil.NotFound("Secret not found")
	status, _ := h.send(t, http.MethodDelete, "/api/v3/secrets/raw/DB_URL", `{"workspaceId":"`+projectID+`","environment":"dev","type":"personal"}`)
	assert.Equal(t, http.StatusNotFound, status)
	assert.Equal(t, models.TypePersonal, h.secrets.deleteIn.Type)
	assert.Empty(t, h.recorder.entries)
}

func TestUpdateV4_PassesOnlyProvidedFields(t *testing.T) {
	h := newHarness(t)
	id := uuid.MustParse("44444444-4444-4444-4444-444444444444")
	h.secrets.updated = &service.Updated{Secret: models.Record{ID: id, Version: 2, Type: models.TypeShared, Key: "DB_URL"}, Value: "v\n"}
	status, out := h.send(t, http.MethodPatch, "/api/v4/secrets/DB_URL",
		`{"projectId":"`+projectID+`","environment":"dev","secretValue":" v \n","secretComment":"","tagIds":[]}`)
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.updateIn
	require.NotNil(t, in.SecretValue)
	assert.Equal(t, "v\n", *in.SecretValue)
	require.NotNil(t, in.SecretComment)
	assert.Equal(t, "", *in.SecretComment)
	assert.NotNil(t, in.TagIDs)
	assert.Nil(t, in.NewSecretName)
	assert.Nil(t, in.SkipMultilineEncoding)
	assert.Equal(t, false, out["secret"].(map[string]any)["secretValueHidden"])
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeUpdateSecret, h.recorder.entries[0].kind)
}

func TestUpdate_RejectsInvalidNewNameWithoutCallingService(t *testing.T) {
	h := newHarness(t)
	status, _ := h.send(t, http.MethodPatch, "/api/v3/secrets/raw/DB_URL",
		`{"workspaceId":"`+projectID+`","environment":"dev","newSecretName":"a/b"}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Nil(t, h.secrets.updateIn)
	assert.Empty(t, h.recorder.entries)
}

func TestCreateManyV4_TransformsItemsAndAudits(t *testing.T) {
	h := newHarness(t)
	id := uuid.MustParse("55555555-5555-5555-5555-555555555555")
	h.secrets.many = []service.Created{{Secret: models.Record{ID: id, Version: 1, Type: models.TypeShared, Key: "A"}, Value: "x"}}
	status, out := h.send(t, http.MethodPost, "/api/v4/secrets/batch",
		`{"projectId":"`+projectID+`","environment":"dev","secretPath":"/app/","secrets":[{"secretKey":" A ","secretValue":" x ","secretComment":" c "}]}`)
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.manyIn
	assert.Equal(t, "/app", in.SecretPath)
	require.Len(t, in.Secrets, 1)
	assert.Equal(t, service.CreateManyItem{SecretName: "A", SecretValue: "x", SecretComment: "c"}, in.Secrets[0])
	assert.Len(t, out["secrets"], 1)
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeCreateSecrets, h.recorder.entries[0].kind)
}

func TestCreateMany_BatchSizeLimits(t *testing.T) {
	for _, body := range []string{
		`{"workspaceId":"` + projectID + `","environment":"dev","secrets":[]}`,
		`{"workspaceId":"` + projectID + `","environment":"dev","secrets":[{"secretKey":"A"},{"secretKey":"B"},{"secretKey":"C"}]}`,
	} {
		h := newHarness(t)
		status, _ := h.send(t, http.MethodPost, "/api/v3/secrets/batch/raw", body)
		assert.Equal(t, http.StatusUnprocessableEntity, status)
		assert.Nil(t, h.secrets.manyIn)
		assert.Empty(t, h.recorder.entries)
	}
}

func TestUpdateManyV4_SortsKeysAndSplitsAudits(t *testing.T) {
	h := newHarness(t)
	h.secrets.updatedMany = []service.UpdatedMany{
		{Secret: models.Record{ID: uuid.New(), Version: 2, Type: models.TypeShared, Key: "A"}, SecretPath: "/", Value: "a"},
		{Secret: models.Record{ID: uuid.New(), Version: 1, Type: models.TypeShared, Key: "B"}, SecretPath: "/", Value: "b"},
	}
	status, out := h.send(t, http.MethodPatch, "/api/v4/secrets/batch",
		`{"projectId":"`+projectID+`","environment":"dev","mode":"upsert","secrets":[{"secretKey":"B","secretValue":"b"},{"secretKey":"A","secretPath":"/x/"}]}`)
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.updateManyIn
	assert.Equal(t, service.UpdateModeUpsert, in.Mode)
	require.Len(t, in.Secrets, 2)
	assert.Equal(t, "A", in.Secrets[0].SecretName)
	assert.Equal(t, "/x", *in.Secrets[0].SecretPath)
	assert.Nil(t, in.Secrets[0].SecretValue)
	assert.Len(t, out["secrets"], 2)
	require.Len(t, h.recorder.entries, 2)
	assert.Equal(t, audit.EventTypeUpdateSecrets, h.recorder.entries[0].kind)
	assert.Equal(t, audit.EventTypeCreateSecrets, h.recorder.entries[1].kind)
}

func TestUpdateMany_RejectsBadModeWithoutCallingService(t *testing.T) {
	h := newHarness(t)
	status, _ := h.send(t, http.MethodPatch, "/api/v3/secrets/batch/raw",
		`{"workspaceId":"`+projectID+`","environment":"dev","mode":"merge","secrets":[{"secretKey":"A"}]}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Nil(t, h.secrets.updateManyIn)
	assert.Empty(t, h.recorder.entries)
}

func TestDeleteManyV4_SortsKeysAndAudits(t *testing.T) {
	h := newHarness(t)
	h.secrets.deletedMany = []service.Deleted{{Secret: models.Record{ID: uuid.New(), Version: 3, Type: models.TypeShared, Key: "A"}, Value: "a"}}
	status, out := h.send(t, http.MethodDelete, "/api/v4/secrets/batch",
		`{"projectId":"`+projectID+`","environment":"dev","secrets":[{"secretKey":"B"},{"secretKey":"A","type":"personal"}]}`)
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.deleteManyIn
	require.Len(t, in.Secrets, 2)
	assert.Equal(t, service.DeleteManyItem{SecretName: "A", Type: models.TypePersonal}, in.Secrets[0])
	assert.Equal(t, models.TypeShared, in.Secrets[1].Type)
	assert.Len(t, out["secrets"], 1)
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeDeleteSecrets, h.recorder.entries[0].kind)
}

func TestDeleteMany_EmptyBatchRejected(t *testing.T) {
	h := newHarness(t)
	status, _ := h.send(t, http.MethodDelete, "/api/v3/secrets/batch/raw", `{"workspaceId":"`+projectID+`","environment":"dev","secrets":[]}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Nil(t, h.secrets.deleteManyIn)
	assert.Empty(t, h.recorder.entries)
}

func TestGetByID_ReturnsSecretWithoutAudit(t *testing.T) {
	h := newHarness(t)
	h.secrets.byID = &service.SecretByID{ProjectID: projectID, ProcessedSecret: *h.secrets.secret}
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets/id/11111111-1111-1111-1111-111111111111")
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, "DB_URL", out["secret"].(map[string]any)["secretKey"])
	assert.Empty(t, h.recorder.entries)
}

func TestGetByID_MalformedIDIsNotFound(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v3/secrets/raw/id/not-a-uuid")
	assert.Equal(t, http.StatusNotFound, status, out)
}
