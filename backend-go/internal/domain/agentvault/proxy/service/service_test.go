package service_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxy/service"
	proxytest "github.com/infisical/api/internal/domain/agentvault/proxy/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "8b0ed0a1-7d3c-4bd4-9c9c-1c0f3a1f2a11"

type fakes struct {
	store     *proxytest.FakeStore
	actions   service.Actions
	nonMember bool
	bound     []uuid.UUID
	dropped   []uuid.UUID
	bindErr   error
	noMethod  bool
}

func (f *fakes) ProxyActions(context.Context, *auth.Identity, string) (service.Actions, error) {
	if f.nonMember {
		return nil, &errutil.Error{Status: 404, Name: "ProjectMembershipNotFound", Message: "not a member"}
	}
	return f.actions, nil
}

func (f *fakes) Resolve(_ context.Context, _ string, id *string) (string, error) {
	if id != nil && *id != projectID {
		return "", errutil.NotFound("Agent Vault project with ID '%s' not found in this organization", *id)
	}
	return projectID, nil
}

func (f *fakes) ProjectOfProxy(ctx context.Context, _ string, proxyID uuid.UUID) (string, error) {
	p, _ := f.store.FindInProject(ctx, proxyID, projectID, pgtx.Primary)
	if p == nil {
		return "", nil
	}
	return projectID, nil
}

func (f *fakes) HasMethod(context.Context, uuid.UUID) (bool, error) { return !f.noMethod, nil }

func (f *fakes) BindToken(_ context.Context, id uuid.UUID) error {
	if f.bindErr != nil {
		return f.bindErr
	}
	f.bound = append(f.bound, id)
	return nil
}

func (f *fakes) DropPendingTokens(_ context.Context, id uuid.UUID) error {
	f.dropped = append(f.dropped, id)
	return nil
}

func (f *fakes) IssueProxyToken(id uuid.UUID, _ string, version int) (string, error) {
	return fmt.Sprintf("token-%s-%d", id, version), nil
}

func (f *fakes) SealRootCaKey(_ context.Context, _ string, key []byte) ([]byte, error) {
	return append([]byte("sealed:"), key...), nil
}

var adminActions = service.Actions{
	service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true,
	service.ActionDelete: true, service.ActionIssueToken: true, service.ActionRevoke: true,
}

func newService(t *testing.T) (*service.Service, *fakes) {
	t.Helper()
	f := &fakes{store: proxytest.NewFakeStore(), actions: adminActions}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Tx:            pgtx.NewInMemoryRunner(service.Stores{Proxies: f.store}, f.store.Snapshot),
		Proxies:       f.store,
		Projects:      f,
		Permission:    f,
		AuthMethods:   f,
		AuthMethodsTx: func(*pgtx.Tx) service.AuthMethodsTx { return f },
		Tokens:        f,
		Keys:          f,
	})
	return svc, f
}

var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

func apiError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want API error %d %q, got %v", status, message, err)
	}
	if e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("want %d %q, got %d %q", status, message, e.Status, e.Message)
	}
}

func create(t *testing.T, svc *service.Service, name string) *service.WithToken {
	t.Helper()
	created, err := svc.Create(t.Context(), actor, service.CreateInput{Name: name})
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	return created
}

func TestCreateBindsTokenAuthAndIssuesToken(t *testing.T) {
	svc, f := newService(t)
	created := create(t, svc, "edge")
	p := created.Proxy
	if p.TokenVersion() != 1 || p.PollInterval() != models.DefaultPollInterval || p.TrafficPolicyView() != models.TrafficPolicyAnyHost {
		t.Fatalf("unexpected defaults: version=%d poll=%d policy=%s", p.TokenVersion(), p.PollInterval(), p.TrafficPolicyView())
	}
	if p.RootCaCertificate() == nil || p.RootCaFingerprint() == nil {
		t.Fatal("create must store a CA")
	}
	if len(f.bound) != 1 || f.bound[0] != p.ID() {
		t.Fatalf("token auth not bound: %v", f.bound)
	}
	if created.Token != fmt.Sprintf("token-%s-1", p.ID()) {
		t.Fatalf("token %q", created.Token)
	}
}

