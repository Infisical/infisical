package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/blocklist/models"
	"github.com/infisical/api/internal/domain/platform/blocklist/service"
)

const orgID = "6f1c6c2e-8d0a-4a7e-9a55-1d2f3b4c5d6e"

const orgFeed = `{"entries":[{"id":"c1","type":"org_id","value":"` + orgID + `","message":"Blocked for abuse","expires_at":null}]}`

var errUnavailable = errors.New("License Server unavailable")

// scriptedSource answers each call with the next reply; the last reply repeats.
type scriptedSource struct {
	mu      sync.Mutex
	replies []any
}

func (s *scriptedSource) Blocklist(context.Context) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	reply := s.replies[0]
	if len(s.replies) > 1 {
		s.replies = s.replies[1:]
	}
	switch r := reply.(type) {
	case error:
		return nil, r
	case string:
		return json.RawMessage(r), nil
	}
	return nil, nil
}

func build(t *testing.T, replies ...any) *service.Service {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{Source: &scriptedSource{replies: replies}, IsCloud: true})
	svc.Load(t.Context())
	return svc
}

func orgSubject() models.Subject { return models.Subject{OrgIDs: []string{orgID}} }

func TestRefresh_BlocksWhatTheLicenseServerLists(t *testing.T) {
	svc := build(t, orgFeed)

	match := svc.FindBlock(orgSubject())

	if match == nil || *match != (models.Match{Scope: models.ScopeOrganization, Message: "Blocked for abuse"}) {
		t.Fatalf("got %+v", match)
	}
}

func TestRefresh_KeepsLastListWhenRefreshFails(t *testing.T) {
	svc := build(t, orgFeed, errUnavailable)

	err := svc.Refresh(t.Context())

	if !errors.Is(err, errUnavailable) {
		t.Fatalf("want the source's error, got %v", err)
	}
	if svc.FindBlock(orgSubject()) == nil {
		t.Fatal("the last list was dropped")
	}
}

func TestRefresh_KeepsLastListWhenReplyHasNoEntries(t *testing.T) {
	svc := build(t, orgFeed, `{"request_id":"req-1"}`)

	if err := svc.Refresh(t.Context()); err == nil {
		t.Fatal("want an error for a reply without entries")
	}
	if svc.FindBlock(orgSubject()) == nil {
		t.Fatal("the last list was dropped")
	}
}

func TestRefresh_LiftsBlockNoLongerListed(t *testing.T) {
	svc := build(t, orgFeed, `{"entries":[]}`)

	if err := svc.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}

	if match := svc.FindBlock(orgSubject()); match != nil {
		t.Fatalf("got %+v", match)
	}
}

func TestRefresh_KeepsListWithoutCloudConnection(t *testing.T) {
	svc := build(t, orgFeed, nil)

	if err := svc.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}

	if svc.FindBlock(orgSubject()) == nil {
		t.Fatal("the list was dropped")
	}
}

func TestParseFeed_SkipsEntriesItCannotRead(t *testing.T) {
	raw := `{"entries":[
		{"id":"e1","type":"email_domain","value":"Acme.test","message":null,"expires_at":"2026-12-01T00:00:00Z"},
		{"id":"e2","type":"ip_range","value":"10.0.0.0/8","message":null,"expires_at":null},
		{"id":"e3","type":"org_id","value":"","message":null,"expires_at":null},
		{"id":"e4","type":"org_id","value":"` + orgID + `","message":"Unpaid","expires_at":null}
	],"request_id":"req-1"}`

	entries, skipped, err := service.ParseFeed(json.RawMessage(raw))

	if err != nil || skipped != 2 || len(entries) != 2 {
		t.Fatalf("entries=%+v skipped=%d err=%v", entries, skipped, err)
	}
	wantExpiry := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	if e := entries[0]; e.ID != "e1" || e.Type != models.EntryTypeEmailDomain || e.Value != "acme.test" || e.ExpiresAt == nil || !e.ExpiresAt.Equal(wantExpiry) {
		t.Fatalf("first entry: %+v", e)
	}
	if e := entries[1]; e.ID != "e4" || e.Message != "Unpaid" || e.ExpiresAt != nil {
		t.Fatalf("second entry: %+v", e)
	}
}

func TestParseFeed_UsesLicenseServerExpiryFormat(t *testing.T) {
	const raw = `{"entries":[
		{"id":"compact","type":"user_id","value":"first","expires_at":"2026-12-01T01:30:00+0130"},
		{"id":"minute","type":"user_id","value":"second","expires_at":"2026-12-01T01:30+01:30"},
		{"id":"invalid","type":"user_id","value":"third","expires_at":"2026-12-01T1:30:00,5Z"}
	]}`
	entries, skipped, err := service.ParseFeed(json.RawMessage(raw))
	if err != nil || skipped != 1 || len(entries) != 2 {
		t.Fatalf("entries=%+v skipped=%d err=%v", entries, skipped, err)
	}
	want := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for _, entry := range entries {
		if entry.ExpiresAt == nil || !entry.ExpiresAt.Equal(want) {
			t.Fatalf("expiry for %s: got %v, want %v", entry.ID, entry.ExpiresAt, want)
		}
	}
}

