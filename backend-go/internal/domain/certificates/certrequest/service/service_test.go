package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	certservice "github.com/infisical/api/internal/domain/certificates/certificate/service"
	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/domain/certificates/certrequest/store"
	certrequesttest "github.com/infisical/api/internal/domain/certificates/certrequest/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type fakeAbility struct{ denied map[certservice.Action]bool }

func (a fakeAbility) Can(action certservice.Action, _ certservice.PermissionSubject) bool {
	return !a.denied[action]
}

func (a fakeAbility) Assert(action certservice.Action, s certservice.PermissionSubject) error {
	if a.Can(action, s) {
		return nil
	}
	return errutil.Forbidden("You are not allowed to %s on certificates", action).WithName("PermissionDenied")
}

func (a fakeAbility) AssertAny(action certservice.Action) error {
	return a.Assert(action, certservice.PermissionSubject{})
}

func (fakeAbility) ReadFilters() sqlfilter.PermissionRules { return sqlfilter.PermissionRules{} }

func (fakeAbility) IsAdmin() bool { return false }

type fakePermission struct{ denied map[certservice.Action]bool }

func (p *fakePermission) Certificates(context.Context, *auth.Identity, string) (certservice.CertificateAbility, error) {
	return fakeAbility{p.denied}, nil
}

type fakeApplications struct{ allow bool }

func (a *fakeApplications) CanActOnCertificate(context.Context, *auth.Identity, string, uuid.UUID, certservice.Action) (bool, error) {
	return a.allow, nil
}

func (*fakeApplications) Find(context.Context, uuid.UUID) (*certservice.Application, error) {
	return nil, nil
}

func (*fakeApplications) Name(context.Context, uuid.UUID) (*string, error) {
	n := "payments"
	return &n, nil
}

type fakeCertificates struct{ keyErr error }

func (fakeCertificates) GetBody(_ context.Context, _ *auth.Identity, _ certservice.Lookup) (*certservice.Material, error) {
	return &certservice.Material{CertificatePEM: "CERT"}, nil
}

func (f fakeCertificates) GetPrivateKey(context.Context, *auth.Identity, certservice.Lookup) (*certservice.Material, error) {
	if f.keyErr != nil {
		return nil, f.keyErr
	}
	key := "KEY"
	return &certservice.Material{PrivateKey: &key}, nil
}

type fakeCAs map[uuid.UUID]string

func (f fakeCAs) ExternalType(_ context.Context, id uuid.UUID) (string, error) { return f[id], nil }

type fakeLabels struct{}

func (fakeLabels) Label(context.Context, *auth.Identity) (string, error) { return "user Jane Doe", nil }

type fakeJobs struct{ stopped []uuid.UUID }

func (f *fakeJobs) StopIssuance(_ context.Context, id uuid.UUID) error {
	f.stopped = append(f.stopped, id)
	return nil
}

type harness struct {
	svc   *Service
	store *certrequesttest.FakeStore
	perm  *fakePermission
	apps  *fakeApplications
	certs *fakeCertificates
	cas   fakeCAs
	jobs  *fakeJobs
	actor *auth.Identity
}

const projectID = "project-1"

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{store: certrequesttest.NewFakeStore(), perm: &fakePermission{denied: map[certservice.Action]bool{}},
		apps: &fakeApplications{}, certs: &fakeCertificates{}, cas: fakeCAs{}, jobs: &fakeJobs{},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}}
	h.svc = New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Store: h.store, Permission: h.perm, Applications: h.apps, Certificates: h.certs, CAs: h.cas,
		ActorLabels: fakeLabels{}, Jobs: h.jobs,
	})
	return h
}

func (h *harness) create(t *testing.T, r models.Request) *models.Request {
	t.Helper()
	r.ProjectID = projectID
	if err := h.store.Create(t.Context(), &r); err != nil {
		t.Fatal(err)
	}
	return &r
}

