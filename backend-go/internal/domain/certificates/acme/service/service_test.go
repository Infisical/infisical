package service_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/domain/certificates/acme/service"
	"github.com/infisical/api/internal/domain/certificates/acme/store"
	acmetest "github.com/infisical/api/internal/domain/certificates/acme/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const siteURL = "https://infisical.test"

var b64 = base64.RawURLEncoding

type fakeProfiles struct {
	profiles map[uuid.UUID]*service.Profile
	bindings map[[2]uuid.UUID]*service.ApplicationBinding
}

func (f *fakeProfiles) FindProfile(_ context.Context, id uuid.UUID) (*service.Profile, error) {
	return f.profiles[id], nil
}

func (f *fakeProfiles) FindApplicationBinding(_ context.Context, appID, profileID uuid.UUID) (*service.ApplicationBinding, error) {
	return f.bindings[[2]uuid.UUID{appID, profileID}], nil
}

func (f *fakeProfiles) FindApplicationIDByBinding(_ context.Context, bindingID uuid.UUID) (*uuid.UUID, error) {
	for key, b := range f.bindings {
		if b.ID == bindingID {
			appID := key[0]
			return &appID, nil
		}
	}
	return nil, nil
}

type fakeNonces struct {
	mu    sync.Mutex
	items map[string]string
}

func (f *fakeNonces) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.items[key] = value
	return nil
}

func (f *fakeNonces) DeleteItem(_ context.Context, key string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.items[key]; !ok {
		return 0, nil
	}
	delete(f.items, key)
	return 1, nil
}

type fakeAudit struct{ entries []service.AuditEntry }

func (f *fakeAudit) Record(_ context.Context, in service.AuditEntry) error {
	f.entries = append(f.entries, in)
	return nil
}

func (f *fakeAudit) types() []string {
	out := []string{}
	for _, e := range f.entries {
		out = append(out, string(e.Event.Type))
	}
	return out
}

type fakeQueue struct{ jobs []uuid.UUID }

func (f *fakeQueue) EnqueueChallengeValidation(_ context.Context, id uuid.UUID) error {
	f.jobs = append(f.jobs, id)
	return nil
}

type fakeEAB struct{ secret []byte }

func (f fakeEAB) DecryptEABSecret(context.Context, string, []byte) ([]byte, error) {
	return f.secret, nil
}

type fakeRequests struct{ request *service.CertificateRequest }

func (f *fakeRequests) FindForOrder(context.Context, uuid.UUID, time.Time) (*service.CertificateRequest, error) {
	return f.request, nil
}

func (f *fakeRequests) FailPending(_ context.Context, r service.CertificateRequest, _ string) (bool, error) {
	if f.request == nil || f.request.Status != service.RequestPending {
		return false, nil
	}
	f.request.Status = service.RequestFailed
	return true, nil
}

type fakeCertificates struct{ issued *service.IssuedCertificate }

func (f fakeCertificates) FindIssued(context.Context, string, uuid.UUID) (*service.IssuedCertificate, error) {
	return f.issued, nil
}

type fakeResolver struct{ records map[string][]string }

func (f fakeResolver) LookupTXT(_ context.Context, name string) ([]string, error) {
	return f.records[name], nil
}

type env struct {
	svc       *service.Service
	store     *acmetest.FakeStore
	profiles  *fakeProfiles
	nonces    *fakeNonces
	audit     *fakeAudit
	queue     *fakeQueue
	requests  *fakeRequests
	resolver  fakeResolver
	profileID uuid.UUID
	config    *service.EnrollmentConfig
	deps      *service.Deps
	now       time.Time
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{
		store:     acmetest.NewFakeStore(),
		nonces:    &fakeNonces{items: map[string]string{}},
		audit:     &fakeAudit{},
		queue:     &fakeQueue{},
		requests:  &fakeRequests{},
		resolver:  fakeResolver{records: map[string][]string{}},
		profileID: uuid.New(),
		config:    &service.EnrollmentConfig{ID: uuid.New(), SkipEABBinding: true},
		now:       time.Now().UTC(),
	}
	caID := uuid.New()
	e.profiles = &fakeProfiles{
		profiles: map[uuid.UUID]*service.Profile{e.profileID: {ID: e.profileID, ProjectID: "project-1", CaID: &caID, EnrollmentType: "acme", AcmeConfig: e.config}},
		bindings: map[[2]uuid.UUID]*service.ApplicationBinding{},
	}
	e.deps = &service.Deps{
		Store: e.store, Tx: pgtx.NewInMemoryRunner(service.Stores{ACME: e.store}, e.store.Snapshot),
		Profiles: e.profiles, Nonces: e.nonces, Audit: e.audit, EABSecrets: fakeEAB{secret: []byte("eab-secret")},
		Requests: e.requests, Certificates: fakeCertificates{}, Queue: e.queue, HTTPClient: &http.Client{},
		Resolver: e.resolver, Config: service.Config{SiteURL: siteURL}, Now: func() time.Time { return e.now },
	}
	e.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), e.deps)
	return e
}

