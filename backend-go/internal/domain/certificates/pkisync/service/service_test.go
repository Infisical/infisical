package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/service"
	pkisynctest "github.com/infisical/api/internal/domain/certificates/pkisync/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// namedRules allows read on every sync when names is nil, else only on the listed names.
type namedRules struct{ names map[string]bool }

func (r namedRules) Can(action service.Action, s *service.Subject) bool {
	if action != service.ActionRead {
		return false
	}
	return s == nil || r.names == nil || r.names[s.Name]
}

type perms struct {
	rules      namedRules
	calls      int
	appAllowed bool
	certRead   service.CertificateRead
}

func (p *perms) CertificateRead(context.Context, *auth.Identity, string, uuid.UUID) (service.CertificateRead, error) {
	return p.certRead, nil
}

func (p *perms) Project(context.Context, *auth.Identity, string) (service.ProjectPermission, error) {
	p.calls++
	return p.rules, nil
}

func (p *perms) AllowedOnApplication(context.Context, *auth.Identity, string, uuid.UUID, service.Action) (bool, error) {
	p.calls++
	return p.appAllowed, nil
}

func setup(p *perms) (*service.Service, *pkisynctest.FakeStore) {
	fake := pkisynctest.NewFakeStore()
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: fake, Permission: p})
	return svc, fake
}

func statusOf(t *testing.T, err error) int {
	t.Helper()
	var e *errutil.Error
	require.True(t, errors.As(err, &e), "%v", err)
	return e.Status
}

var actor = &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}

func TestGet_NotFoundBeforePermission(t *testing.T) {
	p := &perms{}
	svc, _ := setup(p)
	_, err := svc.Get(t.Context(), actor, uuid.New())
	require.Equal(t, 404, statusOf(t, err))
	require.Zero(t, p.calls)
}

func TestGet_ConditionalPermissionOnName(t *testing.T) {
	p := &perms{rules: namedRules{names: map[string]bool{"allowed": true}}}
	svc, fake := setup(p)
	project := uuid.NewString()
	ok := pkisynctest.NewSync(project, "allowed", models.DestChef, time.Now())
	denied := pkisynctest.NewSync(project, "denied", models.DestChef, time.Now())
	fake.AddSync(ok)
	fake.AddSync(denied)
	got, err := svc.Get(t.Context(), actor, ok.ID)
	require.NoError(t, err)
	require.Equal(t, "allowed", got.Name)
	_, err = svc.Get(t.Context(), actor, denied.ID)
	require.Equal(t, 403, statusOf(t, err))
}

func TestList_FiltersRowsByConditions(t *testing.T) {
	p := &perms{rules: namedRules{names: map[string]bool{"a": true}}}
	svc, fake := setup(p)
	project := uuid.NewString()
	fake.AddSync(pkisynctest.NewSync(project, "a", models.DestChef, time.Now()))
	fake.AddSync(pkisynctest.NewSync(project, "b", models.DestChef, time.Now()))
	got, err := svc.List(t.Context(), actor, service.ListInput{ProjectID: project})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, "a", got[0].Name)
}

func TestList_ApplicationDenied(t *testing.T) {
	p := &perms{}
	svc, _ := setup(p)
	app := uuid.New()
	_, err := svc.List(t.Context(), actor, service.ListInput{ProjectID: uuid.NewString(), ApplicationID: &app})
	require.Equal(t, 403, statusOf(t, err))
}

func TestApplicationScopedSyncUsesApplicationPermission(t *testing.T) {
	p := &perms{rules: namedRules{}}
	svc, fake := setup(p)
	s := pkisynctest.NewSync(uuid.NewString(), "app", models.DestChef, time.Now())
	app := uuid.New()
	s.ApplicationID = &app
	fake.AddSync(s)
	_, err := svc.ListCertificates(t.Context(), actor, s.ID, 0, 20)
	require.Equal(t, 403, statusOf(t, err))
	p.appAllowed = true
	page, err := svc.ListCertificates(t.Context(), actor, s.ID, 0, 20)
	require.NoError(t, err)
	require.Zero(t, page.TotalCount)
}

func TestListCertificates_NotFound(t *testing.T) {
	svc, _ := setup(&perms{})
	_, err := svc.ListCertificates(t.Context(), actor, uuid.New(), 0, 20)
	require.Equal(t, 404, statusOf(t, err))
	require.Contains(t, err.Error(), "PKI sync not found")
}
