package clients

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"sync"
	"time"
)

type azureTokenGrant struct {
	accessToken      string
	expiresInSeconds float64
}

// Entra's default lifetime is 60 to 90 minutes, but a tenant policy can stretch it to a day. Reuse is capped so a
// credential removed in Entra stops working here within the hour whatever the tenant allows.
const (
	azureTokenMaxReuse     = time.Hour
	azureTokenExpiryMargin = 5 * time.Minute
	azureTokenMaxEntries   = 500
)

type azureCachedToken struct {
	accessToken string
	reuseUntil  time.Time
	lastUsed    uint64
}

type azureHeldFailure struct {
	err      error
	until    time.Time
	lastUsed uint64
}

type azureTokenRequest struct {
	done        chan struct{}
	accessToken string
	err         error
}

// azureTokenCache keeps Entra access tokens for Azure Key Vault KMS keys for the process lifetime. A provider
// client is built for every wrap and unwrap, so without it every secret read on a project behind an Azure key
// would first sign in to Entra. One instance per process: saving a credential and using it must see the same entries.
type azureTokenCache struct {
	now func() time.Time

	mu      sync.Mutex
	clock   uint64
	tokens  map[string]*azureCachedToken
	pending map[string]*azureTokenRequest
	held    map[string]*azureHeldFailure
}

func newAzureTokenCache(now func() time.Time) *azureTokenCache {
	return &azureTokenCache{
		now:     now,
		tokens:  map[string]*azureCachedToken{},
		pending: map[string]*azureTokenRequest{},
		held:    map[string]*azureHeldFailure{},
	}
}

// azureTokenKey includes the client secret, so a token is only ever handed to a caller presenting the credential
// it was issued for, and a changed secret never reuses the old token.
func azureTokenKey(tenantID, clientID, clientSecret, scope string) string {
	// Marshalling a string slice cannot fail.
	encoded, _ := json.Marshal([]string{strings.ToLower(tenantID), strings.ToLower(clientID), clientSecret, scope}) //nolint:errchkjson // a []string always encodes
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

func (c *azureTokenCache) tick() uint64 {
	c.clock++
	return c.clock
}

// get returns a token still good for reuse, or signs in. Concurrent callers share one sign-in.
func (c *azureTokenCache) get(key string, requestToken func() (azureTokenGrant, error)) (string, error) {
	c.mu.Lock()
	if cached, ok := c.tokens[key]; ok {
		if c.now().Before(cached.reuseUntil) {
			cached.lastUsed = c.tick()
			c.mu.Unlock()
			return cached.accessToken, nil
		}
		delete(c.tokens, key)
	}

	// After the token: a sign-in that could not be answered while a token is still good (saving the same credential
	// again and being throttled) must not fail the reads that token still serves.
	if held, ok := c.held[key]; ok {
		if c.now().Before(held.until) {
			c.mu.Unlock()
			return "", held.err
		}
		delete(c.held, key)
	}

	if pending, ok := c.pending[key]; ok {
		c.mu.Unlock()
		<-pending.done
		return pending.accessToken, pending.err
	}
	return c.requestLocked(key, requestToken)
}

// refresh always asks Entra: saving a credential has to prove it works now, not that a token it once got is
// still alive.
func (c *azureTokenCache) refresh(key string, requestToken func() (azureTokenGrant, error)) (string, error) {
	c.mu.Lock()
	delete(c.held, key)
	return c.requestLocked(key, requestToken)
}

// evict drops the token only if it is still the one that was refused: a slow caller must not throw away the one
// that replaced it.
func (c *azureTokenCache) evict(key, accessToken string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if cached, ok := c.tokens[key]; ok && cached.accessToken == accessToken {
		delete(c.tokens, key)
	}
}

// requestLocked is entered with the mutex held and releases it. A failed request is never kept as a token. A
// request that refresh has since replaced still answers its own callers, but no longer decides what the cache
// holds: the newer answer does.
func (c *azureTokenCache) requestLocked(key string, requestToken func() (azureTokenGrant, error)) (string, error) {
	request := &azureTokenRequest{done: make(chan struct{})}
	c.pending[key] = request
	c.mu.Unlock()

	grant, err := requestToken()

	c.mu.Lock()
	defer c.mu.Unlock()
	isCurrent := c.pending[key] == request
	if err != nil {
		request.err = err
		if isCurrent {
			if isRefusedAzureSignIn(err) {
				delete(c.tokens, key)
			}
			if hold := azureSignInFailureHold(err); hold > 0 {
				delete(c.held, key)
				for len(c.held) >= azureTokenMaxEntries {
					delete(c.held, oldestKey(c.held, func(h *azureHeldFailure) uint64 { return h.lastUsed }))
				}
				c.held[key] = &azureHeldFailure{err: err, until: c.now().Add(hold), lastUsed: c.tick()}
			}
		}
	} else {
		request.accessToken = grant.accessToken
		if isCurrent {
			c.store(key, grant)
		}
	}
	if isCurrent {
		delete(c.pending, key)
	}
	close(request.done)
	return request.accessToken, request.err
}

func (c *azureTokenCache) store(key string, grant azureTokenGrant) {
	lifetime := time.Duration(grant.expiresInSeconds * float64(time.Second))
	delete(c.tokens, key)
	// The comparison is false for NaN, so a lifetime that is not a number is never stored.
	if !(grant.expiresInSeconds*1000 > float64(2*azureTokenExpiryMargin/time.Millisecond)) || grant.expiresInSeconds > 1e12 {
		return
	}
	now := c.now()
	for entryKey, entry := range c.tokens {
		if !now.Before(entry.reuseUntil) {
			delete(c.tokens, entryKey)
		}
	}
	for len(c.tokens) >= azureTokenMaxEntries {
		delete(c.tokens, oldestKey(c.tokens, func(t *azureCachedToken) uint64 { return t.lastUsed }))
	}
	c.tokens[key] = &azureCachedToken{
		accessToken: grant.accessToken,
		reuseUntil:  now.Add(min(lifetime-azureTokenExpiryMargin, azureTokenMaxReuse)),
		lastUsed:    c.tick(),
	}
}

// oldestKey finds the least recently used entry: a hit refreshes lastUsed.
func oldestKey[T any](entries map[string]T, lastUsed func(T) uint64) string {
	oldest, oldestUsed, found := "", uint64(0), false
	for key, entry := range entries {
		if used := lastUsed(entry); !found || used < oldestUsed {
			oldest, oldestUsed, found = key, used, true
		}
	}
	return oldest
}