func (e *env) url(path string) string {
	return siteURL + "/api/v1/cert-manager/acme/profiles/" + e.profileID.String() + path
}

type client struct {
	key *ecdsa.PrivateKey
	kid string
}

func newClient(t *testing.T) *client {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &client{key: key}
}

func (c *client) jwk() map[string]string {
	pad := func(b []byte) []byte { return append(make([]byte, 32-len(b)), b...) }
	return map[string]string{"crv": "P-256", "kty": "EC", "x": b64.EncodeToString(pad(c.key.X.Bytes())), "y": b64.EncodeToString(pad(c.key.Y.Bytes()))}
}

func (c *client) sign(t *testing.T, header map[string]any, payload any) service.FlattenedJWS {
	t.Helper()
	protected, _ := json.Marshal(header)
	var body []byte
	if payload != nil {
		body, _ = json.Marshal(payload)
	}
	jws := service.FlattenedJWS{Protected: b64.EncodeToString(protected), Payload: b64.EncodeToString(body)}
	digest := sha256.Sum256([]byte(jws.Protected + "." + jws.Payload))
	r, s, err := ecdsa.Sign(rand.Reader, c.key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	jws.Signature = b64.EncodeToString(sig)
	return jws
}

func (e *env) nonce(t *testing.T) string {
	t.Helper()
	n, err := e.svc.NewNonce(context.Background(), e.profileID)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// newAccountCall signs a new-account request with the client's JWK.
func (e *env) newAccountCall(t *testing.T, c *client, payload any) service.Call {
	url := e.url("/new-account")
	jws := c.sign(t, map[string]any{"alg": "ES256", "nonce": e.nonce(t), "url": url, "jwk": c.jwk()}, payload)
	return service.Call{RequestURL: url, ProfileID: e.profileID, JWS: jws}
}

func (e *env) call(t *testing.T, c *client, path string, payload any) service.Call {
	url := e.url(path)
	jws := c.sign(t, map[string]any{"alg": "ES256", "nonce": e.nonce(t), "url": url, "kid": c.kid}, payload)
	return service.Call{RequestURL: url, ProfileID: e.profileID, JWS: jws}
}

func (e *env) register(t *testing.T) *client {
	t.Helper()
	c := newClient(t)
	_, reply, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, c, map[string]any{"contact": []string{"mailto:a@b.test"}}))
	if err != nil {
		t.Fatal(err)
	}
	c.kid = reply.Location
	return c
}

func wantProblem(t *testing.T, err error, typ models.ProblemType, detail string) {
	t.Helper()
	var p *models.Problem
	if !errors.As(err, &p) {
		t.Fatalf("err = %v, want ACME %s problem", err, typ)
	}
	if p.Type != typ || p.Detail != detail {
		t.Fatalf("problem = %s %q, want %s %q", p.Type, p.Detail, typ, detail)
	}
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("err = %v, want errutil %d", err, status)
	}
	if e.Status != status || e.Message != message {
		t.Fatalf("error = %d %q, want %d %q", e.Status, e.Message, status, message)
	}
}

