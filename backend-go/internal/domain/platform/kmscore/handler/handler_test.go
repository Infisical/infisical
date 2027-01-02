package handler_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/kmscore/handler"
	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmscoretest "github.com/infisical/api/internal/domain/platform/kmscore/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// prefixClient stands in for a cloud KMS: it wraps by prefixing the plaintext.
type prefixClient struct {
	prefix []byte
	aws    models.AwsInputs
}

func (c *prefixClient) ValidateConnection(context.Context) error { return nil }
func (c *prefixClient) Encrypt(_ context.Context, plain []byte) ([]byte, error) {
	return append(bytes.Clone(c.prefix), plain...), nil
}
func (c *prefixClient) Decrypt(_ context.Context, blob []byte) ([]byte, error) {
	if !bytes.HasPrefix(blob, c.prefix) {
		return nil, errors.New("wrong key")
	}
	return blob[len(c.prefix):], nil
}
func (c *prefixClient) Close() error { return nil }
func (c *prefixClient) EnsureKey(context.Context) (models.AwsInputs, error) {
	if c.aws.KmsKeyID == nil {
		created := "created-key"
		c.aws.KmsKeyID = &created
	}
	return c.aws, nil
}
func (c *prefixClient) ListKeys(context.Context) ([]string, error) {
	return []string{"projects/p/locations/global/keyRings/r/cryptoKeys/k"}, nil
}
func (c *prefixClient) ValidateUnwrap(context.Context, [][]byte) error { return nil }

type providers struct{}

func (providers) Aws(_ context.Context, inputs models.AwsInputs) (service.AwsClient, error) {
	return &prefixClient{prefix: []byte("aws:"), aws: inputs}, nil
}
func (providers) Gcp(context.Context, models.GcpInputs) (service.GcpClient, error) {
	return &prefixClient{prefix: []byte("gcp:")}, nil
}
func (providers) Azure(context.Context, models.AzureInputs, *uuid.UUID) (service.AzureClient, error) {
	return &prefixClient{prefix: []byte("azure:")}, nil
}

type permission struct{ denied service.KmsAction }

func (p permission) AssertKms(_ context.Context, _ *auth.Identity, _ uuid.UUID, action service.KmsAction) error {
	if action == p.denied {
		return errutil.Forbidden("You are not allowed to %s on kms", action).WithName("PermissionDenied")
	}
	return nil
}

type plan struct{ unlicensed bool }

func (p plan) HasExternalKms(context.Context, uuid.UUID) (bool, error) { return !p.unlicensed, nil }
func (plan) MaxExternalKmsPerOrg(context.Context, uuid.UUID) (*int, error) {
	return nil, nil //nolint:nilnil // no limit
}

type auditRecorder struct{ events []handler.AuditEvent }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, event handler.AuditEvent) error {
	a.events = append(a.events, event)
	return nil
}

type harness struct {
	mux   http.Handler
	audit *auditRecorder
}

func newHarness(t *testing.T, perm permission, pl plan) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	rootKey, err := models.GenerateRootKey()
	require.NoError(t, err)
	orgID := uuid.New()
	fake := kmscoretest.NewFake()
	fake.AddOrganization(orgID, nil)
	stores := service.Stores{
		Keys: fake.Keys(), KeyVersions: fake.KeyVersions(), OrganizationKeys: fake.OrganizationKeys(),
		ProjectKeys: fake.ProjectKeys(), RootKeyConfigs: fake.RootKeyConfigs(), KekHistory: fake.KekHistory(),
		LegacyKeys: fake.LegacyKeys(), Locks: fake.Locks(),
	}
	runner := pgtx.NewInMemoryRunner(stores, fake.Snapshot)
	dataKeys := service.NewDataKeys(logger, &service.DataKeyDeps{Tx: runner, Stores: stores, RootKey: rootKey})
	externalKms := service.NewExternalKms(logger, &service.ExternalKmsDeps{Tx: runner, Stores: stores, Providers: providers{}, DataKeys: dataKeys})
	access := service.NewExternalKmsAccess(&service.ExternalKmsAccessDeps{ExternalKms: externalKms, Stores: stores, Permission: perm, Plan: pl})

	h := &harness{audit: &auditRecorder{}}
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID}
	ew := httpx.NewErrorWriter(logger)
	mux := chi.NewRouter()
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, spec)
	r.Route("/api/v1/external-kms", handler.New(access, h.audit).Register)
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, "/api/v1/external-kms"+path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer x")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

const awsInputs = `{"credential":{"type":"access-key","data":{"accessKey":"AKIAEXAMPLE","secretKey":"not-a-real-secret"}},"awsRegion":"us-east-1"}`