func TestCreateRejectionsLeaveStateUnchanged(t *testing.T) {
	t.Run("member cannot create", func(t *testing.T) {
		svc, f := newService(t)
		f.actions = service.Actions{service.ActionRead: true}
		_, err := svc.Create(t.Context(), actor, service.CreateInput{Name: "edge"})
		apiError(t, err, 403, "")
		if f.store.Len() != 0 {
			t.Fatal("rejected create wrote a row")
		}
	})
	t.Run("duplicate name", func(t *testing.T) {
		svc, f := newService(t)
		create(t, svc, "edge")
		_, err := svc.Create(t.Context(), actor, service.CreateInput{Name: "edge"})
		apiError(t, err, 400, "A proxy named 'edge' already exists in this project")
		if f.store.Len() != 1 || len(f.bound) != 1 {
			t.Fatal("rejected create changed state")
		}
	})
	t.Run("ten proxies per project", func(t *testing.T) {
		svc, f := newService(t)
		for i := range models.MaxPerProject {
			create(t, svc, fmt.Sprintf("proxy-%d", i))
		}
		_, err := svc.Create(t.Context(), actor, service.CreateInput{Name: "one-more"})
		apiError(t, err, 400, "Agent Vault allows up to 10 proxies per project. Delete one you no longer use to add another.")
		if f.store.Len() != models.MaxPerProject || len(f.bound) != models.MaxPerProject {
			t.Fatal("rejected create changed state")
		}
	})
	t.Run("bind failure rolls back the row", func(t *testing.T) {
		svc, f := newService(t)
		f.bindErr = errors.New("bind failed")
		if _, err := svc.Create(t.Context(), actor, service.CreateInput{Name: "edge"}); err == nil {
			t.Fatal("want error")
		}
		if f.store.Len() != 0 {
			t.Fatal("failed create left a row")
		}
	})
	t.Run("unknown project", func(t *testing.T) {
		svc, f := newService(t)
		other := uuid.NewString()
		_, err := svc.Create(t.Context(), actor, service.CreateInput{ProjectID: &other, Name: "edge"})
		apiError(t, err, 404, fmt.Sprintf("Agent Vault project with ID '%s' not found in this organization", other))
		if f.store.Len() != 0 {
			t.Fatal("rejected create wrote a row")
		}
	})
}

func TestByIDLookupsHideExistenceAsProxyNotFound(t *testing.T) {
	svc, f := newService(t)
	p := create(t, svc, "edge").Proxy
	missing := uuid.New()
	_, err := svc.Delete(t.Context(), actor, missing)
	apiError(t, err, 404, fmt.Sprintf("Proxy with ID '%s' not found", missing))

	f.nonMember = true
	_, err = svc.Delete(t.Context(), actor, p.ID())
	apiError(t, err, 404, fmt.Sprintf("Proxy with ID '%s' not found", p.ID()))
	if f.store.Len() != 1 {
		t.Fatal("rejected delete removed the row")
	}
}

func TestMemberCannotDeleteAndRowStays(t *testing.T) {
	svc, f := newService(t)
	p := create(t, svc, "edge").Proxy
	f.actions = service.Actions{service.ActionRead: true}
	_, err := svc.Delete(t.Context(), actor, p.ID())
	apiError(t, err, 403, "")
	if f.store.Len() != 1 {
		t.Fatal("rejected delete removed the row")
	}
}

func TestUpdateRenameConflictLeavesProxyUnchanged(t *testing.T) {
	svc, f := newService(t)
	create(t, svc, "taken")
	p := create(t, svc, "edge").Proxy
	name := "taken"
	poll := 30
	_, err := svc.Update(t.Context(), actor, p.ID(), models.Update{Name: &name, PollInterval: &poll})
	apiError(t, err, 400, "A proxy named 'taken' already exists in this project")
	stored, _ := f.store.FindInProject(t.Context(), p.ID(), projectID, pgtx.Primary)
	if stored.Name() != "edge" || stored.PollInterval() != models.DefaultPollInterval {
		t.Fatal("rejected update changed the proxy")
	}
}

