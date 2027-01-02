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
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

type recordedAudit struct{ events []service.AuditEvent }

func (a *recordedAudit) Record(_ context.Context, _ *auth.Identity, e service.AuditEvent) error {
	a.events = append(a.events, e)
	return nil
}

type recordedJob struct {
	name    string
	payload any
}

type recordedQueue struct{ jobs []recordedJob }

func (q *recordedQueue) Enqueue(_ context.Context, _ queue.Name, name string, payload any, _ queue.JobOptions) error {
	q.jobs = append(q.jobs, recordedJob{name, payload})
	return nil
}

type fakeLock struct{ busy bool }

func (l fakeLock) Lock(context.Context, uuid.UUID) (func(), error) {
	if l.busy {
		return nil, service.ErrFilterLockBusy
	}
	return func() {}, nil
}

type certFixture struct {
	svc   *service.Service
	store *pkisynctest.FakeStore
	perms *perms
	audit *recordedAudit
	queue *recordedQueue
	app   pkisynctest.ApplicationFixture
	sync  models.Sync
}

func setupCertificates(t *testing.T, lockBusy bool) *certFixture {
	t.Helper()
	fake := pkisynctest.NewFakeStore()
	p := &perms{appAllowed: true, certRead: service.CertificateRead{Unrestricted: true}}
	f := &certFixture{store: fake, perms: p, audit: &recordedAudit{}, queue: &recordedQueue{}}
	f.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake, Permission: p, Audit: f.audit, Queue: f.queue, FilterLock: fakeLock{busy: lockBusy},
		Tx: pgtx.NewInMemoryRunner(service.Stores{Syncs: fake}, fake.Snapshot),
	})
	f.app = pkisynctest.ApplicationFixture{Application: models.Application{ID: uuid.New(), ProjectID: "project", Name: "web"}, ProfileIDs: []uuid.UUID{uuid.New()}}
	fake.AddApplication(f.app)
	f.sync = pkisynctest.NewSync("project", "edge", models.DestAzureKeyVault, time.Now())
	f.sync.ApplicationID = &f.app.ID
	f.sync.IsAutoSyncEnabled = true
	f.sync.SyncOptions["certificateNameSchema"] = "infisical-{{certificateId}}"
	f.sync.Filters = &models.Filters{CertificateOrderIDs: []uuid.UUID{}}
	fake.AddSync(f.sync)
	return f
}

func (f *certFixture) cert(name string) pkisynctest.CertificateFixture {
	c := pkisynctest.NewCertificate(f.app, name)
	f.store.AddStandaloneCertificate(c)
	return c
}

func (f *certFixture) state(t *testing.T) (*models.Filters, []models.CertificateLink) {
	t.Helper()
	s, err := f.store.FindByID(t.Context(), f.sync.ID)
	require.NoError(t, err)
	links, err := f.store.ListLinks(t.Context(), f.sync.ID)
	require.NoError(t, err)
	return s.Filters, links
}

func requireError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.True(t, errors.As(err, &e), "%v", err)
	require.Equal(t, status, e.Status)
	require.Equal(t, message, e.Message)
}

func TestAddCertificates_LinksOrdersAuditsAndQueuesSync(t *testing.T) {
	f := setupCertificates(t, false)
	a, b := f.cert("a.example.com"), f.cert("b.example.com")

	added, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{b.ID, a.ID})
	require.NoError(t, err)
	require.Len(t, added, 2)

	filters, links := f.state(t)
	require.Equal(t, []uuid.UUID{b.OrderID, a.OrderID}, filters.CertificateOrderIDs)
	require.Len(t, links, 2)
	require.Equal(t, []service.AuditEventType{service.AuditLinkCertificates, service.AuditUpdate},
		[]service.AuditEventType{f.audit.events[0].Type, f.audit.events[1].Type})
	require.Len(t, f.queue.jobs, 1)
	require.Equal(t, queue.JobPkiSyncSyncCertificates, f.queue.jobs[0].name)

	again, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{a.ID})
	require.NoError(t, err)
	require.Empty(t, again)
	require.Len(t, f.audit.events, 2, "an unchanged order list records nothing")
}

