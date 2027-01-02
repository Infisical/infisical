package clients

import (
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type tokenClock struct{ at time.Time }

func (c *tokenClock) now() time.Time          { return c.at }
func (c *tokenClock) advance(d time.Duration) { c.at = c.at.Add(d) }

// tokenSource hands out token-1, token-2, ... and counts the requests.
type tokenSource struct {
	calls     int
	expiresIn float64
	err       error
}

func (s *tokenSource) request() (azureTokenGrant, error) {
	s.calls++
	if s.err != nil {
		return azureTokenGrant{}, s.err
	}
	return azureTokenGrant{accessToken: "token-" + strconv.Itoa(s.calls), expiresInSeconds: s.expiresIn}, nil
}

func newTestTokenCache() (*azureTokenCache, *tokenClock) {
	clock := &tokenClock{at: time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)}
	return newAzureTokenCache(clock.now), clock
}

func mustToken(t *testing.T) func(token string, err error) string {
	return func(token string, err error) string {
		t.Helper()
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		return token
	}
}

func TestAzureTokenKey(t *testing.T) {
	base := azureTokenKey("Tenant", "Client", "secret", "scope")
	if base != azureTokenKey("tenant", "CLIENT", "secret", "scope") {
		t.Fatal("the key must ignore the case of the tenant and client IDs")
	}
	if base == azureTokenKey("tenant", "client", "Secret", "scope") {
		t.Fatal("the key must tell client secrets apart")
	}
	if azureTokenKey("a", "bc", "s", "x") == azureTokenKey("ab", "c", "s", "x") {
		t.Fatal("a value must not slide from one field into the next")
	}
	if strings.Contains(base, "secret") {
		t.Fatal("the key must not carry the client secret")
	}
}

