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

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	kmipservice "github.com/infisical/api/internal/domain/kms/kmip/service"
	"github.com/infisical/api/internal/domain/kms/kmipserver/handler"
	"github.com/infisical/api/internal/domain/kms/kmipserver/service"
	kmipservertest "github.com/infisical/api/internal/domain/kms/kmipserver/testing"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type auditRecorder struct {
	records []*auditlog.RecordInput
	orgs    []uuid.UUID
}

func (a *auditRecorder) RecordOrFail(_ context.Context, actor *auth.Identity, in *auditlog.RecordInput) error {
	a.records = append(a.records, in)
	a.orgs = append(a.orgs, actor.OrgID)
	return nil
}

func (a *auditRecorder) Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) {
	_ = a.RecordOrFail(ctx, actor, in)
}

func (a *auditRecorder) types() []auditlog.EventType {
	types := make([]auditlog.EventType, len(a.records))
	for i, record := range a.records {
		types[i] = record.Event.Type
	}
	return types
}

type certificates struct {
	inputs []kmipservice.RegisterServerInput
}

func (c *certificates) RegisterServer(_ context.Context, _ *auth.Identity, in kmipservice.RegisterServerInput) (*kmipservice.ServerRegistration, error) {
	c.inputs = append(c.inputs, in)
	return &kmipservice.ServerRegistration{
		ServerCertificateSerialNumber: "abc", ClientCertificateChain: "client-chain", CertificateChain: "chain",
		Certificate: "cert", PrivateKey: "key",
	}, nil
}

type harness struct {
	mux          *chi.Mux
	store        *kmipservertest.FakeStore
	resourceAuth *kmipservertest.FakeResourceAuth
	permission   *kmipservertest.FakePermission
	audit        *auditRecorder
	certificates *certificates
	actor        *auth.Identity
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &harness{
		store: kmipservertest.NewFakeStore(), resourceAuth: kmipservertest.NewFakeResourceAuth(),
		permission: &kmipservertest.FakePermission{Denied: map[service.Action]bool{}},
		audit:      &auditRecorder{}, certificates: &certificates{},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
	}
	svc := service.New(t.Context(), logger, &service.Deps{
		Store: h.store, Tx: pgtx.NewInMemoryRunner(service.Stores{Servers: h.store}, h.store.Snapshot),
		Permission: h.permission, ResourceAuth: h.resourceAuth,
	})
	ew := httpx.NewErrorWriter(logger)
	h.mux = chi.NewRouter()
	r := route.NewRouter(h.mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), h.actor)))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/kmip/servers", handler.New(svc, h.certificates, h.audit).Register)
	return h
}

