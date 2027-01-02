package service_test

import (
	"context"
	"encoding/json"
	"errors"
	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
	"github.com/infisical/api/internal/platform/errutil"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/service"
	"github.com/infisical/api/internal/platform/auth"
)

type plans struct{ allowed bool }

func (p *plans) AllowsSecretApproval(context.Context, string) (bool, error) { return p.allowed, nil }

type approvals struct {
	store    interface{ Seed(models.Request) }
	policyID string
	hasGrant bool
	opened   []service.OpenInput
}

func (a *approvals) MatchPolicy(_ context.Context, _ string, inputs json.RawMessage) (*string, error) {
	var in struct {
		EnvID      string `json:"envId"`
		SecretPath string `json:"secretPath"`
	}
	if err := json.Unmarshal(inputs, &in); err != nil || in.EnvID != "env-prod" || in.SecretPath != "/app" {
		return nil, err
	}
	return &a.policyID, nil
}

func (a *approvals) HasActiveGrant(context.Context, *auth.Identity, string, json.RawMessage) (bool, error) {
	return a.hasGrant, nil
}

func (a *approvals) Open(_ context.Context, in service.OpenInput) (string, error) {
	a.opened = append(a.opened, in)
	id := uuid.NewString()
	requester := in.RequesterUserID
	a.store.Seed(models.Request{ID: id, ProjectID: in.ProjectID, OrganizationID: in.OrgID, PolicyID: &in.PolicyID,
		RequesterID: &requester, RequesterName: in.RequesterName, RequesterEmail: in.RequesterEmail, Status: "pending",
		CurrentStep: 1, Justification: in.Justification, RequestData: json.RawMessage(`{"version":1,"requestData":` + string(in.RequestData) + `}`),
		CreatedAt: time.Now(), UpdatedAt: time.Now()})
	return id, nil
}

const prodRead = `[["read","secrets",{"environment":"prod","secretPath":{"$glob":"/app"}}]]`

// withConstraints replaces the fixture policy's constraints, keeping its ID so the approvals fake still matches it.
func (f *fixture) withConstraints(constraints map[string]any) {
	raw, _ := json.Marshal(map[string]any{"version": 1, "constraints": constraints})
	rec := f.policy.Record()
	rec.Constraints = raw
	f.policy = policymodels.Restore(rec)
	f.build()
}

func createInput(permissions string, isTemporary bool, temporaryRange *string) *service.CreateInput {
	return &service.CreateInput{ProjectSlug: "proj", Permissions: json.RawMessage(permissions), IsTemporary: isTemporary, TemporaryRange: temporaryRange}
}

func TestCreate_OpensRequestUnderMatchedPolicy(t *testing.T) {
	f := newFixture(t, false)
	note := "need it"
	in := createInput(prodRead, true, ptr("1h"))
	in.Note = &note
	out, err := f.svc.Create(context.Background(), f.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.approvals.opened) != 1 {
		t.Fatalf("opened %d requests", len(f.approvals.opened))
	}
	opened := f.approvals.opened[0]
	if opened.PolicyID != f.policy.ID().String() || opened.RequesterName != "actor" || opened.RequesterEmail != "actor" ||
		opened.Justification == nil || *opened.Justification != note || !opened.PolicyUpdatedAt.Equal(f.policy.Record().UpdatedAt) {
		t.Fatalf("unexpected open input %+v", opened)
	}
	var data map[string]any
	_ = json.Unmarshal(opened.RequestData, &data)
	if data["temporaryRange"] != "1h" || data["isTemporary"] != true {
		t.Fatalf("request data %s", opened.RequestData)
	}
	if out.ProjectID != f.project.ID || out.Request.Status != "pending" || !out.Request.IsTemporary || out.Request.RequestedByUserID != f.actor.ActorID.String() {
		t.Fatalf("unexpected result %+v", out)
	}
}

func TestCreate_PermanentRequestHasNullRange(t *testing.T) {
	f := newFixture(t, false)
	f.withConstraints(map[string]any{"allowedSelfApprovals": true, "requireJustification": false})
	if _, err := f.svc.Create(context.Background(), f.actor, createInput(prodRead, false, nil)); err != nil {
		t.Fatal(err)
	}
	if string(f.approvals.opened[0].RequestData) != `{"permissions":`+prodRead+`,"isTemporary":false,"temporaryRange":null}` {
		t.Fatalf("request data %s", f.approvals.opened[0].RequestData)
	}
}

