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

	"github.com/infisical/api/internal/domain/kms/kmip/handler"
	"github.com/infisical/api/internal/domain/kms/kmip/service"
	kmiptest "github.com/infisical/api/internal/domain/kms/kmip/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type auditRecorder struct{ records []*auditlog.RecordInput }

func (a *auditRecorder) RecordOrFail(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) error {
	a.records = append(a.records, in)
	return nil
}

func (a *auditRecorder) last(t *testing.T) *auditlog.RecordInput {
	t.Helper()
	require.NotEmpty(t, a.records)
	return a.records[len(a.records)-1]
}

type telemetryRecorder struct{ events []string }

func (t *telemetryRecorder) Record(_ context.Context, event string, _ map[string]any) {
	t.events = append(t.events, event)
}

type harness struct {
	mux        *chi.Mux
	store      *kmiptest.FakeStore
	keys       *kmiptest.FakeKeys
	permission *kmiptest.FakePermission
	audit      *auditRecorder
	telemetry  *telemetryRecorder
	actor      *auth.Identity
	projectID  string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &harness{
		store: kmiptest.NewFakeStore(), keys: kmiptest.NewFakeKeys(),
		permission: &kmiptest.FakePermission{Denied: map[service.Action]bool{}},
		audit:      &auditRecorder{}, telemetry: &telemetryRecorder{},
		actor:     &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()},
		projectID: uuid.NewString(),
	}
	h.store.AddProject(h.projectID, h.actor.OrgID)
	svc := service.New(t.Context(), logger, &service.Deps{
		Store: h.store, Tx: pgtx.NewInMemoryRunner(service.Stores{Kmip: h.store}, h.store.Snapshot),
		ProjectPermission: h.permission, OrgPermission: h.permission, License: &kmiptest.FakeLicense{},
		OrgCiphers: kmiptest.FakeCiphers{}, Keys: h.keys, FIPS: func() bool { return false },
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
	kmip := handler.New(svc, h.audit, h.telemetry)
	r.Route("/api/v1/kmip", kmip.Register)
	r.Route("/api/v1/kmip/spec", kmip.RegisterSpec)
	return h
}

func (h *harness) send(method, path, body string, headers map[string]string) (int, map[string]any) {
	req := httptest.NewRequest(method, "/api/v1/kmip"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer x")
	for name, value := range headers {
		if value == "" {
			req.Header.Del(name)
			continue
		}
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (h *harness) createClient(t *testing.T, permissions string) string {
	t.Helper()
	status, out := h.send(http.MethodPost, "/clients",
		`{"projectId":"`+h.projectID+`","name":" relay ","permissions":`+permissions+`}`, nil)
	require.Equal(t, http.StatusOK, status, out)
	return out["id"].(string)
}

func TestClientRoutes(t *testing.T) {
	h := newHarness(t)

	status, created := h.send(http.MethodPost, "/clients",
		`{"projectId":"`+h.projectID+`","name":" relay ","description":"d","permissions":["create","get"]}`, nil)
	require.Equal(t, http.StatusOK, status, created)
	id := created["id"].(string)
	assert.Equal(t, map[string]any{
		"id": id, "projectId": h.projectID, "name": "relay", "description": "d", "permissions": []any{"create", "get"},
	}, created)
	assert.Equal(t, auditlog.EventTypeCreateKmipClient, h.audit.last(t).Event.Type)
	assert.Equal(t, h.projectID, h.audit.last(t).ProjectID)
	assert.Equal(t, []string{handler.TelemetryClientCreated}, h.telemetry.events)

	status, updated := h.send(http.MethodPatch, "/clients/"+id, `{"name":"renamed","permissions":["locate"]}`, nil)
	require.Equal(t, http.StatusOK, status, updated)
	assert.Equal(t, "renamed", updated["name"])
	assert.Equal(t, []any{"locate"}, updated["permissions"])

	status, got := h.send(http.MethodGet, "/clients/"+id, "", nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "renamed", got["name"])
	assert.Equal(t, auditlog.EventTypeGetKmipClient, h.audit.last(t).Event.Type)

	status, list := h.send(http.MethodGet, "/clients?projectId="+h.projectID, "", nil)
	require.Equal(t, http.StatusOK, status, list)
	assert.Len(t, list["kmipClients"], 1)
	assert.EqualValues(t, 1, list["totalCount"])
	assert.Equal(t, auditlog.GetKmipClientsEventMetadata{IDs: []string{id}}, h.audit.last(t).Event.Metadata)

	status, deleted := h.send(http.MethodDelete, "/clients/"+id, "", nil)
	require.Equal(t, http.StatusOK, status, deleted)
	assert.Equal(t, id, deleted["id"])
	assert.Equal(t, []string{handler.TelemetryClientCreated, handler.TelemetryClientUpdated, handler.TelemetryClientDeleted}, h.telemetry.events)

	status, missing := h.send(http.MethodGet, "/clients/"+id, "", nil)
	assert.Equal(t, http.StatusNotFound, status)
	assert.Equal(t, "KMIP client with ID "+id+" does not exist", missing["message"])
}

func TestClientRoutesRejectInvalidInput(t *testing.T) {
	h := newHarness(t)
	cases := map[string]string{
		"blank name":         `{"projectId":"` + h.projectID + `","name":"  ","permissions":[]}`,
		"unknown permission": `{"projectId":"` + h.projectID + `","name":"a","permissions":["wipe"]}`,
		"no permissions":     `{"projectId":"` + h.projectID + `","name":"a"}`,
		"no project":         `{"name":"a","permissions":[]}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			before := len(h.audit.records)
			status, out := h.send(http.MethodPost, "/clients", body, nil)
			assert.Equal(t, http.StatusUnprocessableEntity, status, out)
			assert.Equal(t, before, len(h.audit.records), "a refused request is not audited")
		})
	}
	_, total, err := h.store.ListClients(t.Context(), listQuery(h.projectID))
	require.NoError(t, err)
	assert.Zero(t, total)

	status, _ := h.send(http.MethodPost, "/clients", `{}`, map[string]string{"Authorization": ""})
	assert.Equal(t, http.StatusUnauthorized, status)

	h.permission.Denied[service.ActionCreateClients] = true
	status, _ = h.send(http.MethodPost, "/clients", `{"projectId":"`+h.projectID+`","name":"a","permissions":[]}`, nil)
	assert.Equal(t, http.StatusForbidden, status)
	assert.Empty(t, h.telemetry.events)
}

func TestClientCertificateRoute(t *testing.T) {
	h := newHarness(t)
	id := h.createClient(t, `["get"]`)
	path := "/clients/" + id + "/certificates"

	status, out := h.send(http.MethodPost, path, `{"keyAlgorithm":"EC_prime256v1","ttl":"30d"}`, nil)
	require.Equal(t, http.StatusOK, status, out)
	assert.Len(t, out["serialNumber"], 40)
	assert.Contains(t, out["certificate"], "BEGIN CERTIFICATE")
	assert.Contains(t, out["certificateChain"], "BEGIN CERTIFICATE")
	assert.NotEmpty(t, out["privateKey"])
	record := h.audit.last(t)
	assert.Equal(t, auditlog.EventTypeCreateKmipClientCertificate, record.Event.Type)
	metadata := record.Event.Metadata.(auditlog.CreateKmipClientCertificateEventMetadata)
	assert.Equal(t, out["serialNumber"], metadata.SerialNumber)
	assert.False(t, metadata.IsFromCsr)

	for name, body := range map[string]string{
		"neither csr nor algorithm": `{"ttl":"30d"}`,
		"ttl under an hour":         `{"keyAlgorithm":"RSA_2048","ttl":"10m"}`,
		"ttl not a duration":        `{"keyAlgorithm":"RSA_2048","ttl":"soon"}`,
		"unknown algorithm":         `{"keyAlgorithm":"DSA","ttl":"30d"}`,
		"empty csr":                 `{"csr":"  ","ttl":"30d"}`,
	} {
		t.Run(name, func(t *testing.T) {
			status, out := h.send(http.MethodPost, path, body, nil)
			assert.Equal(t, http.StatusUnprocessableEntity, status, out)
		})
	}
	assert.Equal(t, 1, h.store.ClientCertificateCount(), "refused requests issue nothing")
}

func TestServerRegistrationRoute(t *testing.T) {
	h := newHarness(t)
	status, out := h.send(http.MethodPost, "/server-registration", `{"hostnamesOrIps":"kmip.example.com, 10.0.0.1","ttl":"1y"}`, nil)
	require.Equal(t, http.StatusOK, status, out)
	for _, field := range []string{"clientCertificateChain", "certificateChain", "certificate", "privateKey"} {
		assert.NotEmpty(t, out[field], field)
	}
	assert.NotContains(t, out, "serverCertificateSerialNumber")
	metadata := h.audit.last(t).Event.Metadata.(auditlog.RegisterKmipServerEventMetadata)
	assert.Equal(t, "kmip-server", metadata.CommonName)
	assert.Equal(t, "RSA_2048", metadata.KeyAlgorithm)
	assert.Len(t, metadata.ServerCertificateSerialNumber, 40)

	status, out = h.send(http.MethodPost, "/server-registration", `{"hostnamesOrIps":"not a host!","ttl":"1y"}`, nil)
	assert.Equal(t, http.StatusUnprocessableEntity, status, out)
	assert.Equal(t, 1, h.store.ServerCertificateCount())
}

// sessionHeaders issues a client and a server certificate and returns the headers a KMIP server
// sends when it relays that client's request.
func (h *harness) sessionHeaders(t *testing.T, clientID string) map[string]string {
	t.Helper()
	status, cert := h.send(http.MethodPost, "/clients/"+clientID+"/certificates", `{"keyAlgorithm":"EC_prime256v1","ttl":"30d"}`, nil)
	require.Equal(t, http.StatusOK, status, cert)
	status, server := h.send(http.MethodPost, "/server-registration", `{"hostnamesOrIps":"localhost","ttl":"1y"}`, nil)
	require.Equal(t, http.StatusOK, status, server)
	return map[string]string{
		"x-kmip-client-id":                        clientID,
		"x-kmip-project-id":                       h.projectID,
		"x-kmip-client-certificate-serial-number": cert["serialNumber"].(string),
		"x-kmip-server-certificate-serial-number": h.audit.last(t).Event.Metadata.(auditlog.RegisterKmipServerEventMetadata).ServerCertificateSerialNumber,
	}
}

func with(headers map[string]string, name, value string) map[string]string {
	out := map[string]string{name: value}
	for k, v := range headers {
		if k != name {
			out[k] = v
		}
	}
	return out
}

func TestSpecRoutesNeedAValidSession(t *testing.T) {
	h := newHarness(t)
	clientID := h.createClient(t, `["create","locate"]`)
	otherClientID := h.createClient(t, `["create"]`)
	headers := h.sessionHeaders(t, clientID)

	cases := []struct {
		name    string
		headers map[string]string
		status  int
		message string
	}{
		{"no server serial", with(headers, "x-kmip-server-certificate-serial-number", ""), 403, "Missing server certificate serial number from request"},
		{"no client serial", with(headers, "x-kmip-client-certificate-serial-number", ""), 403, "Missing client certificate serial number from request"},
		{"no client id", with(headers, "x-kmip-client-id", ""), 403, "Missing client ID from request"},
		{"no project id", with(headers, "x-kmip-project-id", ""), 403, "Missing project ID from request"},
		{"client id not a uuid", with(headers, "x-kmip-client-id", "nope"), 404, "KMIP client cannot be found."},
		{"unknown client", with(headers, "x-kmip-client-id", uuid.NewString()), 404, "KMIP client cannot be found."},
		{"client of another project", with(headers, "x-kmip-project-id", uuid.NewString()), 404, "KMIP client cannot be found."},
		{"certificate of another client", with(headers, "x-kmip-client-id", otherClientID), 403, ""},
		{"unknown server certificate", with(headers, "x-kmip-server-certificate-serial-number", strings.Repeat("ab", 20)), 403, ""},
		{"no token", with(headers, "Authorization", ""), 401, "Token missing"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, out := h.send(http.MethodPost, "/spec/create", `{"algorithm":"aes-256-gcm"}`, tc.headers)
			assert.Equal(t, tc.status, status, out)
			if tc.message != "" {
				assert.Equal(t, tc.message, out["message"])
			}
		})
	}
	assert.Empty(t, h.keys.Keys, "no refused request created a key")

	t.Run("client of another organization", func(t *testing.T) {
		own := h.actor
		h.actor = &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}
		defer func() { h.actor = own }()
		status, out := h.send(http.MethodPost, "/spec/create", `{"algorithm":"aes-256-gcm"}`, headers)
		assert.Equal(t, http.StatusForbidden, status)
		assert.Equal(t, "Client specified in the request does not belong in the organization", out["message"])
	})
}

func TestSpecOperations(t *testing.T) {
	h := newHarness(t)
	clientID := h.createClient(t, `["create","locate","get","get-attributes","activate","revoke","destroy","register"]`)
	headers := h.sessionHeaders(t, clientID)
	op := func(path, body string) (int, map[string]any) {
		return h.send(http.MethodPost, "/spec"+path, body, headers)
	}

	status, created := op("/create", `{"algorithm":"aes-256-gcm"}`)
	require.Equal(t, http.StatusOK, status, created)
	id := created["id"].(string)
	for _, field := range []string{"orgId", "name", "createdAt", "updatedAt", "projectId", "isDisabled", "isReserved", "description", "kmipMetadata"} {
		assert.Contains(t, created, field)
	}
	record := h.audit.last(t)
	assert.Equal(t, auditlog.EventTypeKmipOperationCreate, record.Event.Type)
	assert.Equal(t, h.projectID, record.ProjectID)
	require.NotNil(t, record.Actor, "the KMIP client is the audit actor")
	assert.Equal(t, auditlog.ActorTypeKmipClient, record.Actor.Type)
	assert.Equal(t, auditlog.KmipClientActorMetadata{ClientID: clientID, Name: "relay"}, record.Actor.Metadata)

	status, out := op("/create", `{"algorithm":"chacha"}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status, out)

	body := `{"id":"` + id + `"}`
	status, out = op("/get", body)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, "aes-256-gcm", out["algorithm"])
	assert.NotEmpty(t, out["value"])
	assert.Contains(t, out, "kmipMetadata")

	status, out = op("/get-attributes", body)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, true, out["isActive"])

	status, out = op("/activate", body)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, map[string]any{"id": id, "isActive": true}, out)

	status, out = op("/locate", `{}`)
	require.Equal(t, http.StatusOK, status, out)
	assert.Len(t, out["objects"], 1)
	assert.Equal(t, auditlog.KmipOperationLocateEventMetadata{IDs: []string{id}}, h.audit.last(t).Event.Metadata)

	status, out = op("/destroy", body)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "Cannot destroy active keys", out["message"])
	assert.Len(t, h.keys.Keys, 1)

	status, out = op("/revoke", body)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, id, out["id"])
	assert.Contains(t, out, "updatedAt")

	status, out = op("/destroy", body)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, map[string]any{"id": id}, out)
	assert.Empty(t, h.keys.Keys)
	assert.Equal(t, auditlog.EventTypeKmipOperationDestroy, h.audit.last(t).Event.Type)

	status, out = op("/register", `{"key":"c2VjcmV0LWtleS1tYXRlcmlhbC0xMjM0NTY3ODkwMTI=","name":"imported","algorithm":"aes-256-gcm","kmipMetadata":{"a":1}}`)
	require.Equal(t, http.StatusOK, status, out)
	registered := h.keys.Keys[uuid.MustParse(out["id"].(string))]
	require.NotNil(t, registered)
	assert.JSONEq(t, `{"a":1}`, string(registered.KmipMetadata))

	status, out = op("/register", `{"key":"c2VjcmV0","name":"x","algorithm":"aes-256-gcm","kmipMetadata":[1]}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status, out)
	assert.Len(t, h.keys.Keys, 1)
}

func TestSpecOperationRefusedWithoutClientPermission(t *testing.T) {
	h := newHarness(t)
	clientID := h.createClient(t, `["locate"]`)
	headers := h.sessionHeaders(t, clientID)
	audited := len(h.audit.records)

	status, out := h.send(http.MethodPost, "/spec/create", `{"algorithm":"aes-256-gcm"}`, headers)
	assert.Equal(t, http.StatusForbidden, status)
	assert.Equal(t, "Client does not have sufficient permission to perform KMIP create", out["message"])
	assert.Empty(t, h.keys.Keys)
	assert.Len(t, h.audit.records, audited)
}

func TestClientRoutesWithMalformedIDFailLikeTheLookup(t *testing.T) {
	h := newHarness(t)
	id := h.createClient(t, `["get"]`)
	requests := map[string][2]string{
		"get":         {http.MethodGet, ""},
		"delete":      {http.MethodDelete, ""},
		"update":      {http.MethodPatch, `{"name":"renamed","permissions":["locate"]}`},
		"certificate": {http.MethodPost, `{"keyAlgorithm":"RSA_2048","ttl":"1d"}`},
	}
	for name, r := range requests {
		t.Run(name, func(t *testing.T) {
			path := "/clients/not-a-uuid"
			if name == "certificate" {
				path += "/certificates"
			}
			before := len(h.audit.records)
			status, out := h.send(r[0], path, r[1], nil)
			assert.Equal(t, http.StatusInternalServerError, status, out)
			assert.Equal(t, "Find by id", out["error"])
			assert.Equal(t, "Something went wrong", out["message"])
			assert.Equal(t, before, len(h.audit.records))
		})
	}
	client, err := h.store.FindClient(t.Context(), uuid.MustParse(id))
	require.NoError(t, err)
	require.NotNil(t, client)
	assert.Equal(t, "relay", client.Name)
}
