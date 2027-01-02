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
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/handler"
	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type adminAccess struct{}

func (adminAccess) SignerAccess(context.Context, *auth.Identity, string, uuid.UUID) (models.Access, error) {
	return models.Access{SignerMember: true, ProjectMember: true, Grants: []models.Grant{{Slug: "admin"}}}, nil
}

func (adminAccess) ProjectSigners(context.Context, *auth.Identity, string) ([]uuid.UUID, error) {
	return nil, nil
}

type freeLock struct{}

func (freeLock) LockSigner(context.Context, uuid.UUID) (func(context.Context), bool, error) {
	return func(context.Context) {}, true, nil
}

type fixedProject struct{ id string }

func (p fixedProject) Resolve(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	return p.id, nil
}

type auditRecorder struct{ events []handler.AuditEvent }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, event handler.AuditEvent) error {
	a.events = append(a.events, event)
	return nil
}

type stubApprovals struct {
	policy      *models.ApprovalPolicy
	scopes      map[uuid.UUID]uuid.UUID
	withdrawn   []uuid.UUID
	changed     []policyChange
	opened      []models.SigningApproval
	preApproved []preApproved
}

type policyChange struct {
	id          uuid.UUID
	steps       []models.ApprovalStep
	maxSignings *int
	maxWindow   *string
}

type preApproved struct {
	data  models.SigningRequestData
	grant models.GrantSpec
}

func (a *stubApprovals) ChangeSigningPolicy(_ context.Context, id uuid.UUID, steps []models.ApprovalStep, maxSignings *int, maxWindow *string) error {
	a.changed = append(a.changed, policyChange{id: id, steps: steps, maxSignings: maxSignings, maxWindow: maxWindow})
	return nil
}

func (a *stubApprovals) ListPendingSigningRequests(_ context.Context, _ *auth.Identity, _ string) ([]models.SigningApproval, error) {
	return a.opened, nil
}

func (a *stubApprovals) OpenSigningRequest(_ context.Context, in *service.OpenSigningRequestInput) (*models.SigningApproval, error) {
	scopeType, policyID, signerID := models.SignerApprovalScope, in.Data.ApprovalPolicyID, in.Data.SignerID
	opened := models.SigningApproval{
		ID: uuid.New(), PolicyID: &policyID, ScopeType: &scopeType, ScopeID: &signerID, Data: in.Data, Record: json.RawMessage(`{}`),
	}
	a.opened = append(a.opened, opened)
	return &opened, nil
}

func (a *stubApprovals) PreApproveSigning(_ context.Context, in *service.OpenSigningRequestInput, grant models.GrantSpec) (*service.PreApproval, error) {
	a.preApproved = append(a.preApproved, preApproved{data: in.Data, grant: grant})
	return &service.PreApproval{RequestID: uuid.New(), Request: []byte(`{}`), Grant: []byte(`{}`)}, nil
}

func (a *stubApprovals) FindSigningPolicy(_ context.Context, id uuid.UUID) (*models.ApprovalPolicy, error) {
	if a.policy == nil || a.policy.ID != id {
		return nil, nil
	}
	return a.policy, nil
}

func (a *stubApprovals) FindRequestScope(_ context.Context, id uuid.UUID) (*uuid.UUID, bool, error) {
	scope, ok := a.scopes[id]
	return &scope, ok, nil
}

func (a *stubApprovals) WithdrawSigningRequest(_ context.Context, _ *auth.Identity, id uuid.UUID) error {
	a.withdrawn = append(a.withdrawn, id)
	return nil
}

type noApprovers struct{}

func (noApprovers) RemoveSignerApprover(context.Context, *pgtx.Tx, string, uuid.UUID, models.MemberRef) error {
	return nil
}

type telemetryRecorder struct{ events []handler.TelemetryEvent }

func (r *telemetryRecorder) Record(_ context.Context, _ *auth.Identity, event handler.TelemetryEvent, _ map[string]any) {
	r.events = append(r.events, event)
}

type harness struct {
	mux       http.Handler
	audit     *auditRecorder
	telemetry *telemetryRecorder
	store     *codesigningtest.FakeStore
	signer    models.Record
	org       uuid.UUID
	approvals *stubApprovals
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	org := uuid.New()
	h := &harness{
		audit: &auditRecorder{}, telemetry: &telemetryRecorder{}, store: codesigningtest.NewFakeStore(),
		approvals: &stubApprovals{scopes: map[uuid.UUID]uuid.UUID{}},
	}
	ttl, renew := 365, 14
	h.signer = h.store.SeedSigner(models.Record{
		ID: uuid.New(), ProjectID: "project-1", Name: "release-signer", Status: models.StatusActive, OwnerOrgID: org,
		KeyAlgorithm: "RSA_2048", CertificateTTLDays: &ttl, CertificateRenewBeforeDays: &renew,
		CreatedAt: time.Now().Add(-time.Hour), UpdatedAt: time.Now().Add(-time.Hour),
	})
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store, Tx: pgtx.NewInMemoryRunner(service.Stores{Signers: h.store}, h.store.Snapshot),
		Permission: adminAccess{}, Locker: freeLock{}, Approvers: noApprovers{}, Approvals: h.approvals, SigningRequests: h.approvals, Cache: codesigningtest.NewFakeCache(),
		Now: time.Now,
	})
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: org, Actor: auth.ActorTypeUser}
	h.org = org
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/cert-manager/signers", handler.New(svc, fixedProject{"project-1"}, h.audit, h.telemetry).Register)
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, "/api/v1/cert-manager/signers"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	return rec.Code, out
}

