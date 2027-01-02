package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/kmscore/store"
)

func TestLockID_MatchesTypeScript(t *testing.T) {
	// Expected values come from running the hashtext and pgAdvisoryLockHashText
	// functions of backend/src/lib/crypto/hashtext.ts in Node.
	for text, want := range map[string]int64{
		"kms-org-key:2f1b6c0e-6d0a-4c57-9d0b-0e3a1c5f7a11":          1396238964,
		"kms-org-data-key:2f1b6c0e-6d0a-4c57-9d0b-0e3a1c5f7a11":     585247953,
		"kms-project-key:6a1d3c1e-0c35-4b8e-a5f7-3f6f0a1c9d22":      772361675,
		"kms-project-data-key:6a1d3c1e-0c35-4b8e-a5f7-3f6f0a1c9d22": 1103730186,
		"":      0,
		"clé-ü": 1859511305,
	} {
		if got := store.LockID(text); got != want {
			t.Errorf("LockID(%q) = %d, want %d", text, got, want)
		}
	}
}