func TestDirectory(t *testing.T) {
	e := newEnv(t)
	dir, err := e.svc.Directory(context.Background(), e.profileID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if dir.NewNonce != e.url("/new-nonce") || dir.NewAccount != e.url("/new-account") || dir.NewOrder != e.url("/new-order") || dir.ExternalAccountRequired {
		t.Fatalf("directory = %+v", dir)
	}
	e.profiles.profiles[e.profileID].EnrollmentType = "est"
	_, err = e.svc.Directory(context.Background(), e.profileID, nil)
	wantError(t, err, 404, "Certificate profile is not configured for ACME enrollment")
	_, err = e.svc.Directory(context.Background(), uuid.New(), nil)
	wantError(t, err, 404, "Certificate profile not found")
}

func TestApplicationDirectoryUsesBindingConfig(t *testing.T) {
	e := newEnv(t)
	e.profiles.profiles[e.profileID].EnrollmentType = "api"
	appID := uuid.New()
	e.profiles.bindings[[2]uuid.UUID{appID, e.profileID}] = &service.ApplicationBinding{ID: uuid.New(), AcmeConfig: &service.EnrollmentConfig{ID: uuid.New()}}
	dir, err := e.svc.Directory(context.Background(), e.profileID, &appID)
	if err != nil {
		t.Fatal(err)
	}
	wantAccount := siteURL + "/api/v1/cert-manager/acme/applications/" + appID.String() + "/profiles/" + e.profileID.String() + "/new-account"
	if dir.NewAccount != wantAccount || !dir.ExternalAccountRequired {
		t.Fatalf("directory = %+v", dir)
	}
}

func TestNewNonceRequiresProfile(t *testing.T) {
	e := newEnv(t)
	_, err := e.svc.NewNonce(context.Background(), uuid.New())
	wantError(t, err, 404, "Certificate profile not found")
	if len(e.nonces.items) != 0 {
		t.Fatal("nonce stored for a missing profile")
	}
}

func TestCreateAccountReturnsExistingAccount(t *testing.T) {
	e := newEnv(t)
	c := newClient(t)
	view, reply, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, c, map[string]any{"contact": []string{"mailto:a@b.test"}}))
	if err != nil {
		t.Fatal(err)
	}
	if reply.Status != 201 || !strings.HasPrefix(reply.Location, e.url("/accounts/")) || view.Contact[0] != "mailto:a@b.test" {
		t.Fatalf("reply = %+v view = %+v", reply, view)
	}
	if reply.Links[0] != "<"+e.url("/directory")+`>;rel="index"` {
		t.Fatalf("link = %q", reply.Links[0])
	}
	_, again, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, c, map[string]any{}))
	if err != nil {
		t.Fatal(err)
	}
	if again.Status != 200 || again.Location != reply.Location {
		t.Fatalf("second reply = %+v", again)
	}
	if got := strings.Join(e.audit.types(), ","); got != "create-acme-account,retrieve-acme-account" {
		t.Fatalf("audit = %s", got)
	}
}

func TestCreateAccountOnlyReturnExisting(t *testing.T) {
	e := newEnv(t)
	_, _, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, newClient(t), map[string]any{"onlyReturnExisting": true}))
	wantProblem(t, err, "accountDoesNotExist", "ACME account not found")
	if len(e.audit.entries) != 0 {
		t.Fatal("audited a refused request")
	}
}

func TestCreateAccountRequiresEAB(t *testing.T) {
	e := newEnv(t)
	e.config.SkipEABBinding = false
	_, _, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, newClient(t), map[string]any{}))
	wantProblem(t, err, "externalAccountRequired", "External account binding is required")
}

func eabFor(t *testing.T, c *client, kid, url string, secret []byte) service.FlattenedJWS {
	t.Helper()
	protected, _ := json.Marshal(map[string]string{"alg": "HS256", "kid": kid, "url": url})
	payload, _ := json.Marshal(c.jwk())
	jws := service.FlattenedJWS{Protected: b64.EncodeToString(protected), Payload: b64.EncodeToString(payload)}
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(jws.Protected + "." + jws.Payload))
	jws.Signature = b64.EncodeToString(mac.Sum(nil))
	return jws
}

