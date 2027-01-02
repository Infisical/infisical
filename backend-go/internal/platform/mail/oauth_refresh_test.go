package mail_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/mail/mailtest"
)

// memoryLock is an ExchangeLock shared by the stores of one test, like Redis is shared by instances.
type memoryLock struct {
	mu   sync.Mutex
	held map[string]bool
}

func (l *memoryLock) TryLock(_ context.Context, key string, _ time.Duration) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.held[key] {
		return false, nil
	}
	if l.held == nil {
		l.held = map[string]bool{}
	}
	l.held[key] = true
	return true, nil
}

func (l *memoryLock) Unlock(_ context.Context, key string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.held, key)
	return nil
}

func (l *memoryLock) anyHeld() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.held) > 0
}

// markingCipher makes ciphertext visibly different from plaintext.
type markingCipher struct{}

func (markingCipher) Encrypt(plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}

func (markingCipher) Decrypt(ciphertext []byte) ([]byte, error) {
	if len(ciphertext) < 4 || string(ciphertext[:4]) != "enc:" {
		return nil, errors.New("not encrypted")
	}
	return ciphertext[4:], nil
}

type refreshFixture struct {
	records *mailtest.FakeRefreshTokens
	lock    *memoryLock
	clock   time.Time
}

func newRefreshFixture() *refreshFixture {
	f := &refreshFixture{records: mailtest.NewFakeRefreshTokens(), lock: &memoryLock{}, clock: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	f.records.Now = func() time.Time { return f.clock }
	return f
}

// instance is one Infisical process: its own store over the shared database and lock.
func (f *refreshFixture) instance() *mail.RefreshTokenStore {
	return mail.NewRefreshTokenStore(discard, mail.RefreshTokenStoreDeps{
		Records: f.records, Lock: f.lock, Cipher: markingCipher{},
		Now:   func() time.Time { return f.clock },
		Pause: func(context.Context, time.Duration) {},
	})
}

var seed = mail.RefreshTokenSeed{TokenURL: "https://idp.example.com/token", ClientID: "client", RefreshToken: "rt-seed"}

// rotate exchanges once, records the refresh token it was given and answers with next.
func rotate(t *testing.T, store *mail.RefreshTokenStore, seed mail.RefreshTokenSeed, next string) (used string) {
	t.Helper()
	err := store.Exchange(t.Context(), seed, func(_ context.Context, refreshToken string) (string, error) {
		used = refreshToken
		return next, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	store.Wait()
	return used
}

func storedToken(t *testing.T, f *refreshFixture) string {
	t.Helper()
	fingerprints := f.records.Fingerprints()
	if len(fingerprints) != 1 {
		t.Fatalf("%d rows stored", len(fingerprints))
	}
	encrypted, _ := f.records.Find(t.Context(), fingerprints[0])
	return string(encrypted)
}

func TestExchange_StartsFromTheSeedAndStoresTheRotatedTokenEncrypted(t *testing.T) {
	f := newRefreshFixture()
	if used := rotate(t, f.instance(), seed, "rt-2"); used != "rt-seed" {
		t.Fatalf("used %q", used)
	}
	if got := storedToken(t, f); got != "enc:rt-2" {
		t.Fatalf("stored %q", got)
	}
	if fingerprint := f.records.Fingerprints()[0]; len(fingerprint) != 64 {
		t.Fatalf("fingerprint %q is not a sha256", fingerprint)
	}
}

func TestExchange_ARestartedAndASecondInstanceContinueFromTheStoredToken(t *testing.T) {
	f := newRefreshFixture()
	rotate(t, f.instance(), seed, "rt-2")
	if used := rotate(t, f.instance(), seed, "rt-3"); used != "rt-2" {
		t.Fatalf("used %q", used)
	}
	if used := rotate(t, f.instance(), seed, ""); used != "rt-3" {
		t.Fatalf("used %q", used)
	}
}

func TestExchange_InstancesRefreshingAtTheSameTimeExchangeOneAfterTheOther(t *testing.T) {
	f := newRefreshFixture()
	var mu sync.Mutex
	used := []string{}
	running, overlapped := 0, false
	var group sync.WaitGroup
	for _, next := range []string{"rt-a", "rt-b"} {
		store := mail.NewRefreshTokenStore(discard, mail.RefreshTokenStoreDeps{
			Records: f.records, Lock: f.lock, Cipher: markingCipher{},
			Pause: func(context.Context, time.Duration) { time.Sleep(time.Millisecond) },
		})
		group.Add(1)
		go func() {
			defer group.Done()
			err := store.Exchange(context.Background(), seed, func(_ context.Context, refreshToken string) (string, error) {
				mu.Lock()
				running++
				overlapped = overlapped || running > 1
				used = append(used, refreshToken)
				mu.Unlock()
				time.Sleep(5 * time.Millisecond)
				mu.Lock()
				running--
				mu.Unlock()
				return next, nil
			})
			if err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	if overlapped {
		t.Fatal("two exchanges ran at the same time")
	}
	if len(used) != 2 || used[0] != "rt-seed" || (used[1] != "rt-a" && used[1] != "rt-b") {
		t.Fatalf("the second exchange did not use the token the first one got: %v", used)
	}
}

func TestExchange_ANewRefreshTokenInTheEnvironmentReplacesTheStoredOne(t *testing.T) {
	f := newRefreshFixture()
	rotate(t, f.instance(), seed, "rt-2")
	replaced := seed
	replaced.RefreshToken = "rt-new-seed"
	if used := rotate(t, f.instance(), replaced, "rt-new-2"); used != "rt-new-seed" {
		t.Fatalf("used %q", used)
	}
}

func TestExchange_WritesNothingWhenTheProviderDoesNotRotate(t *testing.T) {
	f := newRefreshFixture()
	rotate(t, f.instance(), seed, "")
	rotate(t, f.instance(), seed, "rt-seed")
	if rows := f.records.Fingerprints(); len(rows) != 0 {
		t.Fatalf("%d rows stored", len(rows))
	}
}

func TestExchange_KeepsARotatedTokenItCouldNotSaveAndSavesItOnTheNextExchange(t *testing.T) {
	f := newRefreshFixture()
	store := f.instance()
	f.records.FailSave = errors.New("database is down")
	rotate(t, store, seed, "rt-2")
	if rows := f.records.Fingerprints(); len(rows) != 0 {
		t.Fatalf("%d rows stored", len(rows))
	}

	f.records.FailSave = nil
	if used := rotate(t, store, seed, ""); used != "rt-2" {
		t.Fatalf("used %q", used)
	}
	if got := storedToken(t, f); got != "enc:rt-2" {
		t.Fatalf("stored %q", got)
	}
}

func TestExchange_ReleasesTheLockAndKeepsTheStoredTokenWhenTheExchangeFails(t *testing.T) {
	f := newRefreshFixture()
	store := f.instance()
	rotate(t, store, seed, "rt-2")

	failure := errors.New("invalid_grant")
	err := store.Exchange(t.Context(), seed, func(context.Context, string) (string, error) { return "rt-3", failure })
	if !errors.Is(err, failure) {
		t.Fatalf("got %v", err)
	}
	if f.lock.anyHeld() {
		t.Fatal("the lock is still held")
	}
	if got := storedToken(t, f); got != "enc:rt-2" {
		t.Fatalf("stored %q", got)
	}
}

func TestExchange_ReportsARefreshStillRunningElsewhereWithoutCallingTheProvider(t *testing.T) {
	f := newRefreshFixture()
	rotate(t, f.instance(), seed, "rt-2")
	for _, fingerprint := range f.records.Fingerprints() {
		if locked, _ := f.lock.TryLock(t.Context(), "smtp-oauth-refresh-lock-"+fingerprint, time.Minute); !locked {
			t.Fatal("could not take the lock")
		}
	}

	called := false
	err := f.instance().Exchange(t.Context(), seed, func(context.Context, string) (string, error) {
		called = true
		return "", nil
	})
	if !errors.Is(err, mail.ErrRefreshInProgress) || called {
		t.Fatalf("err = %v, provider called = %v", err, called)
	}
	if got := storedToken(t, f); got != "enc:rt-2" {
		t.Fatalf("stored %q", got)
	}
}

func TestExchange_RemovesRowsForReplacedEnvironmentValuesOnceTheyAreStale(t *testing.T) {
	f := newRefreshFixture()
	rotate(t, f.instance(), seed, "rt-2")

	replaced := seed
	replaced.RefreshToken = "rt-new-seed"
	f.clock = f.clock.Add(29 * 24 * time.Hour)
	rotate(t, f.instance(), replaced, "rt-new-2")
	if rows := f.records.Fingerprints(); len(rows) != 2 {
		t.Fatalf("%d rows, want the replaced one kept while it may still be in use", len(rows))
	}

	f.clock = f.clock.Add(31 * 24 * time.Hour)
	rotate(t, f.instance(), replaced, "rt-new-3")
	if got := storedToken(t, f); got != "enc:rt-new-3" {
		t.Fatalf("stored %q", got)
	}
}
