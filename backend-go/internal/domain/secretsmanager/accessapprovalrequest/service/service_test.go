package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/service"
	accessapprovalrequesttest "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type projects struct{ project *service.Project }

func (p projects) FindBySlug(_ context.Context, _ uuid.UUID, slug string) (*service.Project, error) {
	if p.project == nil || slug != "proj" {
		return nil, nil
	}
	return p.project, nil
}

func (p projects) FindByID(_ context.Context, id string) (*service.Project, error) {
	if p.project == nil || id != p.project.ID {
		return nil, nil
	}
	return p.project, nil
}

type roles struct{ noAccess bool }

func (r roles) OnlyNoAccess(context.Context, *auth.Identity, string) (bool, error) {
	return r.noAccess, nil
}

type reviews struct {
	step      *service.Step
	decisions []service.Decision
	expired   []string
	reasons   []string
}

func (r *reviews) CurrentStep(context.Context, string) (*service.Step, error) { return r.step, nil }

func (r *reviews) decide(status string) (*service.Decision, error) {
	d := service.Decision{ID: uuid.NewString(), Status: status, CreatedAt: time.Now()}
	r.decisions = append(r.decisions, d)
	return &d, nil
}

func (r *reviews) Approve(context.Context, *auth.Identity, string) (*service.Decision, error) {
	return r.decide("approved")
}

func (r *reviews) Reject(context.Context, *auth.Identity, string) (*service.Decision, error) {
	return r.decide("rejected")
}

func (r *reviews) BreakGlass(_ context.Context, _ *auth.Identity, _, reason string) (*service.Decision, error) {
	r.reasons = append(r.reasons, reason)
	return r.decide("approved")
}

func (r *reviews) ExpireIfOverdue(_ context.Context, id string) error {
	r.expired = append(r.expired, id)
	return nil
}

type checker struct {
	readAll         bool
	manageMemberFor string
}

func (c checker) CanReadApprovalRequests() bool { return c.readAll }

func (c checker) AssertReadApprovalRequests() error {
	if !c.readAll {
		return errutil.Forbidden("read")
	}
	return nil
}

func (c checker) AssertEditSecretApproval() error {
	if !c.readAll {
		return errutil.Forbidden("edit")
	}
	return nil
}

func (c checker) CanManageMemberPrivileges(userEmail string) bool {
	return c.manageMemberFor != "" && c.manageMemberFor == userEmail
}

type permissions struct{ checker *checker }

func (p permissions) Resolve(context.Context, *auth.Identity, string) (service.Checker, error) {
	return p.checker, nil
}

type policies struct{ list []*policymodels.Policy }

func (p policies) FindByID(_ context.Context, id string) (*policymodels.Policy, error) {
	for _, policy := range p.list {
		if policy.ID().String() == id {
			return policy, nil
		}
	}
	return nil, nil
}

type groups struct{ ids []string }

func (g groups) ActorGroupIDs(context.Context, *auth.Identity) ([]string, error) { return g.ids, nil }

// grants revokes a grant in the fake store the way the composition-root adapter does in Postgres.
type grants struct {
	store *accessapprovalrequesttest.FakeStore
	now   time.Time
}

func (g grants) RevokeActive(_ context.Context, grantID, revokedBy string) (bool, error) {
	return g.store.RevokeGrant(grantID, revokedBy, g.now), nil
}

func (p policies) FindForProject(context.Context, string) ([]*policymodels.Policy, error) {
	return p.list, nil
}

type environments struct{ list []service.Environment }

func (e environments) ListForProject(context.Context, string) ([]service.Environment, error) {
	return e.list, nil
}

type delegated struct {
	list         []service.DelegatedStatus
	delegatedIDs map[string]bool
	retried      []string
	cancelled    []string
	pending      bool
}

func (d *delegated) ListRequests(context.Context, []string) ([]service.DelegatedStatus, error) {
	return d.list, nil
}

func (d *delegated) IsDelegated(_ context.Context, id string) (bool, error) {
	return d.delegatedIDs[id], nil
}