func TestAzureTokenCacheGet(t *testing.T) {
	t.Run("asks for a token once and reuses it, per key", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		source := &tokenSource{expiresIn: 3600}
		first := mustToken(t)(cache.get("a", source.request))
		second := mustToken(t)(cache.get("a", source.request))
		other := mustToken(t)(cache.get("b", source.request))
		if first != "token-1" || second != "token-1" || other != "token-2" {
			t.Fatalf("got %s, %s, %s", first, second, other)
		}
	})

	reuse := []struct {
		name      string
		expiresIn float64
		reusedFor time.Duration
	}{
		{"until five minutes before it expires", 1800, 25 * time.Minute},
		{"for one hour only when it lasts a day", 86400, time.Hour},
		{"for what is left after the margin when it lasts just over ten minutes", 601, 301 * time.Second},
	}
	for _, tc := range reuse {
		t.Run("reuses a token "+tc.name, func(t *testing.T) {
			cache, clock := newTestTokenCache()
			source := &tokenSource{expiresIn: tc.expiresIn}
			mustToken(t)(cache.get("a", source.request))
			clock.advance(tc.reusedFor - time.Millisecond)
			if got := mustToken(t)(cache.get("a", source.request)); got != "token-1" {
				t.Fatalf("expected reuse, got %s", got)
			}
			clock.advance(time.Millisecond)
			if got := mustToken(t)(cache.get("a", source.request)); got != "token-2" {
				t.Fatalf("expected a new token, got %s", got)
			}
		})
	}

	t.Run("does not keep a token that lasts ten minutes or less, and drops the one it held", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		source := &tokenSource{expiresIn: 3600}
		mustToken(t)(cache.get("a", source.request))
		source.expiresIn = 600
		mustToken(t)(cache.refresh("a", source.request))
		if got := mustToken(t)(cache.get("a", source.request)); got != "token-3" {
			t.Fatalf("expected a new sign-in, got %s", got)
		}
	})

	t.Run("shares one request between concurrent callers", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		started, release := make(chan struct{}), make(chan struct{})
		calls := 0
		slow := func() (azureTokenGrant, error) {
			calls++
			close(started)
			<-release
			return azureTokenGrant{accessToken: "shared", expiresInSeconds: 3600}, nil
		}
		var wg sync.WaitGroup
		tokens := make([]string, 3)
		wg.Add(1)
		go func() { defer wg.Done(); tokens[0], _ = cache.get("a", slow) }()
		<-started
		for i := 1; i < 3; i++ {
			wg.Add(1)
			go func() { defer wg.Done(); tokens[i], _ = cache.get("a", slow) }()
		}
		// Let the followers reach the pending request before it is answered.
		time.Sleep(20 * time.Millisecond)
		close(release)
		wg.Wait()
		if calls != 1 || tokens[0] != "shared" || tokens[1] != "shared" || tokens[2] != "shared" {
			t.Fatalf("calls=%d tokens=%v", calls, tokens)
		}
	})

	t.Run("holds a refusal for thirty seconds, for its own key only", func(t *testing.T) {
		cache, clock := newTestTokenCache()
		refused := &tokenSource{err: newAzureFailure(azureSecretInvalid)}
		if _, err := cache.get("a", refused.request); err == nil {
			t.Fatal("expected the refusal")
		}
		working := &tokenSource{expiresIn: 3600}
		if _, err := cache.get("a", working.request); !errors.Is(err, refused.err) || working.calls != 0 {
			t.Fatalf("expected the held refusal without a request, got %v after %d calls", err, working.calls)
		}
		if got := mustToken(t)(cache.get("b", working.request)); got != "token-1" {
			t.Fatalf("another key must not be held, got %s", got)
		}
		clock.advance(azureRefusedCredentialHold)
		if got := mustToken(t)(cache.get("a", working.request)); got != "token-2" {
			t.Fatalf("expected a token once the hold is over, got %s", got)
		}
	})

	t.Run("asks again right after Entra was unavailable", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		failing := &tokenSource{err: newAzureFailure(azureEntraUnavailable)}
		if _, err := cache.get("a", failing.request); err == nil {
			t.Fatal("expected the failure")
		}
		working := &tokenSource{expiresIn: 3600}
		mustToken(t)(cache.get("a", working.request))
		if working.calls != 1 {
			t.Fatalf("expected a request, got %d", working.calls)
		}
	})

	t.Run("keeps handing out its token when a later sign-in is throttled, then answers with the held failure", func(t *testing.T) {
		cache, clock := newTestTokenCache()
		working := &tokenSource{expiresIn: 610}
		mustToken(t)(cache.get("a", working.request))
		throttled := &tokenSource{err: &azureFailure{reason: azureEntraThrottled, detail: azureFailureDetail{retryAfterSeconds: 600}}}
		if _, err := cache.refresh("a", throttled.request); err == nil {
			t.Fatal("expected the throttling failure")
		}
		if got := mustToken(t)(cache.get("a", working.request)); got != "token-1" {
			t.Fatalf("expected the held token, got %s", got)
		}
		// The token runs out after 310 seconds; the hold is capped at 60 seconds from the failure.
		clock.advance(30 * time.Second)
		if got := mustToken(t)(cache.get("a", working.request)); got != "token-1" {
			t.Fatalf("expected the held token, got %s", got)
		}
	})

	t.Run("drops the token it holds when the credential is refused", func(t *testing.T) {
		cache, clock := newTestTokenCache()
		working := &tokenSource{expiresIn: 3600}
		mustToken(t)(cache.get("a", working.request))
		mustToken(t)(cache.get("b", working.request))
		refused := &tokenSource{err: newAzureFailure(azureSecretExpired)}
		if _, err := cache.refresh("a", refused.request); err == nil {
			t.Fatal("expected the refusal")
		}
		if _, err := cache.get("a", working.request); !errors.Is(err, refused.err) {
			t.Fatalf("expected the held refusal, got %v", err)
		}
		if got := mustToken(t)(cache.get("b", working.request)); got != "token-2" {
			t.Fatalf("the token of another key must stay, got %s", got)
		}
		clock.advance(azureRefusedCredentialHold)
		if got := mustToken(t)(cache.get("a", working.request)); got != "token-3" {
			t.Fatalf("expected a new sign-in, got %s", got)
		}
	})

	t.Run("keeps at most 500 tokens and drops the least recently used", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		source := &tokenSource{expiresIn: 3600}
		for i := range azureTokenMaxEntries {
			mustToken(t)(cache.get("key-"+strconv.Itoa(i), source.request))
		}
		mustToken(t)(cache.get("key-0", source.request))
		mustToken(t)(cache.get("one-more", source.request))
		if len(cache.tokens) != azureTokenMaxEntries {
			t.Fatalf("expected %d tokens, got %d", azureTokenMaxEntries, len(cache.tokens))
		}
		if _, kept := cache.tokens["key-0"]; !kept {
			t.Fatal("the token used last must stay")
		}
		if _, kept := cache.tokens["key-1"]; kept {
			t.Fatal("the least recently used token must go")
		}
	})

	t.Run("holds at most 500 refusals", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		refused := &tokenSource{err: newAzureFailure(azureAppNotFound)}
		for i := range azureTokenMaxEntries + 5 {
			_, _ = cache.get("key-"+strconv.Itoa(i), refused.request)
		}
		if len(cache.held) != azureTokenMaxEntries {
			t.Fatalf("expected %d held refusals, got %d", azureTokenMaxEntries, len(cache.held))
		}
	})
}