func TestListSigners(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodGet, "/?limit=10", "")
	require.Equal(t, http.StatusOK, code)
	require.EqualValues(t, 1, body["totalCount"])
	signer := body["signers"].([]any)[0].(map[string]any)
	require.Equal(t, "release-signer", signer["name"])
	require.Contains(t, signer, "description")
	require.Nil(t, signer["description"])
	require.Equal(t, false, signer["hasOpenCertificateRequest"])
	require.Equal(t, handler.AuditListSigners, h.audit.events[0].Type)
	require.Equal(t, 10, h.audit.events[0].Limit)

	code, _ = h.do(t, http.MethodGet, "/?limit=101", "")
	require.Equal(t, http.StatusUnprocessableEntity, code)
}

func TestGetSigner(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodGet, "/"+h.signer.ID.String(), "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "release-signer", body["name"])
	require.Contains(t, body, "certificateRequest")
	require.Contains(t, body, "revocation")

	code, body = h.do(t, http.MethodGet, "/"+uuid.NewString(), "")
	require.Equal(t, http.StatusNotFound, code)
	require.Equal(t, "NotFound", body["error"])

	code, _ = h.do(t, http.MethodGet, "/not-a-uuid", "")
	require.Equal(t, http.StatusUnprocessableEntity, code)
}

func TestSignerPermissions(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodGet, "/"+h.signer.ID.String()+"/permissions", "")
	require.Equal(t, http.StatusOK, code)
	data := body["data"].(map[string]any)
	require.NotEmpty(t, data["permissions"])
	require.NotNil(t, data["memberships"])
}

func TestUpdateSigner(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodPatch, "/"+h.signer.ID.String(), `{"name":"renamed","description":null}`)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "renamed", body["name"])
	require.Equal(t, handler.AuditUpdateSigner, h.audit.events[0].Type)

	for _, bad := range []string{`{"name":"Not A Slug"}`, `{"certificateRenewBeforeDays":31}`, `{"certificateRenewBeforeDays":1.5}`, `{"description":5}`} {
		code, body = h.do(t, http.MethodPatch, "/"+h.signer.ID.String(), bad)
		require.Equal(t, http.StatusUnprocessableEntity, code, bad)
		require.Equal(t, "ValidationFailure", body["error"])
	}
	s, err := h.store.FindByID(t.Context(), h.signer.ID)
	require.NoError(t, err)
	require.Equal(t, "renamed", s.Name())
	require.Equal(t, 14, *s.Record().CertificateRenewBeforeDays)
}

func TestUpdateSignerStatus(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodPatch, "/"+h.signer.ID.String()+"/status", `{"status":"disabled"}`)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "disabled", body["status"])
	require.Equal(t, handler.AuditDisableSigner, h.audit.events[0].Type)

	code, _ = h.do(t, http.MethodPatch, "/"+h.signer.ID.String()+"/status", `{"status":"revoked"}`)
	require.Equal(t, http.StatusUnprocessableEntity, code)
}

func TestSigningOperations(t *testing.T) {
	h := newHarness(t)
	op := h.store.SeedOperation(models.Operation{
		ID: uuid.New(), SignerID: h.signer.ID, ProjectID: "project-1", Status: models.OperationSuccess,
		SigningAlgorithm: "RSA_PKCS1_SHA256", DataHash: "abc", ActorType: "user", ActorID: uuid.New(), CreatedAt: time.Now(),
	})
	code, body := h.do(t, http.MethodGet, "/"+h.signer.ID.String()+"/operations?status=success", "")
	require.Equal(t, http.StatusOK, code)
	require.EqualValues(t, 1, body["totalCount"])
	first := body["operations"].([]any)[0].(map[string]any)
	require.Contains(t, first, "actorMembershipId")

	code, body = h.do(t, http.MethodGet, "/"+h.signer.ID.String()+"/operations/"+op.ID.String(), "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "release-signer", body["signerName"])

	code, _ = h.do(t, http.MethodGet, "/"+h.signer.ID.String()+"/operations?status=bogus", "")
	require.Equal(t, http.StatusUnprocessableEntity, code)
}

func TestUnportedRoutesAnswerNotImplemented(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodPost, "/"+h.signer.ID.String()+"/certificate/renew", `{}`)
	require.Equal(t, http.StatusNotImplemented, code)
	require.Equal(t, errutil.NotImplemented("x").Name, body["error"])
}