func (h *harness) do(method, path, body string, authenticated bool) (int, []byte) {
	req := httptest.NewRequest(method, "/api/v1/kmip/servers"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if authenticated {
		req.Header.Set("Authorization", "Bearer x")
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func (h *harness) send(method, path, body string) (int, map[string]any) {
	status, raw := h.do(method, path, body, true)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return status, out
}

const tokenServer = `{"name":"edge","hostnamesOrIps":"kmip.example.com, 10.0.0.1","authMethod":{"method":"token"}}`

func (h *harness) create(t *testing.T, body string) string {
	t.Helper()
	status, out := h.send(http.MethodPost, "/", body)
	require.Equal(t, http.StatusOK, status, out)
	return out["id"].(string)
}

func TestManagementRoutes(t *testing.T) {
	h := newHarness(t)

	status, created := h.send(http.MethodPost, "/", tokenServer)
	require.Equal(t, http.StatusOK, status, created)
	id := created["id"].(string)
	assert.Equal(t, "edge", created["name"])
	assert.Equal(t, "1y", created["ttl"], "ttl defaults to 1y")
	assert.Equal(t, "RSA_2048", created["keyAlgorithm"])
	assert.Equal(t, false, created["canRevoke"])
	assert.Equal(t, map[string]any{"method": "token", "config": map[string]any{}}, created["authMethod"])
	assert.Equal(t, []auditlog.EventType{auditlog.EventTypeKmipServerCreate, auditlog.EventTypeResourceAuthMethodCreate}, h.audit.types())

	status, got := h.send(http.MethodGet, "/"+id, "")
	require.Equal(t, http.StatusOK, status, got)
	assert.Equal(t, created, got)

	status, raw := h.do(http.MethodGet, "/", "", true)
	require.Equal(t, http.StatusOK, status)
	var list []map[string]any
	require.NoError(t, json.Unmarshal(raw, &list), "the list is a bare array")
	require.Len(t, list, 1)
	assert.NotContains(t, list[0], "canRevoke")

	h.audit.records = nil
	status, updated := h.send(http.MethodPatch, "/"+id, `{"ttl":null,"keyAlgorithm":"EC_prime256v1"}`)
	require.Equal(t, http.StatusOK, status, updated)
	assert.Nil(t, updated["ttl"], "null clears the custom ttl")
	assert.Equal(t, "EC_prime256v1", updated["keyAlgorithm"])
	assert.Equal(t, []auditlog.EventType{auditlog.EventTypeKmipServerUpdate}, h.audit.types())

	h.audit.records = nil
	status, updated = h.send(http.MethodPatch, "/"+id,
		`{"authMethod":{"method":"aws","allowedPrincipalArns":"","allowedAccountIds":"123456789012"}}`)
	require.Equal(t, http.StatusOK, status, updated)
	assert.Equal(t, "aws", updated["authMethod"].(map[string]any)["method"])
	assert.Equal(t, []auditlog.EventType{auditlog.EventTypeResourceAuthMethodUpdate}, h.audit.types(), "only the auth method changed")
	assert.Equal(t, "123456789012", h.audit.records[0].Event.Metadata.(map[string]any)["allowedAccountIds"])

	status, token := h.send(http.MethodPost, "/"+id+"/token-auth/generate-enrollment-token", "")
	require.Equal(t, http.StatusOK, status, token)
	assert.NotEmpty(t, token["token"])
	assert.NotEmpty(t, token["expiresAt"])

	status, revoked := h.send(http.MethodPost, "/"+id+"/revoke", "")
	require.Equal(t, http.StatusOK, status, revoked)
	assert.Equal(t, map[string]any{"method": "aws"}, revoked)
	assert.Empty(t, h.resourceAuth.Tokens, "revoking drops the pending enrollment token")
	server, _ := h.store.FindByID(t.Context(), uuid.MustParse(id))
	assert.Equal(t, 1, server.TokenVersion)

	status, deleted := h.send(http.MethodDelete, "/"+id, "")
	require.Equal(t, http.StatusOK, status, deleted)
	assert.Equal(t, id, deleted["id"])
	assert.NotContains(t, deleted, "canRevoke")
	assert.Zero(t, h.store.Count())
}

func TestCreateRejections(t *testing.T) {
	cases := map[string]struct {
		body    string
		status  int
		message string
	}{
		"name is not a slug":    {`{"name":"Edge Server","hostnamesOrIps":"a.example.com","authMethod":{"method":"token"}}`, 422, "name field can only contain lowercase letters, numbers, and hyphens"},
		"name too long":         {`{"name":"` + strings.Repeat("a", 33) + `","hostnamesOrIps":"a.example.com","authMethod":{"method":"token"}}`, 422, "name field must be at most 32 lowercase characters"},
		"ttl below the floor":   {`{"name":"edge","hostnamesOrIps":"a.example.com","ttl":"1m","authMethod":{"method":"token"}}`, 422, "TTL must be a valid duration of at least 1 hour (e.g. 12h, 30d, 1y)"},
		"unknown key algorithm": {`{"name":"edge","hostnamesOrIps":"a.example.com","keyAlgorithm":"DSA","authMethod":{"method":"token"}}`, 422, "Invalid enum value. Received 'DSA'"},
		"unknown auth method":   {`{"name":"edge","hostnamesOrIps":"a.example.com","authMethod":{"method":"gcp"}}`, 422, "Invalid discriminator value. Expected 'aws' | 'token'"},
		"aws with no allowlist": {`{"name":"edge","hostnamesOrIps":"a.example.com","authMethod":{"method":"aws","allowedPrincipalArns":" ","allowedAccountIds":""}}`, 422, "At least one of allowedPrincipalArns or allowedAccountIds must be set"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			status, out := h.send(http.MethodPost, "/", tc.body)
			require.Equal(t, tc.status, status, out)
			assert.Contains(t, string(mustJSON(t, out["message"])), tc.message)
			assert.Zero(t, h.store.Count())
			assert.Empty(t, h.permission.Checked, "validation runs before the permission check")
			assert.Empty(t, h.audit.records)
		})
	}

	t.Run("permission denied", func(t *testing.T) {
		h := newHarness(t)
		h.permission.Denied[service.ActionCreate] = true
		status, _ := h.send(http.MethodPost, "/", tokenServer)
		assert.Equal(t, http.StatusForbidden, status)
		assert.Zero(t, h.store.Count())
		assert.Empty(t, h.resourceAuth.Methods)
	})

	t.Run("duplicate name", func(t *testing.T) {
		h := newHarness(t)
		h.create(t, tokenServer)
		status, out := h.send(http.MethodPost, "/", tokenServer)
		assert.Equal(t, http.StatusBadRequest, status)
		assert.Equal(t, `A KMIP server named "edge" already exists`, out["message"])
		assert.Equal(t, 1, h.store.Count())
	})

	t.Run("a failed bind leaves no server", func(t *testing.T) {
		h := newHarness(t)
		h.resourceAuth.BindErr = kmipservertest.ErrBind
		status, _ := h.send(http.MethodPost, "/", tokenServer)
		assert.Equal(t, http.StatusInternalServerError, status)
		assert.Zero(t, h.store.Count())
		assert.Empty(t, h.audit.records)
	})

	t.Run("unauthenticated", func(t *testing.T) {
		h := newHarness(t)
		status, _ := h.do(http.MethodPost, "/", tokenServer, false)
		assert.Equal(t, http.StatusUnauthorized, status)
		assert.Zero(t, h.store.Count())
	})
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return raw
}

func TestOtherOrganizationAndPermissionRejections(t *testing.T) {
	h := newHarness(t)
	id := h.create(t, tokenServer)
	owner := h.actor
	h.audit.records = nil

	h.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	notFound := "KMIP server " + id + " not found"
	for _, call := range [][3]string{
		{http.MethodGet, "/" + id, ""},
		{http.MethodPatch, "/" + id, `{"ttl":"2d"}`},
		{http.MethodPatch, "/" + id, `{"authMethod":{"method":"token"}}`},
		{http.MethodPost, "/" + id + "/token-auth/generate-enrollment-token", ""},
		{http.MethodPost, "/" + id + "/revoke", ""},
		{http.MethodDelete, "/" + id, ""},
	} {
		status, out := h.send(call[0], call[1], call[2])
		assert.Equal(t, http.StatusNotFound, status, call)
		assert.Equal(t, notFound, out["message"], call)
	}

	h.actor = owner
	h.permission.Denied = map[service.Action]bool{service.ActionEdit: true, service.ActionDelete: true, service.ActionRevokeAccess: true, service.ActionList: true}
	for _, call := range [][3]string{
		{http.MethodGet, "/" + id, ""},
		{http.MethodGet, "/", ""},
		{http.MethodPatch, "/" + id, `{"ttl":"2d"}`},
		{http.MethodPost, "/" + id + "/token-auth/generate-enrollment-token", ""},
		{http.MethodPost, "/" + id + "/revoke", ""},
		{http.MethodDelete, "/" + id, ""},
	} {
		status, _ := h.send(call[0], call[1], call[2])
		assert.Equal(t, http.StatusForbidden, status, call)
	}

	server, err := h.store.FindByID(t.Context(), uuid.MustParse(id))
	require.NoError(t, err)
	require.NotNil(t, server)
	assert.Equal(t, "1y", *server.TTL)
	assert.Zero(t, server.TokenVersion)
	assert.Empty(t, h.resourceAuth.Tokens)
	assert.Equal(t, ramodels.MethodToken, h.resourceAuth.Methods[id].Method)
	assert.Empty(t, h.audit.records)
}

func TestLogin(t *testing.T) {
	h := newHarness(t)
	id := h.create(t, tokenServer)
	_, minted := h.send(http.MethodPost, "/"+id+"/token-auth/generate-enrollment-token", "")
	token := minted["token"].(string)
	h.audit.records, h.audit.orgs = nil, nil

	t.Run("token", func(t *testing.T) {
		status, raw := h.do(http.MethodPost, "/login", `{"method":"token","token":"`+token+`"}`, false)
		require.Equal(t, http.StatusOK, status, string(raw))
		assert.JSONEq(t, `{"accessToken":"access-`+id+`","kmipServerId":"`+id+`","tokenType":"Bearer"}`, string(raw))
		server, _ := h.store.FindByID(t.Context(), uuid.MustParse(id))
		assert.Equal(t, 1, server.TokenVersion)
		assert.Equal(t, []string{token}, h.resourceAuth.Consumed)

		require.Len(t, h.audit.records, 1)
		record := h.audit.records[0]
		assert.Equal(t, auditlog.EventTypeResourceAuthMethodLogin, record.Event.Type)
		assert.Equal(t, h.actor.OrgID, h.audit.orgs[0])
		assert.Equal(t, auditlog.ActorTypeKmipServer, record.Actor.Type)
		assert.Equal(t, "cli", record.UserAgentType)
		metadata := record.Event.Metadata.(auditlog.ResourceAuthMethodLoginEventMetadata)
		assert.Equal(t, id, metadata.MethodConfigID)
		assert.Equal(t, token, *metadata.EnrollmentTokenID)

		status, _ = h.do(http.MethodPost, "/login", `{"method":"token","token":"`+token+`"}`, false)
		assert.Equal(t, http.StatusUnauthorized, status, "a token logs in once")
		server, _ = h.store.FindByID(t.Context(), uuid.MustParse(id))
		assert.Equal(t, 1, server.TokenVersion)
	})

	t.Run("aws", func(t *testing.T) {
		h.audit.records = nil
		body := `{"method":"aws","kmipServerId":"` + id + `","iamRequestBody":"b","iamRequestHeaders":"h"}`
		status, raw := h.do(http.MethodPost, "/login", body, false)
		require.Equal(t, http.StatusOK, status, string(raw))
		require.Len(t, h.audit.records, 1)
		metadata := h.audit.records[0].Event.Metadata.(auditlog.ResourceAuthMethodLoginEventMetadata)
		assert.Equal(t, "aws-config", metadata.MethodConfigID)
		assert.Equal(t, "123456789012", *metadata.AccountID)
		assert.Equal(t, "other", h.audit.records[0].UserAgentType)
		server, _ := h.store.FindByID(t.Context(), uuid.MustParse(id))
		assert.Equal(t, 2, server.TokenVersion)
	})

	t.Run("refused aws login is audited and changes nothing", func(t *testing.T) {
		h.audit.records = nil
		h.resourceAuth.AwsRefusal = ramodels.RefuseLogin("account-not-allowed", "Invalid kmip server credentials",
			ramodels.LoginContext{ResourceID: id, OrgID: h.actor.OrgID.String(), ResourceName: "edge"}, map[string]any{"accountId": "999999999999"})
		body := `{"method":"aws","kmipServerId":"` + id + `","iamRequestBody":"b","iamRequestHeaders":"h"}`
		status, raw := h.do(http.MethodPost, "/login", body, false)
		assert.Equal(t, http.StatusUnauthorized, status)
		assert.NotContains(t, string(raw), "999999999999", "the refusal details are not sent to the caller")
		require.Len(t, h.audit.records, 1)
		assert.Equal(t, auditlog.EventTypeResourceAuthMethodLoginFailed, h.audit.records[0].Event.Type)
		metadata := h.audit.records[0].Event.Metadata.(auditlog.ResourceAuthMethodLoginFailedEventMetadata)
		assert.Equal(t, "account-not-allowed", metadata.ReasonCode)
		assert.Equal(t, "999999999999", *metadata.AccountID)
		server, _ := h.store.FindByID(t.Context(), uuid.MustParse(id))
		assert.Equal(t, 2, server.TokenVersion)
	})

	t.Run("unknown server and bad input", func(t *testing.T) {
		h.audit.records = nil
		for body, want := range map[string]int{
			`{"method":"aws","kmipServerId":"` + uuid.NewString() + `","iamRequestBody":"b","iamRequestHeaders":"h"}`:                401,
			`{"method":"aws","kmipServerId":"` + id + `","iamHttpRequestMethod":"GET","iamRequestBody":"b","iamRequestHeaders":"h"}`: 422,
			`{"method":"aws","kmipServerId":"nope","iamRequestBody":"b","iamRequestHeaders":"h"}`:                                    422,
			`{"method":"token","token":""}`: 422,
			`{"method":"gcp"}`:              422,
		} {
			status, raw := h.do(http.MethodPost, "/login", body, false)
			assert.Equal(t, want, status, string(raw))
		}
		assert.Empty(t, h.audit.records)
	})
}

func TestConnect(t *testing.T) {
	h := newHarness(t)
	id := h.create(t, `{"name":"edge","hostnamesOrIps":"kmip.example.com","ttl":"30d","keyAlgorithm":"EC_prime256v1","authMethod":{"method":"token"}}`)
	orgID := h.actor.OrgID
	h.audit.records = nil

	h.actor = &auth.Identity{Actor: auth.ActorTypeKmipServer, ActorID: uuid.MustParse(id), OrgID: orgID}
	status, out := h.send(http.MethodPost, "/connect", "")
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, map[string]any{"clientCertificateChain": "client-chain", "certificateChain": "chain", "certificate": "cert", "privateKey": "key"}, out)
	require.Len(t, h.certificates.inputs, 1)
	assert.Equal(t, kmipservice.RegisterServerInput{HostnamesOrIPs: "kmip.example.com", CommonName: "edge", KeyAlgorithm: "EC_prime256v1", TTL: "30d"}, h.certificates.inputs[0])
	assert.Equal(t, auditlog.KmipServerConnectEventMetadata{
		ServerCertificateSerialNumber: "abc", HostnamesOrIPs: "kmip.example.com", CommonName: "edge", KeyAlgorithm: "EC_prime256v1", TTL: "30d",
	}, h.audit.records[0].Event.Metadata)

	t.Run("a deleted server cannot connect", func(t *testing.T) {
		h.actor = &auth.Identity{Actor: auth.ActorTypeKmipServer, ActorID: uuid.New(), OrgID: orgID}
		status, _ := h.send(http.MethodPost, "/connect", "")
		assert.Equal(t, http.StatusNotFound, status)
		assert.Len(t, h.certificates.inputs, 1)
	})
}
