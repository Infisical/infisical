package service_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/service"
)

func (f *fixture) asApprover() {
	f.actor.ActorID = uuid.MustParse(f.approver)
}

func (f *fixture) pending(env string) string {
	policyID := f.policy.ID().String()
	return f.seed(f.member, &policyID, "pending", env, 0).ID
}

func TestReview_ApproverApproves(t *testing.T) {
	f := newFixture(t, true)
	id := f.pending("dev")
	f.asApprover()

	review, err := f.svc.Review(context.Background(), f.actor, id, service.ReviewInput{Approve: true})
	if err != nil {
		t.Fatal(err)
	}
	if review.RequestID != id || review.ReviewerUserID != f.approver || review.Decision.Status != "approved" || review.IsBypass ||
		review.ProjectID != f.project.ID || review.PolicyID != f.policy.ID().String() || len(f.reviews.decisions) != 1 {
		t.Fatalf("unexpected review %+v", review)
	}
}

func TestReview_RequesterMayRejectOwnRequestWithoutBeingApprover(t *testing.T) {
	f := newFixture(t, true)
	f.actor.ActorID = uuid.MustParse(f.member)
	id := f.pending("dev")
	f.reviews.step = &service.Step{}

	review, err := f.svc.Review(context.Background(), f.actor, id, service.ReviewInput{})
	if err != nil || review.Decision.Status != "rejected" {
		t.Fatalf("want self rejection recorded, got %+v %v", review, err)
	}
}

func TestReview_BreakGlassBySelf(t *testing.T) {
	f := newFixture(t, true)
	f.actor.ActorID = uuid.MustParse(f.member)
	id := f.pending("dev")

	review, err := f.svc.Review(context.Background(), f.actor, id, service.ReviewInput{Approve: true, BypassReason: ptr("  urgent production fix  ")})
	if err != nil || !review.IsBypass || len(f.reviews.reasons) != 1 || f.reviews.reasons[0] != "urgent production fix" {
		t.Fatalf("want bypass with trimmed reason, got %+v %v %v", review, err, f.reviews.reasons)
	}
}

func TestReview_ExpiredRequestIsExpiredThenRefused(t *testing.T) {
	f := newFixture(t, true)
	f.asApprover()
	policyID := f.policy.ID().String()
	r := models.Request{ID: uuid.NewString(), ProjectID: f.project.ID, OrganizationID: f.project.OrgID, PolicyID: &policyID,
		RequesterID: &f.member, Status: "pending", CurrentStep: 1, RequestData: payload("dev", "/app"),
		ExpiresAt: ptr(f.now.Add(-time.Minute)), CreatedAt: f.now, UpdatedAt: f.now}
	f.store.Seed(r)

	_, err := f.svc.Review(context.Background(), f.actor, r.ID, service.ReviewInput{Approve: true})
	assertErr(t, err, http.StatusBadRequest, "This access request has expired and can no longer be reviewed")
	if len(f.reviews.expired) != 1 || len(f.reviews.decisions) != 0 {
		t.Fatalf("want request expired and no decision, got %v %v", f.reviews.expired, f.reviews.decisions)
	}
}

func TestReview_SelfApprovalRefusedWhenPolicyDisallows(t *testing.T) {
	f := newFixture(t, true)
	constraints, _ := json.Marshal(map[string]any{"version": 1, "constraints": map[string]any{"allowedSelfApprovals": false, "requireJustification": false}})
	rec := f.policy.Record()
	rec.Constraints = constraints
	*f.policy = *policymodels.Restore(rec)
	f.actor.ActorID = uuid.MustParse(f.member)
	id := f.pending("dev")

	_, err := f.svc.Review(context.Background(), f.actor, id, service.ReviewInput{Approve: true})
	assertErr(t, err, http.StatusBadRequest, "Failed to review access approval request. Users are not authorized to review their own request.")
	if len(f.reviews.decisions) != 0 {
		t.Fatal("state changed")
	}
}

func TestReview_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(f *fixture) string
		in      service.ReviewInput
		status  int
		message string
	}{
		{"unknown request", func(*fixture) string { return uuid.NewString() }, service.ReviewInput{Approve: true}, http.StatusNotFound, ""},
		{"only no-access role", func(f *fixture) string { f.roles.noAccess = true; return f.pending("dev") },
			service.ReviewInput{Approve: true}, http.StatusForbidden, "You are not authorized to review this request"},
		{"policy deleted", func(f *fixture) string { return f.seed(f.member, nil, "pending", "dev", 0).ID },
			service.ReviewInput{Approve: true}, http.StatusBadRequest, "The policy associated with this access request has been deleted."},
		{"closed", func(f *fixture) string {
			policyID := f.policy.ID().String()
			return f.seed(f.member, &policyID, "approved", "dev", 0).ID
		}, service.ReviewInput{Approve: true}, http.StatusBadRequest, "The request has been closed"},
		{"environment detached", func(f *fixture) string { return f.pending("prod") },
			service.ReviewInput{Approve: true}, http.StatusBadRequest, "The policy is no longer attached to environment 'prod'."},
		{"bypass on rejection", func(f *fixture) string { return f.pending("dev") },
			service.ReviewInput{BypassReason: ptr("long enough reason")}, http.StatusBadRequest, "A bypass reason can only be provided when approving a request"},
		{"short bypass reason", func(f *fixture) string { f.actor.ActorID = uuid.MustParse(f.member); return f.pending("dev") },
			service.ReviewInput{Approve: true, BypassReason: ptr("   short   ")}, http.StatusBadRequest,
			"A bypass reason of at least 10 characters is required to bypass approvals"},
		{"bypass by someone else", func(f *fixture) string { return f.pending("dev") },
			service.ReviewInput{Approve: true, BypassReason: ptr("long enough reason")}, http.StatusForbidden,
			"You are not permitted to bypass approval on this request"},
		{"no current step", func(f *fixture) string { f.reviews.step = nil; return f.pending("dev") },
			service.ReviewInput{Approve: true}, http.StatusBadRequest, "Current step not found"},
		{"not a reviewer", func(f *fixture) string { f.actor.ActorID = uuid.New(); return f.pending("dev") },
			service.ReviewInput{Approve: true}, http.StatusBadRequest, "You are not a reviewer in this step"},
		{"already reviewed", func(f *fixture) string { f.reviews.step.ReviewedBy = []string{f.approver}; return f.pending("dev") },
			service.ReviewInput{Approve: true}, http.StatusBadRequest, "You have already reviewed this request"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t, true)
			f.asApprover()
			id := tc.setup(f)
			_, err := f.svc.Review(context.Background(), f.actor, id, tc.in)
			if tc.message == "" {
				assertErr(t, err, tc.status, "Access request with ID '"+id+"' not found")
			} else {
				assertErr(t, err, tc.status, tc.message)
			}
			if len(f.reviews.decisions) != 0 || len(f.reviews.expired) != 0 {
				t.Fatal("rejected review changed state")
			}
		})
	}
}