func (d *delegated) Retry(_ context.Context, id string) (*service.DelegatedPolicy, error) {
	d.retried = append(d.retried, id)
	return &service.DelegatedPolicy{PolicyID: "delegated-policy", Type: "servicenow"}, nil
}

func (d *delegated) Cancel(_ context.Context, id string) (*service.Cancelled, error) {
	if !d.pending {
		return nil, nil
	}
	d.cancelled = append(d.cancelled, id)
	return &service.Cancelled{Status: "cancelled", UpdatedAt: time.Unix(0, 0)}, nil
}

type fixture struct {
	svc       *service.Service
	store     *accessapprovalrequesttest.FakeStore
	actor     *auth.Identity
	policy    *policymodels.Policy
	checker   *checker
	delegated *delegated
	roles     *roles
	reviews   *reviews
	plans     *plans
	approvals *approvals
	project   *service.Project
	approver  string
	member    string
	groupID   string
	now       time.Time
}

func payload(env, path string) json.RawMessage {
	return json.RawMessage(`{"version":1,"requestData":{"permissions":[["read","secrets",{"environment":"` + env +
		`","secretPath":{"$glob":"` + path + `"}}]],"isTemporary":true,"temporaryRange":"1h"}}`)
}

func newFixture(t *testing.T, readAll bool) *fixture {
	t.Helper()
	f := &fixture{store: accessapprovalrequesttest.NewFakeStore(), now: time.Now(), approver: uuid.NewString(), member: uuid.NewString(),
		groupID: uuid.NewString(), project: &service.Project{ID: uuid.NewString(), Name: "P", OrgID: uuid.NewString()}}
	f.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(f.project.OrgID)}
	constraints, _ := json.Marshal(map[string]any{"version": 1, "constraints": map[string]any{"allowedSelfApprovals": true,
		"requireJustification": false, "maxTimePeriod": "2h"}})
	f.policy = policymodels.Restore(policymodels.PolicyRecord{ID: uuid.New(), Name: "pol", ProjectID: f.project.ID, EnforcementLevel: "hard",
		Constraints: constraints, SecretPath: "/app", Environments: []policymodels.Environment{{ID: uuid.New(), Name: "Dev", Slug: "dev"}},
		Steps: []policymodels.Step{{StepNumber: 1, RequiredApprovals: 1, Approvers: []policymodels.Approver{
			{Type: policymodels.ApproverUser, ID: f.approver}, {Type: policymodels.ApproverGroup, ID: f.groupID}}}},
		Bypassers: []policymodels.Approver{{Type: policymodels.ApproverGroup, ID: f.groupID}}})
	f.store.AddUser(models.User{ID: f.actor.ActorID.String(), Username: "actor"})
	f.store.AddUser(models.User{ID: f.approver, Username: "approver"})
	f.store.AddUser(models.User{ID: f.member, Username: "member", Email: ptr("member@x.io")})
	f.store.AddGroupMember(models.GroupMember{GroupID: f.groupID, UserID: f.member})
	f.store.AddOrgMembership(f.project.OrgID, models.OrgMembership{UserID: f.approver, IsActive: true})
	f.checker = &checker{readAll: readAll}
	f.delegated = &delegated{delegatedIDs: map[string]bool{}}
	f.roles = &roles{}
	f.reviews = &reviews{step: &service.Step{ApproverUserIDs: []string{f.approver}, ApproverGroupIDs: []string{f.groupID}}}
	f.plans = &plans{allowed: true}
	f.approvals = &approvals{store: f.store, policyID: f.policy.ID().String()}
	f.build()
	return f
}

func (f *fixture) build() {
	f.svc = service.New(context.Background(), slog.Default(), &service.Deps{Store: f.store, Projects: projects{f.project},
		Permissions: permissions{f.checker}, Policies: policies{[]*policymodels.Policy{f.policy}},
		Environments: environments{[]service.Environment{{ID: "env-prod", Slug: "prod", Name: "Prod"}}},
		Delegated:    f.delegated, Groups: groups{}, Roles: f.roles, Reviews: f.reviews, Grants: grants{f.store, f.now},
		Plans: f.plans, Approvals: f.approvals, Now: func() time.Time { return f.now }})
}

