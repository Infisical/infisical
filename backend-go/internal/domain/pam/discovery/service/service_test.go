package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/service"
	discoverytest "github.com/infisical/api/internal/domain/pam/discovery/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakePermission struct {
	admin bool
	err   error
}

func (p fakePermission) IsProductAdmin(context.Context, *auth.Identity, string) (bool, error) {
	return p.admin, p.err
}

const project = "pam-project"

func newService(perm fakePermission) (*service.Service, *discoverytest.FakeStore) {
	st := discoverytest.NewFakeStore()
	return service.New(context.Background(), nil, &service.Deps{Store: st, Permission: perm}), st
}

var actor = &auth.Identity{}

func wantStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func TestNonAdminIsRefusedBeforeLookup(t *testing.T) {
	svc, st := newService(fakePermission{admin: false})
	src := st.AddSource(project, "ad", models.TypeActiveDirectory)

	_, err := svc.List(t.Context(), actor, project, "")
	wantStatus(t, err, 403, "Discovery requires the PAM product Admin role")
	_, err = svc.Delete(t.Context(), actor, project, models.TypeActiveDirectory, uuid.New())
	wantStatus(t, err, 403, "Discovery requires the PAM product Admin role")
	_, err = svc.Delete(t.Context(), actor, project, models.TypeActiveDirectory, src.ID())
	wantStatus(t, err, 403, "")
	if got, _ := st.FindSource(t.Context(), src.ID()); got == nil {
		t.Fatal("refused delete removed the source")
	}
}

func TestMembershipErrorPropagates(t *testing.T) {
	svc, _ := newService(fakePermission{err: errutil.Forbidden("not a member")})
	_, _, err := svc.ListStale(t.Context(), actor, project, uuid.New(), models.Page{})
	wantStatus(t, err, 403, "not a member")
}

func TestSourceOfAnotherProjectOrTypeIsNotFound(t *testing.T) {
	svc, st := newService(fakePermission{admin: true})
	other := st.AddSource("other-project", "x", models.TypeUnix)
	unix := st.AddSource(project, "unix", models.TypeUnix)

	_, err := svc.Get(t.Context(), actor, project, models.TypeUnix, other.ID())
	wantStatus(t, err, 404, "Discovery source with ID '"+other.ID().String()+"' not found")
	_, err = svc.Get(t.Context(), actor, project, models.TypePostgres, unix.ID())
	wantStatus(t, err, 404, "")
	_, err = svc.Delete(t.Context(), actor, project, models.TypePostgres, unix.ID())
	wantStatus(t, err, 404, "")
	if got, _ := st.FindSource(t.Context(), unix.ID()); got == nil {
		t.Fatal("delete through another type's route removed the source")
	}
	_, err = svc.ListRuns(t.Context(), actor, project, other.ID(), 0, 20)
	wantStatus(t, err, 404, "")
}

func TestListReportsLastRun(t *testing.T) {
	svc, st := newService(fakePermission{admin: true})
	ran := st.AddSource(project, "b-ran", models.TypeMsSQL)
	st.AddSource(project, "a-never", models.TypeMsSQL)
	st.AddRun(ran.ID(), models.RunCompleted, nil)
	msg := "unreachable"
	st.AddRun(ran.ID(), models.RunFailed, &msg)

	sources, err := svc.List(t.Context(), actor, project, "")
	if err != nil || len(sources) != 2 {
		t.Fatalf("%+v, %v", sources, err)
	}
	if sources[0].LastRunStatus != nil || sources[0].LastRunError != nil {
		t.Fatalf("never-run source: %+v", sources[0])
	}
	if *sources[1].LastRunStatus != models.RunFailed || *sources[1].LastRunError != "unreachable" {
		t.Fatalf("ran source: %+v", sources[1])
	}
}

func TestDeleteRemovesSource(t *testing.T) {
	svc, st := newService(fakePermission{admin: true})
	src := st.AddSource(project, "pg", models.TypePostgres)
	deleted, err := svc.Delete(t.Context(), actor, project, models.TypePostgres, src.ID())
	if err != nil || deleted.ID() != src.ID() {
		t.Fatalf("%+v, %v", deleted, err)
	}
	_, err = svc.Get(t.Context(), actor, project, models.TypePostgres, src.ID())
	wantStatus(t, err, 404, "")
}

func TestScanRefusedWhileRunning(t *testing.T) {
	svc, st := newService(fakePermission{admin: true})
	src := st.AddSource(project, "ad", models.TypeActiveDirectory)
	st.AddRun(src.ID(), models.RunRunning, nil)
	err := svc.TriggerScan(t.Context(), actor, project, models.TypeActiveDirectory, src.ID())
	wantStatus(t, err, 400, "A scan is already in progress for this source")
}

func TestDiscoveredAccountsCarryDependencies(t *testing.T) {
	svc, st := newService(fakePermission{admin: true})
	src := st.AddSource(project, "ad", models.TypeActiveDirectory)
	svcAccount := st.AddStaged(src.ID(), "svc-backup")
	st.AddStaged(src.ID(), "alice")
	st.AddDependency(svcAccount, "BackupService")

	accounts, total, err := svc.ListDiscovered(t.Context(), actor, project, src.ID(), models.Page{Limit: 20})
	if err != nil || total != 2 || len(accounts) != 2 {
		t.Fatalf("%+v, %d, %v", accounts, total, err)
	}
	if len(accounts[0].Dependencies) != 0 || len(accounts[1].Dependencies) != 1 || accounts[1].Dependencies[0].Name != "BackupService" {
		t.Fatalf("dependencies: %+v", accounts)
	}
}