func TestCreate_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(*fixture)
		in      *service.CreateInput
		status  int
		message string
	}{
		{name: "unknown project", in: &service.CreateInput{ProjectSlug: "nope", Permissions: json.RawMessage(prodRead)},
			status: http.StatusNotFound, message: "Project with slug 'nope' not found"},
		{name: "plan", setup: func(f *fixture) { f.plans.allowed = false }, in: createInput(prodRead, true, ptr("1h")),
			status: http.StatusBadRequest, message: "Failed to create access approval request due to plan restriction. Upgrade plan to create access approval request."},
		{name: "requester gone", setup: func(f *fixture) {
			f.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: f.actor.OrgID}
		},
			in: createInput(prodRead, true, ptr("1h")), status: http.StatusForbidden, message: "User not found"},
		{name: "upgrading", setup: func(f *fixture) { f.project.UpgradeInProgress = true }, in: createInput(prodRead, true, ptr("1h")),
			status: http.StatusBadRequest, message: "Project is currently being upgraded, and secrets cannot be written. Please try again"},
		{name: "no permissions", in: createInput(`[]`, true, ptr("1h")), status: http.StatusBadRequest, message: "No permission provided"},
		{name: "two subjects", in: createInput(`[["read","secrets,member",{"environment":"prod","secretPath":{"$glob":"/app"}}]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: "Each permission rule in an access request must target exactly one resource type"},
		{name: "forbidden subject", in: createInput(`[["create","member",{"environment":"prod","secretPath":{"$glob":"/app"}}]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: `The requested permission for resource "member" is not allowed.`},
		{name: "forbidden action", in: createInput(`[["lease","secrets",{"environment":"prod","secretPath":{"$glob":"/app"}}]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: `The requested permission for resource "secrets" is not allowed.`},
		{name: "extra condition", in: createInput(`[["read","secrets",{"environment":"prod","secretName":"x","secretPath":{"$glob":"/app"}}]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: `The requested permission for resource "secrets" is not allowed.`},
		{name: "inverted", in: createInput(`[["read","secrets",{"environment":"prod","secretPath":{"$glob":"/app"}},1]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: `The requested permission for resource "secrets" is not allowed.`},
		{name: "mixed scope", in: createInput(`[["read","secrets",{"environment":"prod","secretPath":{"$glob":"/app"}}],["read","secrets",{"environment":"dev","secretPath":{"$glob":"/app"}}]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: "All permission rules must target the same environment and secret path"},
		{name: "bad path", in: createInput(`[["read","secrets",{"environment":"prod","secretPath":{"$glob":"/a//b"}}]]`, true, ptr("1h")),
			status: http.StatusBadRequest, message: "Secret path '/a//b' is not valid."},
		{name: "unknown environment", in: createInput(`[["read","secrets",{"environment":"qa","secretPath":{"$glob":"/app"}}]]`, true, ptr("1h")),
			status: http.StatusNotFound, message: "Environment with slug 'qa' not found"},
		{name: "no policy", in: createInput(`[["read","secrets",{"environment":"prod","secretPath":{"$glob":"/other"}}]]`, true, ptr("1h")),
			status: http.StatusNotFound, message: "Access requests aren't enabled for secret path '/other' in environment 'Prod'. Ask a project admin to add an access policy that covers this path."},
		{name: "temporary without range", in: createInput(prodRead, true, nil), status: http.StatusBadRequest,
			message: "A temporary range is required for temporary requests"},
		{name: "over max period", in: createInput(prodRead, true, ptr("3h")), status: http.StatusBadRequest,
			message: "Requested access time range is limited to 2h by policy"},
		{name: "permanent under max period", in: createInput(prodRead, false, nil), status: http.StatusBadRequest,
			message: "Requested access time range is limited to 2h by policy"},
		{name: "note required", setup: func(f *fixture) {
			f.withConstraints(map[string]any{"allowedSelfApprovals": true, "requireJustification": true})
		},
			in: createInput(prodRead, true, ptr("1h")), status: http.StatusBadRequest,
			message: "Policy 'pol' requires a note explaining why you need access. Add a note and submit the request again."},
		{name: "active grant", setup: func(f *fixture) { f.approvals.hasGrant = true }, in: createInput(prodRead, true, ptr("1h")),
			status: http.StatusBadRequest, message: "You already have an active privilege with the same criteria"},
		{name: "pending duplicate", setup: func(f *fixture) {
			policyID := f.policy.ID().String()
			r := f.seed(f.actor.ActorID.String(), &policyID, "pending", "prod", 0)
			f.store.Update(r.ID, func(r *models.Request) {
				r.RequestData = json.RawMessage(`{"version":1,"requestData":{"isTemporary":true,"temporaryRange":"30m","permissions":` + prodRead + `}}`)
			})
		}, in: createInput(prodRead, true, ptr("1h")), status: http.StatusBadRequest,
			message: "You already have a pending access request with the same criteria"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t, false)
			if tc.setup != nil {
				tc.setup(f)
			}
			before, _ := f.store.Find(context.Background(), storeFilterAll(f))
			_, err := f.svc.Create(context.Background(), f.actor, tc.in)
			assertErrPrefix(t, err, tc.status, tc.message)
			after, _ := f.store.Find(context.Background(), storeFilterAll(f))
			if len(f.approvals.opened) != 0 || len(after) != len(before) {
				t.Fatalf("a rejected create changed state")
			}
		})
	}
}

func TestIsRequestableSecretPath(t *testing.T) {
	for path, want := range map[string]bool{"/": true, "/a": true, "/a/b": true, "a": false, "/a/": false, "/a//b": false,
		"/a/./b": false, "/a/../b": false, "/ a": false, "": false} {
		if got := models.IsRequestableSecretPath(path); got != want {
			t.Errorf("IsRequestableSecretPath(%q) = %v", path, got)
		}
	}
}

func storeFilterAll(f *fixture) store.Filter { return store.Filter{ProjectID: f.project.ID} }

func assertErrPrefix(t *testing.T, err error, status int, prefix string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || !strings.HasPrefix(e.Message, prefix) {
		t.Fatalf("want %d %q, got %v", status, prefix, err)
	}
}
