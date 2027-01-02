package server

import (
	"testing"

	"github.com/infisical/api/internal/platform/permission/casl"
)

func TestCertAppRoleRules(t *testing.T) {
	cases := []struct {
		role, action, subject string
		want                  bool
	}{
		{"admin", "create", "pki-syncs", true},
		{"admin", "delete", "pki-alerts", true},
		{"operator", "sync-certificates", "pki-syncs", true},
		{"operator", "create", "pki-syncs", false},
		{"operator", "read", "pki-alerts", true},
		{"operator", "edit", "pki-alerts", false},
		{"auditor", "read", "pki-syncs", true},
		{"auditor", "remove-certificates", "pki-syncs", false},
		{"auditor", "delete", "pki-alerts", false},
	}
	for _, c := range cases {
		ability, err := casl.NewAbility(certAppRoleRules[c.role])
		if err != nil {
			t.Fatal(err)
		}
		if got := ability.Can(c.action, c.subject, nil); got != c.want {
			t.Errorf("%s can %s on %s = %v, want %v", c.role, c.action, c.subject, got, c.want)
		}
	}
	admin, err := casl.NewAbility(certAppProjectAdminRules)
	if err != nil {
		t.Fatal(err)
	}
	if admin.Can("read", "pki-syncs", nil) || admin.Can("read", "pki-alerts", nil) {
		t.Error("project-admin fallback must not grant pki-syncs or pki-alerts")
	}
}
