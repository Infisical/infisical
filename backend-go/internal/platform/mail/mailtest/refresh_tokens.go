package mailtest

import (
	"bytes"
	"context"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/mail"
)

// FakeRefreshTokens is an in-memory mail.RefreshTokenRecords.
type FakeRefreshTokens struct {
	mu   sync.Mutex
	rows map[string]fakeRefreshToken
	// Now stamps updatedAt; the real clock when nil.
	Now func() time.Time
	// FailSave, when set, is returned by Save.
	FailSave error
}

type fakeRefreshToken struct {
	encrypted []byte
	updatedAt time.Time
}

var _ mail.RefreshTokenRecords = (*FakeRefreshTokens)(nil)

func NewFakeRefreshTokens() *FakeRefreshTokens {
	return &FakeRefreshTokens{rows: map[string]fakeRefreshToken{}}
}

func (f *FakeRefreshTokens) now() time.Time {
	if f.Now != nil {
		return f.Now()
	}
	return time.Now()
}

func (f *FakeRefreshTokens) Find(_ context.Context, seedFingerprint string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.rows[seedFingerprint]
	if !ok {
		return nil, nil
	}
	return bytes.Clone(row.encrypted), nil
}

func (f *FakeRefreshTokens) Save(_ context.Context, seedFingerprint string, encryptedRefreshToken []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.FailSave != nil {
		return f.FailSave
	}
	f.rows[seedFingerprint] = fakeRefreshToken{encrypted: bytes.Clone(encryptedRefreshToken), updatedAt: f.now()}
	return nil
}

func (f *FakeRefreshTokens) DeleteOthersUpdatedBefore(_ context.Context, seedFingerprint string, updatedBefore time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for fingerprint, row := range f.rows {
		if fingerprint != seedFingerprint && row.updatedAt.Before(updatedBefore) {
			delete(f.rows, fingerprint)
		}
	}
	return nil
}

// Fingerprints lists the stored seed fingerprints.
func (f *FakeRefreshTokens) Fingerprints() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	fingerprints := make([]string, 0, len(f.rows))
	for fingerprint := range f.rows {
		fingerprints = append(fingerprints, fingerprint)
	}
	return fingerprints
}

// RunRefreshTokenRecordsContract checks the behavior every mail.RefreshTokenRecords must have.
// The fingerprints it uses are unique per run, so it can share a database.
func RunRefreshTokenRecordsContract(t *testing.T, records mail.RefreshTokenRecords) {
	ctx := t.Context()
	suffix := time.Now().Format("150405.000000000")
	first, second := "first-"+suffix, "second-"+suffix

	find := func(t *testing.T, fingerprint string) []byte {
		t.Helper()
		encrypted, err := records.Find(ctx, fingerprint)
		if err != nil {
			t.Fatalf("Find: %v", err)
		}
		return encrypted
	}

	t.Run("Find returns nil for an unknown fingerprint", func(t *testing.T) {
		if got := find(t, first); got != nil {
			t.Fatalf("got %q", got)
		}
	})

	t.Run("Save stores a token and replaces it on the next save", func(t *testing.T) {
		if err := records.Save(ctx, first, []byte("one")); err != nil {
			t.Fatal(err)
		}
		if got := find(t, first); string(got) != "one" {
			t.Fatalf("got %q", got)
		}
		if err := records.Save(ctx, first, []byte("two")); err != nil {
			t.Fatal(err)
		}
		if got := find(t, first); string(got) != "two" {
			t.Fatalf("got %q", got)
		}
	})

	t.Run("DeleteOthersUpdatedBefore keeps the given fingerprint and recent rows", func(t *testing.T) {
		if err := records.Save(ctx, second, []byte("other")); err != nil {
			t.Fatal(err)
		}
		if err := records.DeleteOthersUpdatedBefore(ctx, first, time.Now().Add(-time.Hour)); err != nil {
			t.Fatal(err)
		}
		if find(t, second) == nil {
			t.Fatal("a recent row was deleted")
		}
		if err := records.DeleteOthersUpdatedBefore(ctx, first, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if find(t, second) != nil {
			t.Fatal("a stale row of another fingerprint was kept")
		}
		if find(t, first) == nil {
			t.Fatal("the row of the given fingerprint was deleted")
		}
	})
}