func TestExternalKmsRoutes_GenericLifecycle(t *testing.T) {
	h := newHarness(t, permission{}, plan{})

	status, out := h.do(t, http.MethodPost, "/", `{"name":"AWS-Primary","description":"main","provider":{"type":"aws","inputs":`+awsInputs+`}}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	created := out["externalKms"].(map[string]any)
	id := created["id"].(string)
	require.Equal(t, "aws-primary", created["name"])
	require.Equal(t, "main", created["description"])
	external := created["external"].(map[string]any)
	require.Equal(t, "aws", external["provider"])
	require.NotContains(t, external, "providerInput")
	require.NotContains(t, external, "encryptedProviderInputs")

	status, out = h.do(t, http.MethodGet, "/", "")
	require.Equal(t, http.StatusOK, status)
	list := out["externalKmsList"].([]any)
	require.Len(t, list, 1)
	require.Equal(t, "aws", list[0].(map[string]any)["externalKms"].(map[string]any)["provider"])

	status, out = h.do(t, http.MethodGet, "/"+id, "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	raw, err := json.Marshal(out)
	require.NoError(t, err)
	require.NotContains(t, string(raw), "not-a-real-secret")
	require.Contains(t, out["externalKms"].(map[string]any)["external"].(map[string]any), "providerInput")

	status, out = h.do(t, http.MethodGet, "/name/aws-primary", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, id, out["externalKms"].(map[string]any)["id"])

	status, out = h.do(t, http.MethodPatch, "/"+id, `{"name":"aws-renamed","provider":{"type":"aws","inputs":{}}}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "aws-renamed", out["externalKms"].(map[string]any)["name"])

	status, out = h.do(t, http.MethodDelete, "/"+id, "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, id, out["externalKms"].(map[string]any)["id"])

	status, out = h.do(t, http.MethodGet, "/"+id, "")
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, "NotFound", out["error"])

	types := make([]handler.AuditEventType, len(h.audit.events))
	for i, e := range h.audit.events {
		types[i] = e.Type
	}
	require.Equal(t, []handler.AuditEventType{handler.AuditCreateKms, handler.AuditGetKms, handler.AuditUpdateKms, handler.AuditDeleteKms}, types)
	require.Equal(t, "aws", h.audit.events[0].Provider)
	require.Equal(t, "aws-primary", *h.audit.events[0].Name)
}

func TestExternalKmsRoutes_ProviderRoutes(t *testing.T) {
	h := newHarness(t, permission{}, plan{})

	status, out := h.do(t, http.MethodPost, "/aws", `{"name":"aws-kms","configuration":`+awsInputs+`}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	id := out["id"].(string)
	external := out["externalKms"].(map[string]any)
	require.Equal(t, "aws", external["provider"])
	require.NotEmpty(t, external["credentialsHash"])
	raw, err := json.Marshal(out)
	require.NoError(t, err)
	require.NotContains(t, string(raw), "not-a-real-secret")
	require.Equal(t, "created-key", external["configuration"].(map[string]any)["kmsKeyId"])

	status, out = h.do(t, http.MethodGet, "/aws/"+id, "")
	require.Equal(t, http.StatusOK, status, "%v", out)

	status, out = h.do(t, http.MethodGet, "/gcp/"+id, "")
	require.Equal(t, http.StatusBadRequest, status)
	require.Equal(t, "KMS provider mismatch. Expected gcp, got aws", out["message"])

	status, out = h.do(t, http.MethodPatch, "/aws/"+id, `{"description":"rotated"}`)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "rotated", out["description"])

	status, out = h.do(t, http.MethodDelete, "/aws/"+id, "")
	require.Equal(t, http.StatusOK, status, "%v", out)

	status, out = h.do(t, http.MethodGet, "/", "")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, []any{}, out["externalKmsList"])
}

func TestExternalKmsRoutes_RejectionsLeaveNothingBehind(t *testing.T) {
	cases := map[string]struct {
		perm    permission
		plan    plan
		body    string
		status  int
		errName string
	}{
		"unknown provider": {body: `{"name":"kms","provider":{"type":"vault","inputs":{}}}`, status: 422, errName: "ValidationFailure"},
		"missing name":     {body: `{"provider":{"type":"aws","inputs":` + awsInputs + `}}`, status: 422, errName: "ValidationFailure"},
		"missing region":   {body: `{"name":"kms","provider":{"type":"aws","inputs":{"credential":{"type":"access-key","data":{"accessKey":"a","secretKey":"b"}}}}}`, status: 422, errName: "ValidationFailure"},
		"no permission":    {perm: permission{denied: service.KmsActionCreate}, body: `{"name":"kms","provider":{"type":"aws","inputs":` + awsInputs + `}}`, status: 403, errName: "PermissionDenied"},
		"no plan":          {plan: plan{unlicensed: true}, body: `{"name":"kms","provider":{"type":"aws","inputs":` + awsInputs + `}}`, status: 400, errName: "BadRequest"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, tc.perm, tc.plan)
			status, out := h.do(t, http.MethodPost, "/", tc.body)
			require.Equal(t, tc.status, status, "%v", out)
			require.Equal(t, tc.errName, out["error"])
			require.Empty(t, h.audit.events)

			status, out = h.do(t, http.MethodGet, "/", "")
			require.Equal(t, http.StatusOK, status)
			require.Equal(t, []any{}, out["externalKmsList"])
		})
	}
}

func TestExternalKmsRoutes_GcpKeysValidation(t *testing.T) {
	h := newHarness(t, permission{}, plan{})
	status, out := h.do(t, http.MethodPost, "/gcp/keys", `{"authMethod":"credential","region":"global"}`)
	require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)
	status, out = h.do(t, http.MethodPost, "/gcp/keys", `{"authMethod":"kmsId","region":"global","kmsId":"`+uuid.NewString()+`"}`)
	require.Equal(t, http.StatusNotFound, status, "%v", out)
}

func TestExternalKmsRoutes_RequireAuth(t *testing.T) {
	h := newHarness(t, permission{}, plan{})
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/external-kms/", nil))
	require.Equal(t, http.StatusUnauthorized, rec.Code)
}