func (f *fixture) seed(requester string, policyID *string, status, env string, offset time.Duration) models.Request {
	r := models.Request{ID: uuid.NewString(), ProjectID: f.project.ID, OrganizationID: f.project.OrgID, PolicyID: policyID,
		RequesterID: &requester, RequesterName: "n", RequesterEmail: "e", Status: status, CurrentStep: 1,
		RequestData: payload(env, "/app"), CreatedAt: f.now.Add(offset), UpdatedAt: f.now.Add(offset)}
	f.store.Seed(r)
	return r
}

func ptr[T any](v T) *T { return &v }

func TestList_ComposesLegacyItems(t *testing.T) {
	f := newFixture(t, true)
	policyID := f.policy.ID().String()
	approved := f.seed(f.actor.ActorID.String(), &policyID, "approved", "dev", 0)
	grantID := uuid.NewString()
	f.store.AddGrant(models.Grant{ID: grantID, RequestID: &approved.ID, Status: "active", CreatedAt: ptr(f.now)})
	f.store.AddPrivilege(models.Privilege{ID: "priv", GrantID: grantID, ProjectID: &f.project.ID, IsTemporary: true, Permissions: json.RawMessage(`[]`)})
	f.store.AddApproval(models.Approval{RequestID: approved.ID, ApproverUserID: f.approver, Decision: "approved", CreatedAt: ptr(f.now)})
	orphan := f.seed(f.actor.ActorID.String(), nil, "cancelled", "prod", time.Minute)
	f.seed(f.actor.ActorID.String(), nil, "cancelled", "gone", 2*time.Minute)

	items, err := f.svc.List(context.Background(), f.actor, &service.ListInput{ProjectSlug: "proj"})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("want the request on a deleted environment skipped, got %d items", len(items))
	}
	first, second := items[0], items[1]
	if first.ID != orphan.ID || first.Status != models.StatusPending || first.Policy.ID != nil || first.Policy.DeletedAt == nil ||
		first.Policy.EnvID != "env-prod" || first.EnvironmentName != "prod" {
		t.Fatalf("deleted-policy item: %+v", first)
	}
	if second.Status != models.StatusApproved || second.PrivilegeID == nil || second.Privilege == nil || second.ApprovedBy == nil ||
		second.ApprovedBy.UserID != f.approver || second.ApprovedByUserID == nil || second.Policy.ID == nil || second.EnvironmentName != "dev" {
		t.Fatalf("approved item: %+v", second)
	}
	if len(second.Policy.Approvers) != 2 || !second.Policy.Approvers[0].IsOrgMembershipActive || second.Policy.Approvers[1].UserID != f.member ||
		len(second.Policy.Bypassers) != 1 || second.Policy.Bypassers[0] != f.member || second.Policy.MaxTimePeriod == nil {
		t.Fatalf("policy: %+v", second.Policy)
	}
	if len(second.Reviewers) != 1 || second.Reviewers[0].Status != "approved" {
		t.Fatalf("reviewers: %+v", second.Reviewers)
	}
}

func TestList_RevokedGrantClearsPrivilege(t *testing.T) {
	f := newFixture(t, true)
	policyID := f.policy.ID().String()
	r := f.seed(f.actor.ActorID.String(), &policyID, "approved", "dev", 0)
	f.store.AddGrant(models.Grant{ID: "g", RequestID: &r.ID, Status: "revoked", RevokedByUserID: &f.approver, CreatedAt: ptr(f.now)})
	f.store.AddPrivilege(models.Privilege{ID: "priv", GrantID: "g"})
	items, err := f.svc.List(context.Background(), f.actor, &service.ListInput{ProjectSlug: "proj"})
	if err != nil {
		t.Fatal(err)
	}
	if items[0].Status != models.StatusRevoked || items[0].PrivilegeID != nil || items[0].Privilege != nil || items[0].RevokedBy == nil {
		t.Fatalf("got %+v", items[0])
	}
}

