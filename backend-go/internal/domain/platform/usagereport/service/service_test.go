package service_test

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/usagereport/models"
	"github.com/infisical/api/internal/domain/platform/usagereport/service"
	usagereporttest "github.com/infisical/api/internal/domain/platform/usagereport/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeLicense struct{ offline bool }

func (l fakeLicense) HasOfflineLicenseKey() bool { return l.offline }
func (fakeLicense) LicenseID() string            { return "license-1" }

// countingStore fails the test's expectation that a rejected request reads nothing.
type countingStore struct {
	*usagereporttest.FakeStore
	reads int
}

func (s *countingStore) Usage(ctx context.Context) (*models.Usage, error) {
	s.reads++
	return s.FakeStore.Usage(ctx)
}

func newService(offline bool) (*service.Service, *countingStore) {
	store := &countingStore{FakeStore: usagereporttest.NewFakeStore()}
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: store, License: fakeLicense{offline},
		Now: func() time.Time { return time.Date(2026, 7, 21, 12, 0, 0, 0, time.UTC) },
	})
	return svc, store
}

var (
	superAdmin = &auth.Identity{Actor: auth.ActorTypeUser, IsSuperAdmin: true}
	member     = &auth.Identity{Actor: auth.ActorTypeUser}
)

func TestGenerate_SignsTheInstanceUsage(t *testing.T) {
	svc, store := newService(true)
	store.AddUser(usagereporttest.FakeUser{AuthMethods: []string{"email"}, SuperAdmin: true})
	store.AddUser(usagereporttest.FakeUser{Ghost: true})
	store.Other.TotalSecrets = 9

	report, err := svc.Generate(context.Background(), superAdmin)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if report.Filename() != "infisical-usage-report-license-1-2026-07-21.csv" {
		t.Fatalf("filename = %s", report.Filename())
	}
	lines := strings.Split(report.CSV(), "\n")
	if len(lines) != 2 || !strings.HasSuffix(lines[0], ",Users Auth email,Signature") || !strings.HasPrefix(lines[1], "1,1,0,0,9,") {
		t.Fatalf("csv = %q", report.CSV())
	}
	unsigned := strings.TrimSuffix(lines[0], ",Signature") + "\n" + strings.TrimSuffix(lines[1], ","+report.Signature())
	if !models.Verify(unsigned, report.Signature(), "license-1") {
		t.Fatal("signature does not verify")
	}
}

func TestGenerate_Rejections(t *testing.T) {
	cases := map[string]struct {
		actor   *auth.Identity
		offline bool
		status  int
		message string
	}{
		"not a super admin": {member, true, 403, "Requires elevated super admin privileges"},
		"no offline license": {superAdmin, false, 400,
			"Offline usage reports are not enabled. Usage reports are only available for self-hosted offline instances"},
		// The super admin check is the route guard, so it answers first.
		"neither": {member, false, 403, "Requires elevated super admin privileges"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			svc, store := newService(tc.offline)
			_, err := svc.Generate(context.Background(), tc.actor)
			var apiErr *errutil.Error
			if !errors.As(err, &apiErr) || apiErr.Status != tc.status || apiErr.Message != tc.message {
				t.Fatalf("err = %v", err)
			}
			if store.reads != 0 {
				t.Fatal("a rejected request read the usage counts")
			}
		})
	}
}

func TestGenerate_StoreFailure(t *testing.T) {
	svc, store := newService(true)
	store.Err = errors.New("db down")
	if _, err := svc.Generate(context.Background(), superAdmin); err == nil {
		t.Fatal("a failed count produced a report")
	}
}