func TestRemoveCertificates_UnlinksAndQueuesDestinationRemoval(t *testing.T) {
	f := setupCertificates(t, false)
	a, b := f.cert("a.example.com"), f.cert("b.example.com")
	_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{a.ID, b.ID})
	require.NoError(t, err)

	removed, err := f.svc.RemoveCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{a.ID})
	require.NoError(t, err)
	require.Equal(t, 1, removed)
	filters, links := f.state(t)
	require.Equal(t, []uuid.UUID{b.OrderID}, filters.CertificateOrderIDs)
	require.Len(t, links, 1)
	last := f.audit.events[len(f.audit.events)-2]
	require.Equal(t, service.AuditUnlinkCertificates, last.Type)
	require.False(t, last.RemovedFromDestination)
}

func TestAddCertificates_Rejections_LeaveStateUnchanged(t *testing.T) {
	f := setupCertificates(t, false)
	live := f.cert("live.example.com")
	deleted := pkisynctest.NewCertificate(f.app, "gone.example.com")
	now := time.Now()
	deleted.DeletedAt = &now
	f.store.AddStandaloneCertificate(deleted)
	renewed := pkisynctest.NewCertificate(f.app, "old.example.com")
	renewedBy := uuid.New()
	renewed.RenewedByCertificateID = &renewedBy
	f.store.AddStandaloneCertificate(renewed)
	otherApp := pkisynctest.ApplicationFixture{Application: models.Application{ID: uuid.New(), ProjectID: "project"}}
	outside := pkisynctest.NewCertificate(otherApp, "outside.example.com")
	f.store.AddStandaloneCertificate(outside)
	missing := uuid.New()

	beforeFilters, beforeLinks := f.state(t)
	cases := []struct {
		name    string
		ids     []uuid.UUID
		status  int
		message string
	}{
		{"missing", []uuid.UUID{live.ID, missing}, 404, "Certificates not found: " + missing.String()},
		{"outside the application", []uuid.UUID{outside.ID}, 404, "Certificates not found in this Application: " + outside.ID.String()},
		{"deleted", []uuid.UUID{deleted.ID}, 400, "Deleted certificates can't be synced: 'gone.example.com'. Remove them and try again."},
		{"order without a live certificate", []uuid.UUID{renewed.ID}, 400, "Certificate orders with no active certificate cannot be synced: 'old.example.com'"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, tc.ids)
			requireError(t, err, tc.status, tc.message)
			filters, links := f.state(t)
			require.Equal(t, beforeFilters, filters)
			require.Equal(t, beforeLinks, links)
		})
	}
	require.Empty(t, f.audit.events)
	require.Empty(t, f.queue.jobs)
}

func TestAddCertificates_SyncRules(t *testing.T) {
	t.Run("not in an application", func(t *testing.T) {
		f := setupCertificates(t, false)
		s := pkisynctest.NewSync("project", "bare", models.DestAzureKeyVault, time.Now())
		f.store.AddSync(s)
		_, err := f.svc.AddCertificates(t.Context(), actor, s.ID, []uuid.UUID{uuid.New()})
		require.Error(t, err)
	})
	t.Run("no filters", func(t *testing.T) {
		f := setupCertificates(t, false)
		f.sync.Filters = nil
		f.store.AddSync(f.sync)
		_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{f.cert("a").ID})
		requireError(t, err, 400, "This PKI sync has no filters, so certificates cannot be attached one at a time. Set its filters instead.")
	})
	t.Run("selects by profile", func(t *testing.T) {
		f := setupCertificates(t, false)
		f.sync.Filters = &models.Filters{ProfileIDs: f.app.ProfileIDs}
		f.store.AddSync(f.sync)
		_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{f.cert("a").ID})
		requireError(t, err, 400, "This PKI sync selects certificates by another filter, so they cannot be attached one at a time. Edit its filters instead.")
	})
	t.Run("application permission denied", func(t *testing.T) {
		f := setupCertificates(t, false)
		f.perms.appAllowed = false
		_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{f.cert("a").ID})
		requireError(t, err, 403, "User has insufficient privileges")
	})
	t.Run("filter lock busy", func(t *testing.T) {
		f := setupCertificates(t, true)
		c := f.cert("a")
		before, links := f.state(t)
		_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{c.ID})
		requireError(t, err, 400, "Another change to this PKI sync's certificates is still being applied. Try again in a moment.")
		after, afterLinks := f.state(t)
		require.Equal(t, before, after)
		require.Equal(t, links, afterLinks)
	})
	t.Run("hidden certificate", func(t *testing.T) {
		f := setupCertificates(t, false)
		c := f.cert("a")
		f.perms.certRead = service.CertificateRead{}
		_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{c.ID})
		requireError(t, err, 403, "You are not allowed to read on certificates")
	})
}