func TestAzureTokenCacheRefresh(t *testing.T) {
	t.Run("asks for a token even when one is held, and replaces it", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		source := &tokenSource{expiresIn: 3600}
		mustToken(t)(cache.get("a", source.request))
		if got := mustToken(t)(cache.refresh("a", source.request)); got != "token-2" {
			t.Fatalf("got %s", got)
		}
		if got := mustToken(t)(cache.get("a", source.request)); got != "token-2" {
			t.Fatalf("got %s", got)
		}
	})

	t.Run("asks while a refusal is held, and ends the hold when it succeeds", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		refused := &tokenSource{err: newAzureFailure(azureCredentialRefused)}
		_, _ = cache.get("a", refused.request)
		working := &tokenSource{expiresIn: 3600}
		mustToken(t)(cache.refresh("a", working.request))
		if got := mustToken(t)(cache.get("a", working.request)); got != "token-1" {
			t.Fatalf("got %s", got)
		}
	})

	t.Run("a request a refresh replaced answers its caller but does not decide what the cache holds", func(t *testing.T) {
		cache, _ := newTestTokenCache()
		started, release := make(chan struct{}), make(chan struct{})
		replaced := func() (azureTokenGrant, error) {
			close(started)
			<-release
			return azureTokenGrant{accessToken: "replaced", expiresInSeconds: 3600}, nil
		}
		result := make(chan string)
		go func() {
			token, _ := cache.get("a", replaced)
			result <- token
		}()
		<-started
		source := &tokenSource{expiresIn: 3600}
		mustToken(t)(cache.refresh("a", source.request))
		close(release)
		if got := <-result; got != "replaced" {
			t.Fatalf("the replaced caller must get its own token, got %s", got)
		}
		if got := mustToken(t)(cache.get("a", source.request)); got != "token-1" {
			t.Fatalf("the cache must keep the token of the refresh, got %s", got)
		}
	})
}

func TestAzureTokenCacheEvict(t *testing.T) {
	cache, _ := newTestTokenCache()
	source := &tokenSource{expiresIn: 3600}
	mustToken(t)(cache.get("a", source.request))
	mustToken(t)(cache.get("b", source.request))

	cache.evict("a", "some-older-token")
	if got := mustToken(t)(cache.get("a", source.request)); got != "token-1" {
		t.Fatalf("a token that replaced the refused one must stay, got %s", got)
	}
	cache.evict("a", "token-1")
	if got := mustToken(t)(cache.get("a", source.request)); got != "token-3" {
		t.Fatalf("expected a new sign-in, got %s", got)
	}
	if got := mustToken(t)(cache.get("b", source.request)); got != "token-2" {
		t.Fatalf("the token of another key must stay, got %s", got)
	}
}