func TestCreateAccountExternalAccountBinding(t *testing.T) {
	e := newEnv(t)
	e.config.SkipEABBinding = false
	e.config.EncryptedEABSecret = []byte("ciphertext")
	c := newClient(t)
	cases := []struct {
		name   string
		eab    service.FlattenedJWS
		typ    models.ProblemType
		detail string
	}{
		{"wrong secret", eabFor(t, c, e.profileID.String(), e.url("/new-account"), []byte("other")), "externalAccountRequired", "Invalid external account binding JWS signature"},
		{"wrong kid", eabFor(t, c, uuid.NewString(), e.url("/new-account"), []byte("eab-secret")), "externalAccountRequired", "External account binding KID mismatch"},
		{"wrong url", eabFor(t, c, e.profileID.String(), e.url("/new-order"), []byte("eab-secret")), "externalAccountRequired", "External account binding URL mismatch"},
		{"other key", eabFor(t, newClient(t), e.profileID.String(), e.url("/new-account"), []byte("eab-secret")), "badPublicKey", "External account binding public key thumbprint or algorithm mismatch"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, c, map[string]any{"externalAccountBinding": tc.eab}))
			wantProblem(t, err, tc.typ, tc.detail)
			if len(e.audit.entries) != 0 {
				t.Fatal("account created")
			}
		})
	}
	_, reply, err := e.svc.CreateAccount(context.Background(), e.newAccountCall(t, c, map[string]any{
		"externalAccountBinding": eabFor(t, c, e.profileID.String(), e.url("/new-account"), []byte("eab-secret")),
	}))
	if err != nil || reply.Status != 201 {
		t.Fatalf("reply = %+v err = %v", reply, err)
	}
}

func TestNonceIsSingleUse(t *testing.T) {
	e := newEnv(t)
	call := e.newAccountCall(t, newClient(t), map[string]any{})
	if _, _, err := e.svc.CreateAccount(context.Background(), call); err != nil {
		t.Fatal(err)
	}
	_, _, err := e.svc.CreateAccount(context.Background(), call)
	wantProblem(t, err, "badNonce", "Invalid nonce")
}

func TestURLMismatchKeepsNonce(t *testing.T) {
	e := newEnv(t)
	call := e.newAccountCall(t, newClient(t), map[string]any{})
	call.RequestURL = e.url("/new-order")
	_, _, err := e.svc.CreateAccount(context.Background(), call)
	wantProblem(t, err, "malformed", "URL mismatch in the protected header")
	if len(e.nonces.items) != 1 {
		t.Fatal("nonce consumed by a rejected request")
	}
}

func TestSignatureMustMatchKey(t *testing.T) {
	e := newEnv(t)
	call := e.newAccountCall(t, newClient(t), map[string]any{})
	call.JWS.Payload = b64.EncodeToString([]byte(`{"contact":["mailto:x@y.test"]}`))
	_, _, err := e.svc.CreateAccount(context.Background(), call)
	wantProblem(t, err, "badPublicKey", "Invalid JWS payload")
}

func TestKIDMustBelongToProfile(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	c.kid = siteURL + "/api/v1/cert-manager/acme/profiles/" + uuid.NewString() + "/accounts/" + uuid.NewString()
	_, _, err := e.svc.CreateOrder(context.Background(), e.call(t, c, "/new-order", map[string]any{"identifiers": []map[string]string{{"type": "dns", "value": "a.test"}}}))
	wantProblem(t, err, "accountDoesNotExist", "KID must start with the profile account URL")
}