func TestUpdateStoresServiceHostsAsBundleHosts(t *testing.T) {
	svc, _ := newService(t)
	p := create(t, svc, "edge").Proxy
	policy := models.TrafficPolicyServiceHosts
	updated, err := svc.Update(t.Context(), actor, p.ID(), models.Update{TrafficPolicy: &policy})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Record().TrafficPolicy != models.TrafficPolicyBundleHosts || updated.TrafficPolicyView() != models.TrafficPolicyServiceHosts {
		t.Fatalf("policy stored %s viewed %s", updated.Record().TrafficPolicy, updated.TrafficPolicyView())
	}
}

func TestRotateTokenBumpsVersionAndReplacesCa(t *testing.T) {
	svc, _ := newService(t)
	p := create(t, svc, "edge").Proxy
	rotated, err := svc.RotateToken(t.Context(), actor, p.ID())
	if err != nil {
		t.Fatal(err)
	}
	if rotated.Proxy.TokenVersion() != 2 || rotated.Token != fmt.Sprintf("token-%s-2", p.ID()) {
		t.Fatalf("version=%d token=%s", rotated.Proxy.TokenVersion(), rotated.Token)
	}
	if *rotated.Proxy.RootCaFingerprint() == *p.RootCaFingerprint() {
		t.Fatal("rotation must replace the CA")
	}
}

func TestRevokeAccess(t *testing.T) {
	t.Run("without an auth method is a 404 and changes nothing", func(t *testing.T) {
		svc, f := newService(t)
		p := create(t, svc, "edge").Proxy
		f.noMethod = true
		_, err := svc.RevokeAccess(t.Context(), actor, p.ID())
		apiError(t, err, 404, "Agent Vault proxy has no auth method configured")
		stored, _ := f.store.FindInProject(t.Context(), p.ID(), projectID, pgtx.Primary)
		if stored.TokenVersion() != 1 || len(f.dropped) != 0 {
			t.Fatal("rejected revoke changed state")
		}
	})
	t.Run("bumps the version and drops pending tokens", func(t *testing.T) {
		svc, f := newService(t)
		p := create(t, svc, "edge").Proxy
		revoked, err := svc.RevokeAccess(t.Context(), actor, p.ID())
		if err != nil {
			t.Fatal(err)
		}
		if revoked.TokenVersion() != 2 || len(f.dropped) != 1 || revoked.Heartbeat() != nil {
			t.Fatalf("version=%d dropped=%v", revoked.TokenVersion(), f.dropped)
		}
	})
}

func TestListShowsSettingsOnlyToEditors(t *testing.T) {
	svc, f := newService(t)
	create(t, svc, "edge")
	result, err := svc.List(t.Context(), actor, service.ListInput{Limit: 20})
	if err != nil || !result.ShowsSettings || result.Total != 1 {
		t.Fatalf("admin list: %+v %v", result, err)
	}
	f.actions = service.Actions{service.ActionRead: true}
	result, err = svc.List(t.Context(), actor, service.ListInput{Limit: 20})
	if err != nil || result.ShowsSettings {
		t.Fatalf("member list: %+v %v", result, err)
	}
}

func TestGetCaReturnsTheHeldCertificate(t *testing.T) {
	svc, _ := newService(t)
	p := create(t, svc, "edge").Proxy
	_, ca, err := svc.GetCa(t.Context(), actor, p.ID())
	if err != nil {
		t.Fatal(err)
	}
	if ca.Fingerprint != *p.RootCaFingerprint() || ca.Certificate != *p.RootCaCertificate() {
		t.Fatal("CA does not match the stored one")
	}
}