func ptr[T any](v T) *T { return &v }

func statusOf(t *testing.T, err error) int {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("expected *errutil.Error, got %v", err)
	}
	return e.Status
}

func TestGet(t *testing.T) {
	t.Run("unknown request is not found", func(t *testing.T) {
		h := newHarness(t)
		_, err := h.svc.Get(t.Context(), h.actor, uuid.New())
		if statusOf(t, err) != http.StatusNotFound {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("pending request has no material", func(t *testing.T) {
		h := newHarness(t)
		r := h.create(t, models.Request{Status: models.StatusPending, CommonName: ptr("example.com")})
		h.store.SetMetadata(r.ID, []models.MetadataEntry{{Key: "team", Value: "pki"}})
		v, err := h.svc.Get(t.Context(), h.actor, r.ID)
		if err != nil || v.CertificatePEM != nil || v.PrivateKey != nil || len(v.Metadata) != 1 {
			t.Fatalf("view %+v %v", v, err)
		}
	})
	issued := func(h *harness, t *testing.T) *models.Request {
		return h.create(t, models.Request{Status: models.StatusIssued, CertificateID: ptr(uuid.New()),
			Certificate: &models.LinkedCertificate{ID: uuid.New(), SerialNumber: "01"}})
	}
	t.Run("issued request returns certificate and key", func(t *testing.T) {
		h := newHarness(t)
		v, err := h.svc.Get(t.Context(), h.actor, issued(h, t).ID)
		if err != nil || *v.CertificatePEM != "CERT" || v.PrivateKey == nil || *v.PrivateKey != "KEY" {
			t.Fatalf("view %+v %v", v, err)
		}
	})
	t.Run("private key is null without read-private-key", func(t *testing.T) {
		h := newHarness(t)
		h.perm.denied[certservice.ActionReadPrivateKey] = true
		v, err := h.svc.Get(t.Context(), h.actor, issued(h, t).ID)
		if err != nil || v.CertificatePEM == nil || v.PrivateKey != nil {
			t.Fatalf("view %+v %v", v, err)
		}
	})
	t.Run("private key is null when it cannot be read", func(t *testing.T) {
		h := newHarness(t)
		h.certs.keyErr = errutil.NotFound("no key")
		v, err := h.svc.Get(t.Context(), h.actor, issued(h, t).ID)
		if err != nil || v.PrivateKey != nil {
			t.Fatalf("view %+v %v", v, err)
		}
	})
	t.Run("forbidden without read", func(t *testing.T) {
		h := newHarness(t)
		h.perm.denied[certservice.ActionRead] = true
		_, err := h.svc.Get(t.Context(), h.actor, issued(h, t).ID)
		if statusOf(t, err) != http.StatusForbidden {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("application role grants read", func(t *testing.T) {
		h := newHarness(t)
		h.perm.denied[certservice.ActionRead] = true
		h.apps.allow = true
		r := h.create(t, models.Request{Status: models.StatusPending, ApplicationID: ptr(uuid.New())})
		v, err := h.svc.Get(t.Context(), h.actor, r.ID)
		if err != nil || v.ApplicationName == nil || *v.ApplicationName != "payments" {
			t.Fatalf("view %+v %v", v, err)
		}
	})
}

func TestList(t *testing.T) {
	t.Run("forbidden without read", func(t *testing.T) {
		h := newHarness(t)
		h.perm.denied[certservice.ActionRead] = true
		_, err := h.svc.List(t.Context(), h.actor, store.ListQuery{ProjectID: projectID, Limit: 20})
		if statusOf(t, err) != http.StatusForbidden {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("application filter uses the application role", func(t *testing.T) {
		h := newHarness(t)
		h.perm.denied[certservice.ActionRead] = true
		h.apps.allow = true
		app := uuid.New()
		h.create(t, models.Request{Status: models.StatusPending, ApplicationID: &app})
		h.create(t, models.Request{Status: models.StatusPending})
		res, err := h.svc.List(t.Context(), h.actor, store.ListQuery{ProjectID: projectID, Limit: 20, ApplicationID: &app})
		if err != nil || res.TotalCount != 1 || len(res.Requests) != 1 {
			t.Fatalf("list %+v %v", res, err)
		}
	})
	t.Run("pages and counts", func(t *testing.T) {
		h := newHarness(t)
		for i := 0; i < 3; i++ {
			h.create(t, models.Request{Status: models.StatusIssued})
		}
		res, err := h.svc.List(t.Context(), h.actor, store.ListQuery{ProjectID: projectID, Limit: 2})
		if err != nil || res.TotalCount != 3 || len(res.Requests) != 2 {
			t.Fatalf("list %+v %v", res, err)
		}
	})
}

func TestCancel(t *testing.T) {
	t.Run("pending request fails with the actor label", func(t *testing.T) {
		h := newHarness(t)
		r := h.create(t, models.Request{Status: models.StatusPending, PendingMessage: ptr("waiting")})
		res, err := h.svc.Cancel(t.Context(), h.actor, r.ID)
		if err != nil || !res.Cancelled || res.PreviousStatus != models.StatusPending || *res.PreviousPendingMessage != "waiting" {
			t.Fatalf("cancel %+v %v", res, err)
		}
		if res.Request.Status != models.StatusFailed || *res.Request.ErrorMessage != "Cancelled by user Jane Doe" {
			t.Fatalf("request %+v", res.Request)
		}
		if len(h.jobs.stopped) != 1 || h.jobs.stopped[0] != r.ID {
			t.Fatalf("stopped %v", h.jobs.stopped)
		}
	})
	t.Run("finished request is not cancelled", func(t *testing.T) {
		h := newHarness(t)
		r := h.create(t, models.Request{Status: models.StatusIssued})
		res, err := h.svc.Cancel(t.Context(), h.actor, r.ID)
		if err != nil || res.Cancelled || res.Request.Status != models.StatusIssued || len(h.jobs.stopped) != 0 {
			t.Fatalf("cancel %+v %v", res, err)
		}
	})
	t.Run("forbidden without edit leaves the request pending", func(t *testing.T) {
		h := newHarness(t)
		h.perm.denied[certservice.ActionEdit] = true
		r := h.create(t, models.Request{Status: models.StatusPending})
		_, err := h.svc.Cancel(t.Context(), h.actor, r.ID)
		if statusOf(t, err) != http.StatusForbidden {
			t.Fatalf("got %v", err)
		}
		if got, _ := h.store.FindByID(t.Context(), r.ID); got.Status != models.StatusPending {
			t.Fatalf("request changed: %+v", got)
		}
	})
	t.Run("upstream cancellation is not implemented and changes nothing", func(t *testing.T) {
		h := newHarness(t)
		ca := uuid.New()
		h.cas[ca] = "digicert"
		r := h.create(t, models.Request{Status: models.StatusPendingValidation, CaID: &ca})
		_, err := h.svc.Cancel(t.Context(), h.actor, r.ID)
		if statusOf(t, err) != http.StatusNotImplemented {
			t.Fatalf("got %v", err)
		}
		if got, _ := h.store.FindByID(t.Context(), r.ID); got.Status != models.StatusPendingValidation {
			t.Fatalf("request changed: %+v", got)
		}
	})
	t.Run("pending request at an upstream CA is failed locally", func(t *testing.T) {
		h := newHarness(t)
		ca := uuid.New()
		h.cas[ca] = "zerossl"
		r := h.create(t, models.Request{Status: models.StatusPending, CaID: &ca})
		res, err := h.svc.Cancel(t.Context(), h.actor, r.ID)
		if err != nil || !res.Cancelled {
			t.Fatalf("cancel %+v %v", res, err)
		}
	})
}