func TestCreateOrder(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	view, reply, err := e.svc.CreateOrder(context.Background(), e.call(t, c, "/new-order", map[string]any{
		"identifiers": []map[string]string{{"type": "dns", "value": "www.example.com"}, {"type": "dns", "value": "*.example.com"}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	if reply.Status != 201 || view.Status != models.OrderPending || len(view.Authorizations) != 2 || view.Certificate != nil {
		t.Fatalf("order = %+v reply = %+v", view, reply)
	}
	if !view.Expires.Equal(e.now.Add(24 * time.Hour)) {
		t.Fatalf("expires = %s", view.Expires)
	}
	authID := uuid.MustParse(view.Authorizations[1][strings.LastIndex(view.Authorizations[1], "/")+1:])
	auth, _, err := e.svc.GetAuthorization(context.Background(), e.call(t, c, "/authorizations/"+authID.String(), nil), authID)
	if err != nil {
		t.Fatal(err)
	}
	if !auth.Wildcard || auth.Identifier.Value != "example.com" || len(auth.Challenges) != 1 || auth.Challenges[0].Type != models.ChallengeDNS01 {
		t.Fatalf("authorization = %+v", auth)
	}
}

func TestCreateOrderSkipsOwnershipVerification(t *testing.T) {
	e := newEnv(t)
	e.config.SkipDNSOwnershipVerification = true
	c := e.register(t)
	view, _, err := e.svc.CreateOrder(context.Background(), e.call(t, c, "/new-order", map[string]any{
		"identifiers": []map[string]string{{"type": "ip", "value": "10.0.0.1"}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	if view.Status != models.OrderReady {
		t.Fatalf("status = %s", view.Status)
	}
}

func TestCreateOrderRejections(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	cases := []struct {
		name        string
		identifiers []map[string]string
		typ         models.ProblemType
		detail      string
	}{
		{"duplicate", []map[string]string{{"type": "dns", "value": "a.test"}, {"type": "dns", "value": "A.test"}}, "malformed", "Duplicate identifiers are not permitted"},
		{"private ip", []map[string]string{{"type": "ip", "value": "192.168.1.1"}}, "unsupportedIdentifier", "Private IP addresses are not allowed when ownership verification is enabled"},
		{"bad dns", []map[string]string{{"type": "dns", "value": "a.*.test"}}, "unsupportedIdentifier", "Invalid DNS identifier"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := e.svc.CreateOrder(context.Background(), e.call(t, c, "/new-order", map[string]any{"identifiers": tc.identifiers}))
			wantProblem(t, err, tc.typ, tc.detail)
			orders, _, err := e.svc.ListOrders(context.Background(), e.call(t, c, c.kid[len(siteURL+"/api/v1/cert-manager/acme/profiles/"+e.profileID.String()):]+"/orders", map[string]any{}), accountID(c))
			if err != nil || len(orders) != 0 {
				t.Fatalf("orders = %v err = %v", orders, err)
			}
		})
	}
}

func accountID(c *client) uuid.UUID {
	return uuid.MustParse(c.kid[strings.LastIndex(c.kid, "/")+1:])
}

func (e *env) order(t *testing.T, c *client, identifier map[string]string) (uuid.UUID, uuid.UUID) {
	t.Helper()
	view, reply, err := e.svc.CreateOrder(context.Background(), e.call(t, c, "/new-order", map[string]any{"identifiers": []map[string]string{identifier}}))
	if err != nil {
		t.Fatal(err)
	}
	orderID := uuid.MustParse(reply.Location[strings.LastIndex(reply.Location, "/")+1:])
	authURL := view.Authorizations[0]
	return orderID, uuid.MustParse(authURL[strings.LastIndex(authURL, "/")+1:])
}

func (e *env) challenge(t *testing.T, c *client, authID uuid.UUID, typ models.ChallengeType) uuid.UUID {
	t.Helper()
	auth, _, err := e.svc.GetAuthorization(context.Background(), e.call(t, c, "/authorizations/"+authID.String(), nil), authID)
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range auth.Challenges {
		if ch.Type == typ {
			return uuid.MustParse(ch.URL[strings.LastIndex(ch.URL, "/")+1:])
		}
	}
	t.Fatalf("no %s challenge", typ)
	return uuid.Nil
}

func TestRespondToChallengeQueuesValidation(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	_, authID := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	challengeID := e.challenge(t, c, authID, models.ChallengeHTTP01)
	path := "/authorizations/" + authID.String() + "/challenges/" + challengeID.String()
	view, reply, err := e.svc.RespondToChallenge(context.Background(), e.call(t, c, path, map[string]any{}), authID, challengeID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Status != models.ChallengeProcessing || len(e.queue.jobs) != 1 || e.queue.jobs[0] != challengeID || len(reply.Links) != 2 {
		t.Fatalf("view = %+v jobs = %v reply = %+v", view, e.queue.jobs, reply)
	}
	_, _, err = e.svc.RespondToChallenge(context.Background(), e.call(t, c, path, map[string]any{}), authID, challengeID)
	if err == nil || len(e.queue.jobs) != 1 {
		t.Fatalf("second response err = %v jobs = %v", err, e.queue.jobs)
	}
}

func TestValidateHTTP01(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	orderID, authID := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	challengeID := e.challenge(t, c, authID, models.ChallengeHTTP01)
	path := "/authorizations/" + authID.String() + "/challenges/" + challengeID.String()
	if _, _, err := e.svc.RespondToChallenge(context.Background(), e.call(t, c, path, map[string]any{}), authID, challengeID); err != nil {
		t.Fatal(err)
	}
	target, _ := e.store.FindChallengeTarget(context.Background(), challengeID)
	var gotHost string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost = r.Host
		if r.URL.Path != "/.well-known/acme-challenge/"+target.AuthToken {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, target.KeyAuthorization()+"\n")
	}))
	defer server.Close()
	e.deps.Config.HTTP01HostOverrides = map[string]string{"example.com": strings.TrimPrefix(server.URL, "http://")}
	if err := e.svc.ValidateChallenge(context.Background(), challengeID, 1); err != nil {
		t.Fatal(err)
	}
	if gotHost != "example.com" {
		t.Fatalf("Host = %q", gotHost)
	}
	order, _, err := e.svc.GetOrder(context.Background(), e.call(t, c, "/orders/"+orderID.String(), nil), orderID)
	if err != nil || order.Status != models.OrderReady {
		t.Fatalf("order = %+v err = %v", order, err)
	}
	if e.audit.types()[len(e.audit.entries)-1] != "pass-acme-challenge" {
		t.Fatalf("audit = %v", e.audit.types())
	}
}

func TestValidateDNS01FailureOnFinalAttempt(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	orderID, authID := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	challengeID := e.challenge(t, c, authID, models.ChallengeDNS01)
	path := "/authorizations/" + authID.String() + "/challenges/" + challengeID.String()
	if _, _, err := e.svc.RespondToChallenge(context.Background(), e.call(t, c, path, map[string]any{}), authID, challengeID); err != nil {
		t.Fatal(err)
	}
	e.resolver.records["_acme-challenge.example.com"] = []string{"wrong"}
	err := e.svc.ValidateChallenge(context.Background(), challengeID, 1)
	wantProblem(t, err, "incorrectResponse", "ACME DNS-01 challenge response is not correct")
	if target, _ := e.store.FindChallengeTarget(context.Background(), challengeID); target.Challenge.Status != models.ChallengeProcessing {
		t.Fatalf("first failed attempt settled the challenge: %s", target.Challenge.Status)
	}
	err = e.svc.ValidateChallenge(context.Background(), challengeID, 2)
	wantProblem(t, err, "incorrectResponse", "ACME DNS-01 challenge response is not correct")
	order, _, err := e.svc.GetOrder(context.Background(), e.call(t, c, "/orders/"+orderID.String(), nil), orderID)
	if err != nil || order.Status != models.OrderInvalid {
		t.Fatalf("order = %+v err = %v", order, err)
	}
	types := e.audit.types()
	if types[len(types)-2] != "attempt-acme-challenge" || types[len(types)-1] != "fail-acme-challenge" {
		t.Fatalf("audit = %v", types)
	}
}

func TestValidateDNS01Success(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	_, authID := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	challengeID := e.challenge(t, c, authID, models.ChallengeDNS01)
	path := "/authorizations/" + authID.String() + "/challenges/" + challengeID.String()
	if _, _, err := e.svc.RespondToChallenge(context.Background(), e.call(t, c, path, map[string]any{}), authID, challengeID); err != nil {
		t.Fatal(err)
	}
	target, _ := e.store.FindChallengeTarget(context.Background(), challengeID)
	digest := sha256.Sum256([]byte(target.KeyAuthorization()))
	e.resolver.records["_acme-challenge.example.com"] = []string{" " + b64.EncodeToString(digest[:]) + " "}
	if err := e.svc.ValidateChallenge(context.Background(), challengeID, 1); err != nil {
		t.Fatal(err)
	}
}

func TestFinalizeOrder(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	orderID, _ := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	finalize := func() error {
		_, _, err := e.svc.FinalizeOrder(context.Background(), e.call(t, c, "/orders/"+orderID.String()+"/finalize", map[string]any{"csr": "abc"}), orderID)
		return err
	}
	wantProblem(t, finalize(), "orderNotReady", "ACME order is not ready")

	e.config.SkipDNSOwnershipVerification = true
	readyID, _ := e.order(t, c, map[string]string{"type": "dns", "value": "ready.example.com"})
	orderID = readyID
	wantError(t, finalize(), 501, "ACME order finalization is not available yet")

	e.profiles.profiles[e.profileID].CaID = nil
	wantError(t, finalize(), 400, "Self-signed certificates are not supported for ACME enrollment")
}

func TestProcessingOrderSync(t *testing.T) {
	e := newEnv(t)
	e.config.SkipDNSOwnershipVerification = true
	c := e.register(t)
	orderID, _ := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	if err := e.store.UpdateOrderStatus(context.Background(), orderID, processing()); err != nil {
		t.Fatal(err)
	}
	certID := uuid.New()
	e.requests.request = &service.CertificateRequest{ID: uuid.New(), Status: service.RequestIssued, CertificateID: &certID}
	order, _, err := e.svc.GetOrder(context.Background(), e.call(t, c, "/orders/"+orderID.String(), nil), orderID)
	if err != nil || order.Status != models.OrderValid || order.Certificate == nil {
		t.Fatalf("order = %+v err = %v", order, err)
	}
}

func TestStaleProcessingOrderWithoutRequestIsReady(t *testing.T) {
	e := newEnv(t)
	e.config.SkipDNSOwnershipVerification = true
	c := e.register(t)
	orderID, _ := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	if err := e.store.UpdateOrderStatus(context.Background(), orderID, processing()); err != nil {
		t.Fatal(err)
	}
	order, _, err := e.svc.GetOrder(context.Background(), e.call(t, c, "/orders/"+orderID.String(), nil), orderID)
	if err != nil || order.Status != models.OrderProcessing {
		t.Fatalf("fresh attempt: order = %+v err = %v", order, err)
	}
	e.now = e.now.Add(2 * time.Hour)
	order, _, err = e.svc.GetOrder(context.Background(), e.call(t, c, "/orders/"+orderID.String(), nil), orderID)
	if err != nil || order.Status != models.OrderReady {
		t.Fatalf("stale attempt: order = %+v err = %v", order, err)
	}
}

func TestDownloadRequiresValidOrder(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	orderID, _ := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	_, _, err := e.svc.DownloadCertificate(context.Background(), e.call(t, c, "/orders/"+orderID.String()+"/certificate", nil), orderID)
	wantProblem(t, err, "orderNotReady", "ACME order is not valid")
}

func TestDownloadCertificate(t *testing.T) {
	e := newEnv(t)
	e.config.SkipDNSOwnershipVerification = true
	e.deps.Certificates = fakeCertificates{issued: &service.IssuedCertificate{LeafPEM: "-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n", ChainPEM: "-----BEGIN CERTIFICATE-----\nB\n-----END CERTIFICATE-----", CommonName: "example.com", Serial: "01"}}
	c := e.register(t)
	orderID, _ := e.order(t, c, map[string]string{"type": "dns", "value": "example.com"})
	certID := uuid.New()
	if err := e.store.UpdateOrderStatus(context.Background(), orderID, valid(certID)); err != nil {
		t.Fatal(err)
	}
	pem, reply, err := e.svc.DownloadCertificate(context.Background(), e.call(t, c, "/orders/"+orderID.String()+"/certificate", nil), orderID)
	if err != nil {
		t.Fatal(err)
	}
	want := "-----BEGIN CERTIFICATE-----\r\nA\n-----END CERTIFICATE-----\r\n-----BEGIN CERTIFICATE-----\r\nB\n-----END CERTIFICATE-----\r\n"
	if pem != want || reply.Status != 200 {
		t.Fatalf("pem = %q reply = %+v", pem, reply)
	}
	if e.audit.types()[len(e.audit.entries)-1] != "download-acme-certificate" {
		t.Fatalf("audit = %v", e.audit.types())
	}
}

func TestListOrdersRequiresOwnAccount(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	other := uuid.New()
	_, _, err := e.svc.ListOrders(context.Background(), e.call(t, c, "/accounts/"+other.String()+"/orders", map[string]any{}), other)
	wantProblem(t, err, "accountDoesNotExist", "ACME resource not found")
}

func TestDeactivateAccountIsNoOp(t *testing.T) {
	e := newEnv(t)
	c := e.register(t)
	id := accountID(c)
	reply, err := e.svc.DeactivateAccount(context.Background(), e.call(t, c, "/accounts/"+id.String(), map[string]any{"status": "deactivated"}), id)
	if err != nil || reply.Status != 200 {
		t.Fatalf("reply = %+v err = %v", reply, err)
	}
	if _, _, err := e.svc.CreateOrder(context.Background(), e.call(t, c, "/new-order", map[string]any{"identifiers": []map[string]string{{"type": "dns", "value": "a.test"}}})); err != nil {
		t.Fatalf("account unusable after deactivation: %v", err)
	}
}

func processing() store.OrderStatusChange {
	return store.OrderStatusChange{Status: models.OrderProcessing}
}

func valid(certID uuid.UUID) store.OrderStatusChange {
	return store.OrderStatusChange{Status: models.OrderValid, CertificateID: &certID}
}