type scheduledJob struct {
	name     string
	interval time.Duration
	task     func(context.Context) error
	stopped  chan struct{}
}

type fakeScheduler struct {
	mu   sync.Mutex
	jobs []*scheduledJob
}

func (f *fakeScheduler) start(name string, interval time.Duration, task func(context.Context) error) (func(), error) {
	job := &scheduledJob{name: name, interval: interval, task: task, stopped: make(chan struct{})}
	f.mu.Lock()
	f.jobs = append(f.jobs, job)
	f.mu.Unlock()
	return func() { close(job.stopped) }, nil
}

func (f *fakeScheduler) job(name string) *scheduledJob {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, job := range f.jobs {
		if job.name == name {
			return job
		}
	}
	return nil
}

func isStopped(job *scheduledJob) bool {
	select {
	case <-job.stopped:
		return true
	default:
		return false
	}
}

func TestStartBackgroundSync_OnlySchedulesRefreshAfterSuccessfulBootLoad(t *testing.T) {
	svc, scheduler := build(t, orgFeed), &fakeScheduler{}

	if _, err := svc.StartBackgroundSync(scheduler.start); err != nil {
		t.Fatal(err)
	}

	if len(scheduler.jobs) != 1 || scheduler.jobs[0].name != "cloud-blocklist-sync" || scheduler.jobs[0].interval != 5*time.Minute {
		t.Fatalf("jobs: %+v", scheduler.jobs)
	}
}

func TestStartBackgroundSync_RetriesAfterFailedBootLoadUntilLoaded(t *testing.T) {
	svc, scheduler := build(t, errUnavailable, orgFeed), &fakeScheduler{}
	if svc.FindBlock(orgSubject()) != nil {
		t.Fatal("a failed boot load must leave the list empty")
	}

	stop, err := svc.StartBackgroundSync(scheduler.start)
	if err != nil {
		t.Fatal(err)
	}
	retry := scheduler.job("cloud-blocklist-initial-load")
	if retry == nil || retry.interval != 30*time.Second {
		t.Fatalf("retry job: %+v", retry)
	}
	if err := retry.task(t.Context()); err != nil {
		t.Fatal(err)
	}

	select {
	case <-retry.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the retry job was not stopped after a successful load")
	}
	if svc.FindBlock(orgSubject()) == nil {
		t.Fatal("the list was not loaded by the retry")
	}
	stop()
}

func TestStartBackgroundSync_KeepsRetryingWhileLicenseServerIsDown(t *testing.T) {
	svc, scheduler := build(t, errUnavailable), &fakeScheduler{}
	stop, err := svc.StartBackgroundSync(scheduler.start)
	if err != nil {
		t.Fatal(err)
	}
	retry := scheduler.job("cloud-blocklist-initial-load")

	if err := retry.task(t.Context()); !errors.Is(err, errUnavailable) {
		t.Fatalf("want the source's error, got %v", err)
	}
	if isStopped(retry) {
		t.Fatal("the retry job stopped while the list is still not loaded")
	}

	stop()
	for _, job := range scheduler.jobs {
		if !isStopped(job) {
			t.Fatalf("%s still running after stop", job.name)
		}
	}
}

func TestStartBackgroundSync_DoesNothingWhenSelfHosted(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{Source: &scriptedSource{replies: []any{orgFeed}}})
	svc.Load(t.Context())
	scheduler := &fakeScheduler{}

	if _, err := svc.StartBackgroundSync(scheduler.start); err != nil {
		t.Fatal(err)
	}

	if len(scheduler.jobs) != 0 || svc.FindBlock(orgSubject()) != nil {
		t.Fatalf("jobs=%d, list loaded on a self-hosted instance", len(scheduler.jobs))
	}
}

func TestStartBackgroundSync_StopsBothJobsBeforeTheRetryRuns(t *testing.T) {
	svc, scheduler := build(t, errUnavailable), &fakeScheduler{}
	stop, err := svc.StartBackgroundSync(scheduler.start)
	if err != nil {
		t.Fatal(err)
	}
	stop()
	for _, name := range []string{"cloud-blocklist-sync", "cloud-blocklist-initial-load"} {
		if job := scheduler.job(name); job == nil || !isStopped(job) {
			t.Fatalf("%s was not scheduled and stopped", name)
		}
	}
}
