package store

import (
	"testing"

	"github.com/google/uuid"
)

// Expected values were produced by the TypeScript pgAdvisoryLockHashText, whose keys these must equal.
func TestAdvisoryLockKey_MatchesTypeScriptHash(t *testing.T) {
	cases := map[string]int32{
		"":    0,
		"abc": 108832,
		"last-admin-guard:org:00000000-0000-0000-0000-000000000000": 1733719130,
	}
	for name, want := range cases {
		if got := AdvisoryLockKey(name); got != want {
			t.Errorf("AdvisoryLockKey(%q) = %d, want %d", name, got, want)
		}
	}
}

func TestLockKeys_MatchTypeScriptKeys(t *testing.T) {
	id := uuid.MustParse("6F1C0E52-6A86-4D44-9A55-0C6D5C1F2B77")
	if got := OrgAccessActorLockKey(id); got != 1987186813 {
		t.Errorf("actor key = %d", got)
	}
	if got := OrgAccessScopeLockKey(id); got != 472614940 {
		t.Errorf("scope key = %d", got)
	}
	if got := LastAdminLockKey(LockScopeProject, "p1"); got != 574306028 {
		t.Errorf("last admin key = %d", got)
	}
}
