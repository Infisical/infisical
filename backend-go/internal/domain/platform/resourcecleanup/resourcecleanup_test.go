package resourcecleanup_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/resourcecleanup"
	"github.com/infisical/api/internal/platform/cron"
)

// ops records every operation the jobs call, in order, and can fail one.
type ops struct {
	calls           []string
	failOn          string
	expiredRequests int
}

func (o *ops) call(name string) error {
	o.calls = append(o.calls, name)
	if name == o.failOn {
		return errors.New(name + " failed")
	}
	return nil
}

type named struct {
	o      *ops
	prefix string
}

func (n named) PruneExpiredClientSecrets(context.Context) error  { return n.o.call("clientSecrets") }
func (n named) PruneExpiredSharedSecrets(context.Context) error  { return n.o.call("sharedSecrets") }
func (n named) PruneExpiredSecretRequests(context.Context) error { return n.o.call("secretRequests") }
func (n named) PruneExpiredNotifications(context.Context) error  { return n.o.call("notifications") }
func (n named) PruneExpiredKeys(context.Context) error           { return n.o.call("keyValues") }
func (n named) PruneExpiredTransactions(context.Context) error   { return n.o.call("scep") }
func (n named) PruneExpired(context.Context) error               { return n.o.call("deviceVerifications") }
func (n named) PruneExpiredRevocations(context.Context) error    { return n.o.call("revocations") }
func (n named) PruneExpiredTokens(context.Context) error         { return n.o.call("accessTokens") }
func (n named) PruneExcessVersions(context.Context) error        { return n.o.call(n.prefix + "excess") }
func (n named) PruneOrphanedVersions(context.Context) error      { return n.o.call(n.prefix + "orphaned") }
func (n named) NotifyExpiringTokens(context.Context) error       { return n.o.call(n.prefix + "expiring") }
func (n named) NotifyInvitedUsers(context.Context) error         { return n.o.call("invitations") }
func (n named) CheckVolumeMigrationAlert(context.Context) error  { return n.o.call("auditVolume") }
func (n named) ExpireOverdueGrants(context.Context) error        { return n.o.call("grants") }
func (n named) MarkExpiredApprovalRequests(context.Context) error {
	return n.o.call("certificateRequests")
}
func (n named) QueueFolderlessHoneyTokenCleanup(context.Context) error {
	return n.o.call("honeyTokens")
}
func (n named) DeleteSecretsOfEndedSessions(context.Context) error { return n.o.call("vaultSecrets") }
func (n named) DeleteFilesOfEndedSessions(context.Context) error   { return n.o.call("vaultFiles") }
func (n named) ExpireOverdueRequests(context.Context) (int, error) {
	return n.o.expiredRequests, n.o.call("approvalRequests")
}

func allJobs(o *ops) *resourcecleanup.Jobs {
	n := named{o: o}
	return &resourcecleanup.Jobs{
		DailyCleanup: resourcecleanup.DailyCleanup{
			ClientSecrets: n, SharedSecrets: n, Notifications: n, KeyValues: n,
			ScepTransactions: n, DeviceVerifications: n, TokenRevocations: n,
		},
		SecretVersionCleanup: resourcecleanup.SecretVersionCleanup{
			SecretVersions:   named{o: o, prefix: "v1:"},
			SecretVersionsV2: named{o: o, prefix: "v2:"},
			FolderVersions:   named{o: o, prefix: "folder:"},
		},
		DailyNotification: resourcecleanup.DailyNotification{
			ServiceTokens: named{o: o, prefix: "serviceToken:"},
			ScimTokens:    named{o: o, prefix: "scim:"},
			Invitations:   n, AuditLogStorage: n,
		},
		FrequentCleanup: resourcecleanup.FrequentCleanup{
			AccessTokens: n, Approvals: n, CertificateRequests: n, HoneyTokens: n,
			AgentVaultSecrets: n, AgentVaultFiles: n,
		},
	}
}

type registrar struct {
	jobs map[string]cron.Job
	err  error
}

func (r *registrar) Register(job cron.Job) error {
	if r.err != nil {
		return r.err
	}
	if r.jobs == nil {
		r.jobs = map[string]cron.Job{}
	}
	r.jobs[job.Name] = job
	return nil
}

func discard() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestRegister_ProductionSchedules(t *testing.T) {
	reg := &registrar{}
	if err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{}, allJobs(&ops{})); err != nil {
		t.Fatalf("Register: %v", err)
	}
	want := []struct {
		name, pattern string
		timeout, ttl  time.Duration
	}{
		{cron.JobDailyResourceCleanup, "30 0 * * *", 15 * time.Minute, 72 * time.Hour},
		{cron.JobDailySecretVersionCleanup, "30 1 * * *", 45 * time.Minute, 72 * time.Hour},
		{cron.JobDailyResourceNotification, "0 0 * * *", 15 * time.Minute, 72 * time.Hour},
		{cron.JobFrequentResourceCleanup, "0 * * * *", 10 * time.Minute, 24 * time.Hour},
	}
	if len(reg.jobs) != len(want) {
		t.Fatalf("registered %d jobs, want %d", len(reg.jobs), len(want))
	}
	for _, w := range want {
		job, ok := reg.jobs[w.name]
		if !ok {
			t.Fatalf("%s not registered", w.name)
		}
		if job.Pattern != w.pattern || job.HandlerTimeout != w.timeout || job.LeaseDuration != w.timeout || job.RunHashTTL != w.ttl || job.Disabled {
			t.Errorf("%s = %+v", w.name, job)
		}
	}
}

