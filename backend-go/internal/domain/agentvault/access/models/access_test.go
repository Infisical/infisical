package models_test

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/access/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func plan(t *testing.T, agentVault any) *licensemodels.Plan {
	t.Helper()
	p, err := licensemodels.RestorePlan(map[string]any{"agentVault": agentVault})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func intPtr(n int) *int { return &n }

var now = time.Date(2026, 11, 14, 10, 0, 0, 0, time.UTC)

func TestDecide(t *testing.T) {
	cases := []struct {
		cloud         bool
		agentVault    any
		used          int
		state         models.State
		allowed, warn bool
	}{
		{false, false, 9000, models.StateSelfHosted, true, false},
		{true, true, 9000, models.StatePlan, true, false},
		{true, nil, 9000, models.StateOpen, true, false},
		{true, false, 0, models.StateFree, true, false},
		{true, false, 3749, models.StateFree, true, false},
		{true, false, 3750, models.StateFree, true, true},
		{true, false, 4999, models.StateFree, true, true},
		{true, false, 5000, models.StateLimitReached, false, true},
		{true, false, 7200, models.StateLimitReached, false, true},
	}
	for _, c := range cases {
		a := models.Decide(c.cloud, plan(t, c.agentVault), intPtr(c.used), now)
		if a.State() != c.state || a.Allowed() != c.allowed || a.Warn() != c.warn {
			t.Errorf("%+v: got %s %v %v", c, a.State(), a.Allowed(), a.Warn())
		}
	}
}

func TestFreeUsage(t *testing.T) {
	limited := models.Decide(true, plan(t, false), intPtr(3120), now)
	want := &models.FreeUsage{Used: 3120, Limit: 5000, ResetsAt: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)}
	if !reflect.DeepEqual(limited.FreeUsage(), want) {
		t.Fatalf("usage = %+v", limited.FreeUsage())
	}
	if models.Decide(true, plan(t, true), intPtr(3120), now).FreeUsage() != nil {
		t.Fatal("usage shown on a plan")
	}
	unread := models.Decide(true, plan(t, false), nil, now)
	if unread.State() != models.StateFree || !unread.Allowed() || unread.FreeUsage() != nil || unread.Warn() {
		t.Fatal("an unread count must allow")
	}
	over := models.Decide(true, plan(t, false), intPtr(5103), now)
	if over.FreeUsage().Used != 5000 || over.State() != models.StateLimitReached {
		t.Fatal("shown count passes the limit")
	}
	december := models.Decide(true, plan(t, false), intPtr(5000), time.Date(2026, 12, 31, 23, 0, 0, 0, time.UTC))
	if !december.FreeUsage().ResetsAt.Equal(time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatal("December resets in January")
	}
}

func TestAssertAllowed(t *testing.T) {
	err := models.Decide(true, plan(t, false), intPtr(5000), now).AssertAllowed()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Name != "AgentVaultFreeLimitReached" ||
		appErr.Message != "This organization used its 5,000 free Agent Vault requests this month. An admin can add a payment method in Usage & Billing, or wait for next month." {
		t.Fatalf("err = %v", err)
	}
	if err := models.Decide(true, plan(t, false), intPtr(4999), now).AssertAllowed(); err != nil {
		t.Fatal(err)
	}
}

func TestIsLimited(t *testing.T) {
	got := []bool{
		models.IsLimited(true, plan(t, false)), models.IsLimited(true, plan(t, nil)),
		models.IsLimited(true, plan(t, true)), models.IsLimited(false, plan(t, false)),
	}
	if !reflect.DeepEqual(got, []bool{true, false, false, false}) {
		t.Fatalf("got %v", got)
	}
}

func TestThresholds(t *testing.T) {
	if len(models.ThresholdsReached(3749)) != 0 ||
		!reflect.DeepEqual(models.ThresholdsReached(3750), []models.Threshold{models.ThresholdWarning}) ||
		!reflect.DeepEqual(models.ThresholdsReached(5000), []models.Threshold{models.ThresholdWarning, models.ThresholdLimit}) {
		t.Fatal("thresholds")
	}
	if models.ThresholdPercent(models.ThresholdWarning) != 75 || models.ThresholdPercent(models.ThresholdLimit) != 100 {
		t.Fatal("percent")
	}
	m := models.MonthOf(time.Date(2026, 2, 3, 0, 0, 0, 0, time.UTC))
	if m.Key() != "2026-02" || m.SecondsUntilReset(time.Date(2026, 2, 28, 23, 59, 59, 500e6, time.UTC)) != 1 {
		t.Fatal("month")
	}
}