func TestApprovalRoutes(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodGet, "/"+h.signer.ID.String()+"/approval-policy", "")
	require.Equal(t, http.StatusBadRequest, code)
	require.Equal(t, "Signer 'release-signer' does not have an approval policy. Re-create the signer.", body["message"])

	policyID := uuid.New()
	withPolicy := h.store.SeedSigner(models.Record{
		ID: uuid.New(), ProjectID: "project-1", Name: "gated", Status: models.StatusActive, OwnerOrgID: h.org,
		ApprovalPolicyID: &policyID, CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	name := "Security"
	h.approvals.policy = &models.ApprovalPolicy{ID: policyID, Steps: []models.ApprovalStep{{
		Name: &name, RequiredApprovals: 1, Approvers: []models.ApprovalApprover{{Type: "user", ID: "u1"}},
	}}}
	code, body = h.do(t, http.MethodGet, "/"+withPolicy.ID.String()+"/approval-policy", "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, true, body["hasSteps"])
	step := body["steps"].([]any)[0].(map[string]any)
	require.Equal(t, "Security", step["name"])
	require.NotContains(t, step, "notifyApprovers")
	require.Equal(t, map[string]any{"maxSignings": nil, "maxWindowDuration": nil}, body["constraints"])

	h.store.SeedSignerRequest(codesigningtest.SignerRequestFixture{
		ProjectID: "project-1", OrgID: h.org, SignerID: withPolicy.ID, Status: "pending", CreatedAt: time.Now(),
	})
	code, body = h.do(t, http.MethodGet, "/"+withPolicy.ID.String()+"/requests?statuses=pending,approved", "")
	require.Equal(t, http.StatusOK, code)
	require.EqualValues(t, 1, body["totalCount"])
	first := body["requests"].([]any)[0].(map[string]any)
	require.Equal(t, "pending", first["accessStatus"])
	require.Contains(t, first, "grantStatus")
	code, _ = h.do(t, http.MethodGet, "/"+withPolicy.ID.String()+"/requests?limit=101", "")
	require.Equal(t, http.StatusUnprocessableEntity, code)

	requestID := uuid.New()
	h.approvals.scopes[requestID] = withPolicy.ID
	code, body = h.do(t, http.MethodPost, "/"+withPolicy.ID.String()+"/requests/"+requestID.String()+"/revoke", "")
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, requestID.String(), body["requestId"])
	require.Equal(t, []uuid.UUID{requestID}, h.approvals.withdrawn)
}

func TestActivityRoutes(t *testing.T) {
	h := newHarness(t)
	code, body := h.do(t, http.MethodGet, "/activity-trend?range=7d", "")
	require.Equal(t, http.StatusOK, code)
	require.Len(t, body["periods"], 8)

	code, body = h.do(t, http.MethodGet, "/activity-by-signer?signerIds="+strings.ToUpper(h.signer.ID.String())+","+h.signer.ID.String(), "")
	require.Equal(t, http.StatusOK, code)
	totals := body["signerTotals"].([]any)
	require.Len(t, totals, 1)
	require.Equal(t, h.signer.ID.String(), totals[0].(map[string]any)["signerId"])

	ids := make([]string, models.MaxActivitySigners+1)
	for i := range ids {
		ids[i] = uuid.NewString()
	}
	for _, query := range []string{"signerIds=" + strings.Join(ids, ","), "signerIds=nope", "range=1y", "orderBy=name"} {
		code, _ = h.do(t, http.MethodGet, "/activity-by-signer?"+query, "")
		require.Equal(t, http.StatusUnprocessableEntity, code, query)
	}
	code, _ = h.do(t, http.MethodGet, "/activity-trend?signerIds="+uuid.NewString(), "")
	require.Equal(t, http.StatusNotFound, code)
}

func TestSignValidatesBody(t *testing.T) {
	h := newHarness(t)
	path := "/" + h.signer.ID.String() + "/sign"
	for _, body := range []string{
		`{"data":"aGVsbG8=","signingAlgorithm":"SHA1"}`,
		`{"data":"","signingAlgorithm":"ECDSA_SHA_256"}`,
		`{"data":"aGVsbG8=","signingAlgorithm":"ECDSA_SHA_256","clientMetadata":{"hostname":"` + strings.Repeat("h", 257) + `"}}`,
	} {
		code, _ := h.do(t, http.MethodPost, path, body)
		require.Equal(t, http.StatusUnprocessableEntity, code, body)
	}
}
