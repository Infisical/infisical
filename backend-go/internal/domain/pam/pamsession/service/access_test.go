package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeConnector struct {
	err   error
	calls []service.ConnectInput
}

func (c *fakeConnector) Connect(_ context.Context, in service.ConnectInput) (*service.GatewayConnection, error) {
	c.calls = append(c.calls, in)
	if c.err != nil {
		return nil, c.err
	}
	return &service.GatewayConnection{GatewayID: in.GatewayID.String(), RelayHost: "relay:8443", GatewayClientCertificate: "cert"}, nil
}

type fixedLimits struct{ values service.LaunchLimitValues }

func (l fixedLimits) PamLaunchLimits(context.Context, uuid.UUID) (service.LaunchLimitValues, error) {
	return l.values, nil
}

type fixedActors struct{}

func (fixedActors) Describe(context.Context, *auth.Identity) (string, string, error) {
	return "a@b.c", "Ada Lovelace", nil
}

type accessEnv struct {
	*env
	connector *fakeConnector
	queue     *fakeQueue
	gatewayID uuid.UUID
	actor     *auth.Identity
}

func newAccessEnv(t *testing.T) *accessEnv {
	t.Helper()
	e := &accessEnv{env: newEnv(t), connector: &fakeConnector{}, queue: &fakeQueue{}, gatewayID: uuid.New()}
	e.actor = userActor(uuid.New())
	e.deps.Connector = e.connector
	e.deps.Limits = fixedLimits{}
	e.deps.Actors = fixedActors{}
	e.deps.Queue = e.queue
	folder := "prod"
	e.accounts.account.ID = uuid.New()
	e.accounts.account.FolderName = &folder
	e.accounts.account.GatewayID = &e.gatewayID
	e.gateways[e.gatewayID] = &service.GatewayStatus{OrgID: e.actor.OrgID, Name: "gw"}
	return e
}

func (e *accessEnv) access(in service.AccessInput) (*service.AccessResult, error) {
	if in.Path == "" {
		in.Path = "prod/db"
	}
	return e.svc.Access(context.Background(), e.actor, in)
}

func (e *accessEnv) assertNoSession(t *testing.T) {
	t.Helper()
	if len(e.queue.jobs) != 0 || len(e.connector.calls) != 0 {
		t.Fatalf("launch side effects: jobs=%d connects=%d", len(e.queue.jobs), len(e.connector.calls))
	}
}

func ptr(s string) *string { return &s }

func TestAccessLaunchesGatewaySession(t *testing.T) {
	e := newAccessEnv(t)
	e.accounts.account.TemplatePolicies = map[string]any{"max-session-duration": float64(7200)}

	res, err := e.access(service.AccessInput{Duration: ptr("30m"), Reason: ptr("  incident 42  ")})
	if err != nil {
		t.Fatal(err)
	}
	if res.SessionDuration != 30*time.Minute || res.Connection == nil || res.Connection.RelayHost != "relay:8443" {
		t.Fatalf("result %+v", res)
	}
	rec, ok := e.store.Get(res.SessionID)
	if !ok || rec.Status != models.StatusActive || rec.GatewayID == nil || *rec.GatewayID != e.gatewayID {
		t.Fatalf("session %+v", rec)
	}
	if rec.Reason == nil || *rec.Reason != "incident 42" || rec.ActorName != "Ada Lovelace" || rec.SelectedHost == nil || *rec.SelectedHost != "db.internal" {
		t.Fatalf("session fields %+v", rec)
	}
	if !rec.ExpiresAt.Equal(e.now.Add(30 * time.Minute)) {
		t.Fatalf("expires %v", rec.ExpiresAt)
	}
	if len(e.queue.jobs) != 1 || e.queue.jobs[0].opts.JobID != "pam-session-expiration-"+res.SessionID.String() {
		t.Fatalf("jobs %+v", e.queue.jobs)
	}
	if c := e.connector.calls[0]; c.Host != "db.internal" || c.Port != 5432 || c.Duration != 30*time.Minute || c.AccountType != "postgres" {
		t.Fatalf("connect %+v", c)
	}
	if e.perm.checked[0] != service.ActionLaunchSessions {
		t.Fatalf("checked %v", e.perm.checked)
	}
}