func TestAddCertificates_DestinationCap(t *testing.T) {
	f := setupCertificates(t, false)
	f.sync.Destination = models.DestAwsElasticLoadBalancer
	f.store.AddSync(f.sync)
	var ids []uuid.UUID
	for _, name := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z"} {
		ids = append(ids, f.cert(name).ID)
	}
	_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, ids)
	if err == nil {
		filters, _ := f.state(t)
		require.Len(t, filters.CertificateOrderIDs, len(ids), "destination holds every certificate")
		return
	}
	var e *errutil.Error
	require.True(t, errors.As(err, &e))
	require.Equal(t, 400, e.Status)
	filters, links := f.state(t)
	require.Empty(t, filters.CertificateOrderIDs)
	require.Empty(t, links)
}

func TestPreviewFilters(t *testing.T) {
	f := setupCertificates(t, false)
	a, b := f.cert("a.example.com"), f.cert("b.example.com")
	_, err := f.svc.AddCertificates(t.Context(), actor, f.sync.ID, []uuid.UUID{a.ID})
	require.NoError(t, err)

	preview, err := f.svc.PreviewFilters(t.Context(), actor, service.PreviewInput{
		SyncID: &f.sync.ID, Filters: &models.Filters{CertificateOrderIDs: []uuid.UUID{b.OrderID}}, Limit: 100,
	})
	require.NoError(t, err)
	require.Equal(t, 1, preview.MatchedCount)
	require.Equal(t, b.ID, preview.Certificates[0].ID)
	require.Equal(t, []models.CertificateRef{{ID: a.ID, CommonName: "a.example.com"}}, preview.ToUnlink)
	require.True(t, preview.WillRemoveFromDestination)

	byApp, err := f.svc.PreviewFilters(t.Context(), actor, service.PreviewInput{ApplicationID: &f.app.ID, Limit: 100})
	require.NoError(t, err)
	require.Equal(t, 0, byApp.MatchedCount)
	require.Empty(t, byApp.Certificates)

	_, err = f.svc.PreviewFilters(t.Context(), actor, service.PreviewInput{Limit: 100})
	requireError(t, err, 400, "Provide either pkiSyncId or applicationId.")
	missing := uuid.New()
	_, err = f.svc.PreviewFilters(t.Context(), actor, service.PreviewInput{ApplicationID: &missing, Limit: 100})
	requireError(t, err, 404, "Application not found")
	_, err = f.svc.PreviewFilters(t.Context(), actor, service.PreviewInput{SyncID: &missing, Limit: 100})
	requireError(t, err, 404, "PKI sync not found")
	outside := uuid.New()
	_, err = f.svc.PreviewFilters(t.Context(), actor, service.PreviewInput{ApplicationID: &f.app.ID, Filters: &models.Filters{ProfileIDs: []uuid.UUID{outside}}, Limit: 100})
	requireError(t, err, 404, "Certificate profiles not found in this Application: "+outside.String())
}

func TestSearchCertificateOrders(t *testing.T) {
	f := setupCertificates(t, false)
	a := f.cert("a.example.com")
	orders, err := f.svc.SearchCertificateOrders(t.Context(), actor, service.OrderSearchInput{SyncID: &f.sync.ID, CertificateOrderIDs: []uuid.UUID{a.OrderID}})
	require.NoError(t, err)
	require.Equal(t, []models.CertificateOrder{{OrderID: a.OrderID, CommonName: "a.example.com"}}, orders)

	bare := pkisynctest.NewSync("project", "bare", models.DestAzureKeyVault, time.Now())
	f.store.AddSync(bare)
	orders, err = f.svc.SearchCertificateOrders(t.Context(), actor, service.OrderSearchInput{SyncID: &bare.ID, CertificateOrderIDs: []uuid.UUID{a.OrderID}})
	require.NoError(t, err)
	require.Empty(t, orders)

	f.perms.appAllowed = false
	_, err = f.svc.SearchCertificateOrders(t.Context(), actor, service.OrderSearchInput{ApplicationID: &f.app.ID})
	requireError(t, err, 403, "User has insufficient privileges")
}
