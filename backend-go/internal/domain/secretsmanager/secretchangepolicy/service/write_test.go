package service_test

import (
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
)

func createInput(fx *fixture) *service.CreateInput {
	fx.world.memberUsers = []string{"u1", "u2"}
	return &service.CreateInput{ProjectID: fx.projectID, Name: "p", Environment: "staging", SecretPath: "/billing",
		Approvers: []service.ApproverInput{{Type: models.ApproverUser, ID: "u1"}}, Approvals: 1, AllowedSelfApprovals: true}
}

func policyCount(t *testing.T, fx *fixture) int {
	got, err := fx.fake.Find(t.Context(), store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	return len(got)
}

func messageOf(err error) string {
	if err == nil {
		return ""
	}
	return asErr(err).Message
}

func TestCreate(t *testing.T) {
	fx := setup(t)
	in := createInput(fx)
	in.Approvers = append(in.Approvers, service.ApproverInput{Type: models.ApproverUser, Username: "bob"})
	in.Bypassers = []service.ApproverInput{{Type: models.ApproverGroup, ID: "g1"}}
	in.EnforceOnSecretImports = true
	fx.world.usernames["bob"] = "u2"
	fx.world.memberGroups = []string{"g1"}
	got, err := fx.svc.Create(t.Context(), fx.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	p := got.Policy
	if p.SecretPath() != "/billing" || p.Environment().Slug != "staging" || p.Approvals() != 1 || !p.EnforceOnSecretImports() || !p.AllowedSelfApprovals() {
		t.Fatalf("created %+v", p.Record())
	}
	rec := p.Record()
	if len(rec.Approvers) != 2 || rec.Approvers[1].ID != "u2" || len(rec.Bypassers) != 1 || rec.Bypassers[0].Type != models.ApproverGroup {
		t.Fatalf("reviewers %+v %+v", rec.Approvers, rec.Bypassers)
	}
	var stored struct{ Constraints map[string]bool }
	if err := json.Unmarshal(rec.Constraints, &stored); err != nil || !stored.Constraints["enforceOnSecretImports"] {
		t.Fatalf("constraints %s", rec.Constraints)
	}
}

func TestCreateRejectionsLeaveStateUnchanged(t *testing.T) {
	cases := []struct {
		name, want string
		change     func(fx *fixture, in *service.CreateInput)
	}{
		{"more approvals than approvers", "Approvals cannot be greater than approvers", func(_ *fixture, in *service.CreateInput) { in.Approvals = 2 }},
		{"delegated approval", "Only secret access policies can be handled by a delegated approval system. Remove delegatedApproval from the request.",
			func(_ *fixture, in *service.CreateInput) { in.DelegatedApproval = true }},
		{"permission denied", "You are not allowed to create on secret-approval", func(fx *fixture, _ *service.CreateInput) { fx.perms.denied = service.ActionCreate }},
		{"missing project", "Project with ID 'nope' not found", func(_ *fixture, in *service.CreateInput) { in.ProjectID = "nope" }},
		{"legacy project", "Secret approval policies on the global approval system are only supported on projects that have been upgraded to the latest secrets version. Upgrade the project before creating one.",
			func(fx *fixture, _ *service.CreateInput) { fx.world.version = 2 }},
		{"plan", "Failed to create secret approval policy due to plan restriction. Upgrade plan to create secret approval policy.",
			func(fx *fixture, _ *service.CreateInput) { fx.world.planAllows = false }},
		{"no environment", "Must provide either environment or environments", func(_ *fixture, in *service.CreateInput) { in.Environment = "" }},
		{"unknown environment", "One or more environments not found: qa", func(_ *fixture, in *service.CreateInput) {
			in.Environment, in.Environments = "", []string{"staging", "qa"}
		}},
		{"path taken", "A policy for secret path '/' already exists in environment 'dev'", func(_ *fixture, in *service.CreateInput) {
			in.Environment, in.SecretPath = "", "/"
			in.Environments = []string{"staging", "dev"}
		}},
		{"unknown username", "Invalid approver user: ghost", func(_ *fixture, in *service.CreateInput) {
			in.Approvers = append(in.Approvers, service.ApproverInput{Type: models.ApproverUser, Username: "ghost"})
		}},
		{"unknown bypasser", "Invalid bypasser user: ghost", func(_ *fixture, in *service.CreateInput) {
			in.Bypassers = []service.ApproverInput{{Type: models.ApproverUser, Username: "ghost"}}
		}},
		{"approver outside project", "Some users are not members of the project: u9", func(_ *fixture, in *service.CreateInput) {
			in.Approvers = []service.ApproverInput{{Type: models.ApproverUser, ID: "u9"}}
		}},
		{"group bypasser outside project", "Some groups are not members of the project: g9", func(_ *fixture, in *service.CreateInput) {
			in.Bypassers = []service.ApproverInput{{Type: models.ApproverGroup, ID: "g9"}}
		}},
		{"environment full", "Environment 'staging' already has the maximum of 0 approval policies. Delete policies you no longer use before creating another.",
			func(fx *fixture, _ *service.CreateInput) { zero := 0; fx.world.limit = &zero }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := setup(t)
			in := createInput(fx)
			tc.change(fx, in)
			before := policyCount(t, fx)
			_, err := fx.svc.Create(t.Context(), fx.actor, in)
			if messageOf(err) != tc.want {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
			if policyCount(t, fx) != before || len(fx.autos) != 1 {
				t.Fatal("state changed")
			}
		})
	}
}

func TestUpdate(t *testing.T) {
	fx := setup(t)
	fx.world.memberUsers = []string{"u1"}
	name := "renamed"
	got, err := fx.svc.Update(t.Context(), fx.actor, fx.glob.ID.String(), &service.UpdateInput{Name: &name,
		Approvers: []service.ApproverInput{{Type: models.ApproverUser, ID: "u1"}}, Approvals: 1, AllowedSelfApprovals: false,
		Environments: []string{"staging", "staging"}})
	if err != nil {
		t.Fatal(err)
	}
	p := got.Policy
	if p.Record().Name != "renamed" || p.Environment().Slug != "staging" || p.SecretPath() != "/app/**" || p.AllowedSelfApprovals() || got.AutoApproval == nil {
		t.Fatalf("updated %+v", p.Record())
	}
}

func TestUpdateRejectionsLeaveStateUnchanged(t *testing.T) {
	root := "/"
	cases := []struct {
		name, want string
		change     func(fx *fixture, in *service.UpdateInput)
	}{
		{"permission denied", "You are not allowed to edit on secret-approval", func(fx *fixture, _ *service.UpdateInput) { fx.perms.denied = service.ActionEdit }},
		{"plan", "Failed to update secret approval policy due to plan restriction. Upgrade plan to update secret approval policy.",
			func(fx *fixture, _ *service.UpdateInput) { fx.world.planAllows = false }},
		{"empty environments", "At least one environment must be provided", func(_ *fixture, in *service.UpdateInput) { in.Environments = []string{} }},
		{"more approvals than approvers", "Approvals cannot be greater than approvers", func(_ *fixture, in *service.UpdateInput) { in.Approvals = 3 }},
		{"path taken by another policy", "A policy for secret path '/' already exists in environment 'dev'", func(_ *fixture, in *service.UpdateInput) { in.SecretPath = &root }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := setup(t)
			fx.world.memberUsers = []string{"u1"}
			name := "renamed"
			in := &service.UpdateInput{Name: &name, Approvers: []service.ApproverInput{{Type: models.ApproverUser, ID: "u1"}}, Approvals: 1, AllowedSelfApprovals: true}
			tc.change(fx, in)
			_, err := fx.svc.Update(t.Context(), fx.actor, fx.glob.ID.String(), in)
			if messageOf(err) != tc.want {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
			got, _ := fx.fake.Find(t.Context(), store.Filter{PolicyID: new(fx.glob.ID.String())})
			if len(got) != 1 || got[0].Record().Name != fx.glob.Name || got[0].SecretPath() != "/app/**" {
				t.Fatalf("state changed: %+v", got)
			}
		})
	}
}