func TestList_WithoutReadAllOnlyShowsOwnRequests(t *testing.T) {
	f := newFixture(t, false)
	policyID := f.policy.ID().String()
	f.seed(f.actor.ActorID.String(), &policyID, "pending", "dev", 0)
	f.seed(f.approver, &policyID, "pending", "dev", time.Minute)

	items, err := f.svc.List(context.Background(), f.actor, &service.ListInput{ProjectSlug: "proj"})
	if err != nil || len(items) != 1 || items[0].RequestedByUserID != f.actor.ActorID.String() {
		t.Fatalf("got %+v %v", items, err)
	}
	other, err := f.svc.List(context.Background(), f.actor, &service.ListInput{ProjectSlug: "proj", AuthorUserID: &f.approver})
	if err != nil || len(other) != 0 {
		t.Fatalf("another author: %+v %v", other, err)
	}
}

func TestList_UnknownProject(t *testing.T) {
	f := newFixture(t, true)
	_, err := f.svc.List(context.Background(), f.actor, &service.ListInput{ProjectSlug: "nope"})
	var e *errutil.Error
	if !errors.As(err, &e) || e.Message != "Project with slug 'nope' not found" {
		t.Fatalf("got %v", err)
	}
}

func TestCount_SplitsPendingAndFinalized(t *testing.T) {
	f := newFixture(t, true)
	policyID := f.policy.ID().String()
	f.seed(f.actor.ActorID.String(), &policyID, "pending", "dev", 0)
	rejected := f.seed(f.actor.ActorID.String(), &policyID, "pending", "dev", time.Second)
	f.store.AddApproval(models.Approval{RequestID: rejected.ID, ApproverUserID: f.approver, Decision: "rejected"})
	expired := f.seed(f.actor.ActorID.String(), &policyID, "pending", "dev", 2*time.Second)
	f.store.Update(expired.ID, func(r *models.Request) { r.ExpiresAt = ptr(f.now.Add(-time.Minute)) })
	f.seed(f.actor.ActorID.String(), &policyID, "approved", "dev", 3*time.Second)
	f.seed(f.actor.ActorID.String(), nil, "pending", "prod", 4*time.Second)

	count, err := f.svc.Count(context.Background(), f.actor, "proj", nil)
	if err != nil {
		t.Fatal(err)
	}
	if count.PendingCount != 1 || count.FinalizedCount != 4 {
		t.Fatalf("got %+v", count)
	}
}

func (f *fixture) approved(t *testing.T) models.Request {
	t.Helper()
	policyID := f.policy.ID().String()
	r := f.seed(f.member, &policyID, "approved", "dev", 0)
	f.store.AddGrant(models.Grant{ID: "grant", RequestID: &r.ID, Status: "active", CreatedAt: ptr(f.now)})
	f.store.AddPrivilege(models.Privilege{ID: "priv", GrantID: "grant"})
	f.store.AddApproval(models.Approval{RequestID: r.ID, ApproverUserID: f.approver, Decision: "approved"})
	return r
}

