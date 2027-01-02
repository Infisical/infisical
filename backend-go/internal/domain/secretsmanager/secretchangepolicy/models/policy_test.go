package models_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
)

func policy(secretPath string, created time.Time) *models.Policy {
	return models.Restore(models.PolicyRecord{ID: uuid.New(), CreatedAt: created,
		Environments: []models.GovernedEnvironment{{Environment: models.Environment{Slug: "dev"}, SecretPath: secretPath}}})
}

func TestResolveForPath(t *testing.T) {
	t0 := time.Unix(0, 0)
	glob := policy("/app/*", t0)
	exact := policy("/app/api", t0.Add(time.Hour))
	unanchored := policy("app/api", t0)
	other := policy("/other", t0)

	if got := models.ResolveForPath([]*models.Policy{glob, exact, other}, "/app/api/"); got != exact {
		t.Fatalf("exact path must win over glob, got %v", got.SecretPath())
	}
	if got := models.ResolveForPath([]*models.Policy{glob, other}, "/app/api"); got != glob {
		t.Fatalf("glob must match, got %v", got)
	}
	if got := models.ResolveForPath([]*models.Policy{unanchored, glob}, "/app/api"); got != glob {
		t.Fatal("a policy matching only once canonicalized ranks below one matching as stored")
	}
	if got := models.ResolveForPath([]*models.Policy{unanchored}, "/app/api"); got != unanchored {
		t.Fatal("a canonicalized match still governs when nothing else does")
	}
	if got := models.ResolveForPath([]*models.Policy{other}, "/app"); got != nil {
		t.Fatal("no policy governs /app")
	}
	older, newer := policy("/app/api", t0), policy("/app/api", t0.Add(time.Minute))
	if got := models.ResolveForPath([]*models.Policy{newer, older}, "/app/api"); got != older {
		t.Fatal("older policy wins a tie")
	}
}

func TestCanonicalizePattern(t *testing.T) {
	for in, want := range map[string]string{"prod": "/prod", "//prod//a/": "/prod/a", "/": "/", "*": "*", "{/a,/b}": "{/a,/b}", "/a/**/": "/a/**"} {
		if got := models.CanonicalizePattern(in); got != want {
			t.Errorf("%q: got %q want %q", in, got, want)
		}
	}
}

func TestConstraintsReadEachKeyAlone(t *testing.T) {
	p := models.Restore(models.PolicyRecord{Constraints: json.RawMessage(`{"constraints":{"allowedSelfApprovals":"no","enforceOnSecretImports":true}}`),
		Environments: []models.GovernedEnvironment{{SecretPath: "/"}}})
	if !p.AllowedSelfApprovals() || !p.EnforceOnSecretImports() {
		t.Fatal("malformed allowedSelfApprovals falls back to true without resetting enforceOnSecretImports")
	}
	if p.Approvals() != 1 || p.BypassForMachineIdentities() {
		t.Fatal("defaults")
	}
	bad := models.Restore(models.PolicyRecord{Constraints: json.RawMessage(`[]`), Environments: []models.GovernedEnvironment{{SecretPath: "/"}}})
	if !bad.AllowedSelfApprovals() || bad.EnforceOnSecretImports() {
		t.Fatal("unparseable constraints use defaults")
	}
}