func TestAccessCapsDurationAtPolicyMaximum(t *testing.T) {
	e := newAccessEnv(t)
	e.accounts.account.TemplatePolicies = map[string]any{"max-session-duration": float64(900)}
	res, err := e.access(service.AccessInput{Duration: ptr("4h")})
	if err != nil {
		t.Fatal(err)
	}
	if res.SessionDuration != 15*time.Minute {
		t.Fatalf("duration %v", res.SessionDuration)
	}
}

func TestAccessRejectsBadPath(t *testing.T) {
	for _, path := range []string{"db", "/db", "prod/"} {
		e := newAccessEnv(t)
		_, err := e.access(service.AccessInput{Path: path})
		assertErr(t, err, 400, "Path must be in the format 'folderName/accountName'")
		e.assertNoSession(t)
	}
}

func TestAccessMissingAccount(t *testing.T) {
	e := newAccessEnv(t)
	e.accounts.missing = true
	_, err := e.access(service.AccessInput{Path: "prod/nope"})
	assertErr(t, err, 404, "Account 'nope' not found in folder 'prod'")
	if len(e.perm.checked) != 0 {
		t.Fatal("permission must be checked after the lookup")
	}
}

func TestAccessRefusals(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(e *accessEnv)
		in     service.AccessInput
		status int
		msg    string
	}{
		{"permission", func(e *accessEnv) { e.perm.denyWith = errutil.Forbidden("nope") }, service.AccessInput{}, 403, "nope"},
		{"invalid duration", nil, service.AccessInput{Duration: ptr("soon")}, 400, "Invalid duration format"},
		{"reason required", func(e *accessEnv) { e.accounts.account.TemplatePolicies = map[string]any{"require-reason": true} },
			service.AccessInput{Reason: ptr("   ")}, 400, "A reason is required to access this account"},
		{"identity with mfa", func(e *accessEnv) {
			e.accounts.account.TemplatePolicies = map[string]any{"require-mfa": true}
			e.actor.Actor = auth.ActorTypeIdentity
		}, service.AccessInput{}, 403, "This account requires MFA verification, which machine identities cannot perform. Remove the MFA policy from the account's template to allow machine identity access."},
		{"cli quota", func(e *accessEnv) {
			e.deps.Limits = fixedLimits{values: service.LaunchLimitValues{CLISessionsPerUser: new(int)}}
		}, service.AccessInput{}, 400, "You already have the maximum of 0 active PAM CLI sessions. Close a session you no longer need, or wait for one to expire, before starting another."},
		{"no gateway", func(e *accessEnv) { e.accounts.account.GatewayID = nil }, service.AccessInput{}, 400, "Gateway not configured for this account"},
		{"gateway of another org", func(e *accessEnv) { e.gateways[e.gatewayID].OrgID = uuid.New() }, service.AccessInput{}, 404, ""},
		{"windows without external recording", func(e *accessEnv) { e.accounts.account.AccountType = "windows" }, service.AccessInput{}, 400,
			"External recording storage (S3 or Azure Blob Storage) must be configured on this account's template before it can be launched"},
		{"approval", func(e *accessEnv) { e.accounts.account.TemplatePolicies = map[string]any{"requires-approval": true} }, service.AccessInput{}, 501, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newAccessEnv(t)
			if c.setup != nil {
				c.setup(e)
			}
			_, err := e.access(c.in)
			assertErr(t, err, c.status, c.msg)
			e.assertNoSession(t)
		})
	}
}

func TestAccessRemovesSessionWhenGatewayConnectionFails(t *testing.T) {
	e := newAccessEnv(t)
	e.connector.err = errors.New("relay down")
	_, err := e.access(service.AccessInput{})
	if err == nil {
		t.Fatal("want error")
	}
	if len(e.connector.calls) != 1 {
		t.Fatalf("connects %d", len(e.connector.calls))
	}
	sessionID := e.connector.calls[0].SessionID
	if _, ok := e.store.Get(sessionID); ok {
		t.Fatal("failed launch must not leave a session behind")
	}
}

func TestAccessRefusesGatewayThatNeverConnected(t *testing.T) {
	e := newAccessEnv(t)
	e.gateways[e.gatewayID].NeverConnected = true
	_, err := e.access(service.AccessInput{})
	assertErr(t, err, 400, "Gateway 'gw' has never connected to Infisical. Start the gateway and try again.")
	if len(e.connector.calls) != 0 || len(e.queue.jobs) != 1 {
		t.Fatalf("connects=%d jobs=%d", len(e.connector.calls), len(e.queue.jobs))
	}
}