func TestRevoke_ByPrivilegeManager(t *testing.T) {
	f := newFixture(t, true)
	f.checker.manageMemberFor = "member@x.io"
	r := f.approved(t)
	out, err := f.svc.Revoke(context.Background(), f.actor, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	if out.ProjectID != f.project.ID || out.Request.Status != models.StatusRevoked || out.Request.PrivilegeID != nil ||
		out.Request.RevokedByUserID == nil || *out.Request.RevokedByUserID != f.actor.ActorID.String() ||
		out.Request.ApprovedByUserID == nil || *out.Request.ApprovedByUserID != f.approver {
		t.Fatalf("got %+v", out.Request)
	}
}

func TestRevoke_ByPolicyApprover(t *testing.T) {
	f := newFixture(t, true)
	f.actor.ActorID = uuid.MustParse(f.approver)
	r := f.approved(t)
	if _, err := f.svc.Revoke(context.Background(), f.actor, r.ID); err != nil {
		t.Fatal(err)
	}
}

func assertErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func TestRevoke_Rejections(t *testing.T) {
	f := newFixture(t, true)
	r := f.approved(t)
	_, err := f.svc.Revoke(context.Background(), f.actor, r.ID)
	assertErr(t, err, 403, "You do not have permission to revoke additional privileges for this user")
	after, _ := f.store.FindByID(context.Background(), r.ID)
	if after.Grant == nil || after.Grant.Status != "active" {
		t.Fatalf("grant changed on rejection: %+v", after.Grant)
	}

	_, err = f.svc.Revoke(context.Background(), f.actor, uuid.NewString())
	if err == nil {
		t.Fatal("want not found")
	}

	f.actor.ActorID = uuid.MustParse(f.approver)
	policyID := f.policy.ID().String()
	pending := f.seed(f.member, &policyID, "pending", "dev", time.Minute)
	_, err = f.svc.Revoke(context.Background(), f.actor, pending.ID)
	assertErr(t, err, 400, "Only approved requests can be revoked")
	if _, err = f.svc.Revoke(context.Background(), f.actor, r.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.Revoke(context.Background(), f.actor, r.ID)
	assertErr(t, err, 400, "Only approved requests can be revoked")
}

func TestRetryDelegatedDispatch(t *testing.T) {
	f := newFixture(t, false)
	policyID := f.policy.ID().String()
	own := f.seed(f.actor.ActorID.String(), &policyID, "pending", "dev", 0)
	out, err := f.svc.RetryDelegatedDispatch(context.Background(), f.actor, own.ID)
	if err != nil {
		t.Fatal(err)
	}
	if *out.Request.PolicyID != "delegated-policy" || out.DelegatedApprovalType != "servicenow" || out.PolicyName != "pol" ||
		out.Environment != "dev" || out.SecretPath != "/app" || out.ProjectID != f.project.ID {
		t.Fatalf("got %+v", out)
	}

	other := f.seed(f.member, &policyID, "pending", "dev", time.Minute)
	_, err = f.svc.RetryDelegatedDispatch(context.Background(), f.actor, other.ID)
	assertErr(t, err, 403, "read")
	if len(f.delegated.retried) != 1 {
		t.Fatalf("retried another user's request without permission: %v", f.delegated.retried)
	}
}

func TestCancelDelegatedDispatch(t *testing.T) {
	f := newFixture(t, false)
	policyID := f.policy.ID().String()
	own := f.seed(f.actor.ActorID.String(), &policyID, "pending", "dev", 0)

	_, err := f.svc.CancelDelegatedDispatch(context.Background(), f.actor, own.ID)
	assertErr(t, err, 400, "Access request with ID '"+own.ID+"' is not reviewed in an external approval system. Reject it instead.")

	f.delegated.delegatedIDs[own.ID] = true
	_, err = f.svc.CancelDelegatedDispatch(context.Background(), f.actor, own.ID)
	assertErr(t, err, 400, "Only pending requests can be cancelled")

	f.delegated.pending = true
	other := f.seed(f.member, &policyID, "pending", "dev", time.Minute)
	f.delegated.delegatedIDs[other.ID] = true
	_, err = f.svc.CancelDelegatedDispatch(context.Background(), f.actor, other.ID)
	assertErr(t, err, 403, "edit")
	if len(f.delegated.cancelled) != 0 {
		t.Fatalf("cancelled without permission: %v", f.delegated.cancelled)
	}

	out, err := f.svc.CancelDelegatedDispatch(context.Background(), f.actor, own.ID)
	if err != nil {
		t.Fatal(err)
	}
	if out.Request.Status != models.StatusRejected || !out.Request.UpdatedAt.Equal(time.Unix(0, 0)) || out.PolicyName != "pol" {
		t.Fatalf("got %+v", out.Request)
	}
}
