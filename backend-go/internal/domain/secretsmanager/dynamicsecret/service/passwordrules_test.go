package service

import (
	"context"
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
)

func TestCreateLeasePassesThePasswordConstraintsOfCoveringRules(t *testing.T) {
	h := newHarness(t)
	minLength := 24
	h.passwordRules.constraints = &providers.PasswordConstraints{MinLength: &minLength}

	if _, err := h.svc.CreateLease(context.Background(), h.actor, CreateLeaseInput{Location: h.location(), Name: "db"}); err != nil {
		t.Fatal(err)
	}
	if len(h.passwordRules.asked) != 1 || h.passwordRules.asked[0] != "dev:/:sql-database" {
		t.Fatalf("rules looked up as %v", h.passwordRules.asked)
	}
	got := h.provider.created[0].PasswordConstraints
	if got == nil || *got.MinLength != 24 {
		t.Fatalf("provider got constraints %+v", got)
	}
}

func TestCreateLeaseWithoutCoveringRulesPassesNoConstraints(t *testing.T) {
	h := newHarness(t)
	if _, err := h.svc.CreateLease(context.Background(), h.actor, CreateLeaseInput{Location: h.location(), Name: "db"}); err != nil {
		t.Fatal(err)
	}
	if h.provider.created[0].PasswordConstraints != nil {
		t.Fatal("no rule covers the lease, so no constraints should be passed")
	}
}

func TestCreateLeaseRuleLookupFailureIssuesNothing(t *testing.T) {
	h := newHarness(t)
	lookupFailed := errors.New("lookup failed")
	h.passwordRules.err = lookupFailed
	before := h.state()

	_, err := h.svc.CreateLease(context.Background(), h.actor, CreateLeaseInput{Location: h.location(), Name: "db"})
	if !errors.Is(err, lookupFailed) {
		t.Fatalf("got %v", err)
	}
	if len(h.provider.created) != 0 {
		t.Fatal("no credential should be issued")
	}
	h.assertUnchanged(t, before)
}