func TestRegister_DevelopmentModeRunsEveryFiveMinutes(t *testing.T) {
	reg := &registrar{}
	if err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{DevelopmentMode: true}, allJobs(&ops{})); err != nil {
		t.Fatalf("Register: %v", err)
	}
	for name, job := range reg.jobs {
		if job.Pattern != "*/5 * * * *" || job.HandlerTimeout != 5*time.Minute || job.LeaseDuration != 5*time.Minute {
			t.Errorf("%s = %+v", name, job)
		}
	}
}

func TestRegister_SecondaryInstanceDisablesEveryJob(t *testing.T) {
	reg := &registrar{}
	if err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{IsSecondaryInstance: true}, allJobs(&ops{})); err != nil {
		t.Fatalf("Register: %v", err)
	}
	for name, job := range reg.jobs {
		if !job.Disabled {
			t.Errorf("%s is enabled on a secondary instance", name)
		}
	}
}

func TestHandlers_UnwiredOperationsAreSkipped(t *testing.T) {
	o := &ops{expiredRequests: 1}
	n := named{o: o}
	jobs := &resourcecleanup.Jobs{
		DailyCleanup:         resourcecleanup.DailyCleanup{SharedSecrets: n, TokenRevocations: n},
		SecretVersionCleanup: resourcecleanup.SecretVersionCleanup{SecretVersionsV2: named{o: o, prefix: "v2:"}},
		FrequentCleanup:      resourcecleanup.FrequentCleanup{Approvals: n, AgentVaultFiles: n},
	}
	reg := &registrar{}
	if err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{}, jobs); err != nil {
		t.Fatal(err)
	}
	if len(reg.jobs) != 4 {
		t.Fatalf("registered %d jobs, want 4", len(reg.jobs))
	}
	for _, name := range []string{
		cron.JobDailyResourceCleanup, cron.JobDailySecretVersionCleanup,
		cron.JobDailyResourceNotification, cron.JobFrequentResourceCleanup,
	} {
		if err := reg.jobs[name].Handler(context.Background()); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	want := []string{"sharedSecrets", "secretRequests", "revocations", "v2:orphaned", "v2:excess", "approvalRequests", "grants", "vaultFiles"}
	if !slices.Equal(o.calls, want) {
		t.Fatalf("calls = %v\nwant    %v", o.calls, want)
	}
}

func TestRegister_RegistrarErrorIsReturned(t *testing.T) {
	reg := &registrar{err: errors.New("bad pattern")}
	err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{}, allJobs(&ops{}))
	if err == nil || !errors.Is(err, reg.err) {
		t.Fatalf("err = %v", err)
	}
}

func TestHandlers_RunOperationsInOrder(t *testing.T) {
	cases := []struct {
		job             string
		expiredRequests int
		want            []string
	}{
		{cron.JobDailyResourceCleanup, 0, []string{"clientSecrets", "sharedSecrets", "secretRequests", "notifications", "keyValues", "scep", "deviceVerifications", "revocations"}},
		{cron.JobDailySecretVersionCleanup, 0, []string{"v2:orphaned", "v1:excess", "v2:excess", "folder:excess"}},
		{cron.JobDailyResourceNotification, 0, []string{"serviceToken:expiring", "scim:expiring", "invitations", "auditVolume"}},
		{cron.JobFrequentResourceCleanup, 0, []string{"accessTokens", "approvalRequests", "grants", "honeyTokens", "vaultSecrets", "vaultFiles"}},
		{cron.JobFrequentResourceCleanup, 2, []string{"accessTokens", "approvalRequests", "certificateRequests", "grants", "honeyTokens", "vaultSecrets", "vaultFiles"}},
	}
	for _, tc := range cases {
		t.Run(tc.job, func(t *testing.T) {
			o := &ops{expiredRequests: tc.expiredRequests}
			reg := &registrar{}
			if err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{}, allJobs(o)); err != nil {
				t.Fatal(err)
			}
			if err := reg.jobs[tc.job].Handler(context.Background()); err != nil {
				t.Fatalf("handler: %v", err)
			}
			if !slices.Equal(o.calls, tc.want) {
				t.Fatalf("calls = %v\nwant    %v", o.calls, tc.want)
			}
		})
	}
}

func TestHandlers_FailedStepAbortsTheRun(t *testing.T) {
	cases := []struct {
		job, failOn string
		want        []string
	}{
		{cron.JobDailyResourceCleanup, "secretRequests", []string{"clientSecrets", "sharedSecrets", "secretRequests"}},
		{cron.JobDailySecretVersionCleanup, "v1:excess", []string{"v2:orphaned", "v1:excess"}},
		{cron.JobDailyResourceNotification, "scim:expiring", []string{"serviceToken:expiring", "scim:expiring"}},
		{cron.JobFrequentResourceCleanup, "approvalRequests", []string{"accessTokens", "approvalRequests"}},
		{cron.JobFrequentResourceCleanup, "certificateRequests", []string{"accessTokens", "approvalRequests", "certificateRequests"}},
	}
	for _, tc := range cases {
		t.Run(tc.job+"/"+tc.failOn, func(t *testing.T) {
			o := &ops{failOn: tc.failOn, expiredRequests: 1}
			reg := &registrar{}
			if err := resourcecleanup.Register(context.Background(), reg, discard(), resourcecleanup.Config{}, allJobs(o)); err != nil {
				t.Fatal(err)
			}
			if err := reg.jobs[tc.job].Handler(context.Background()); err == nil {
				t.Fatal("handler succeeded")
			}
			if !slices.Equal(o.calls, tc.want) {
				t.Fatalf("calls = %v\nwant    %v", o.calls, tc.want)
			}
		})
	}
}
