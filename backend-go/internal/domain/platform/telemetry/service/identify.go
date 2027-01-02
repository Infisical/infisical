package service

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const (
	// A person's properties are refreshed at most once a day per user or per identity and auth method.
	identifyTTL = 24 * time.Hour
	// While Redis cannot answer, the process remembers who it identified for this long instead.
	identifyFallbackTTL = 5 * time.Minute
	orgGroupBatchSize   = 1000
)

func identifyUserKey(distinctID string) string   { return "telemetry-identify:" + distinctID }
func identifyIdentityKey(dedupKey string) string { return "telemetry-identify-identity:" + dedupKey }

// UserProfile is what PostHog keeps about a user. A nil field is left out.
type UserProfile struct {
	Email           *string
	Username        *string
	UserID          *string
	FirstName       *string
	LastName        *string
	IsMFAEnabled    *bool
	IsEmailVerified *bool
	SuperAdmin      *bool
}

func (p UserProfile) properties() map[string]any {
	properties := map[string]any{}
	setString := func(key string, value *string) {
		if value != nil {
			properties[key] = *value
		}
	}
	setBool := func(key string, value *bool) {
		if value != nil {
			properties[key] = *value
		}
	}
	setString("email", p.Email)
	setString("username", p.Username)
	setString("userId", p.UserID)
	setString("firstName", p.FirstName)
	setString("lastName", p.LastName)
	setBool("isMfaEnabled", p.IsMFAEnabled)
	setBool("isEmailVerified", p.IsEmailVerified)
	setBool("superAdmin", p.SuperAdmin)
	return properties
}

// IdentifyUser sets a user's PostHog person properties, at most once a day per distinct ID.
func (s *Service) IdentifyUser(ctx context.Context, distinctID string, profile UserProfile) {
	if s.deps.Publisher == nil || distinctID == "" {
		return
	}
	if !s.firstIdentify(ctx, identifyUserKey(distinctID), distinctID) {
		return
	}
	s.deps.Publisher.Identify(distinctID, profile.properties())
}

// IdentifyUserNow sets a user's person properties without the daily limit, for a change the
// user just made to them.
func (s *Service) IdentifyUserNow(_ context.Context, distinctID string, profile UserProfile) {
	if s.deps.Publisher == nil || distinctID == "" {
		return
	}
	s.deps.Publisher.Identify(distinctID, profile.properties())
}

// IdentifyIdentity sets a machine identity's PostHog person properties, at most once a day per
// identity and auth method. name and authMethod are left out when "".
func (s *Service) IdentifyIdentity(ctx context.Context, identityID, name, authMethod string) {
	if s.deps.Publisher == nil || identityID == "" {
		return
	}
	dedupKey := identityID + "-" + authMethod
	if !s.firstIdentify(ctx, identifyIdentityKey(dedupKey), "identity:"+dedupKey) {
		return
	}
	properties := map[string]any{"actorType": "identity"}
	if authMethod != "" {
		properties["authMethod"] = authMethod
	}
	if name != "" {
		properties["name"] = "[Machine Identity] " + name
	}
	s.deps.Publisher.Identify("identity-"+identityID, properties)
}

// firstIdentify reports whether this is the first identify of the key within the window. When
// Redis cannot answer, the first caller in this process still identifies.
func (s *Service) firstIdentify(ctx context.Context, cacheKey, fallbackKey string) bool {
	first, err := s.deps.KeyStore.SetItemWithExpiryNX(ctx, cacheKey, identifyTTL, "1")
	if err == nil {
		return first
	}
	s.logger.ErrorContext(ctx, "Failed to check PostHog identify dedup cache", slog.String("key", cacheKey), slog.Any("error", err))
	return s.identifyFallback.firstWithin(fallbackKey, identifyFallbackTTL, s.now())
}

// recentKeys remembers keys for a limited time, so a Redis outage cannot turn every request into
// an identify call.
type recentKeys struct {
	mu      sync.Mutex
	expires map[string]time.Time
}

func (r *recentKeys) firstWithin(key string, ttl time.Duration, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for seen, expiry := range r.expires {
		if !expiry.After(now) {
			delete(r.expires, seen)
		}
	}
	if _, seen := r.expires[key]; seen {
		return false
	}
	if r.expires == nil {
		r.expires = map[string]time.Time{}
	}
	r.expires[key] = now.Add(ttl)
	return true
}

// OrgGroupProperties is a set of PostHog group properties to write on one org.
type OrgGroupProperties struct {
	OrganizationID string
	Properties     map[string]any
}

// SetOrgGroupProperties writes group properties on each org, a thousand orgs per upload, and
// stops at the first upload PostHog does not accept.
func (s *Service) SetOrgGroupProperties(ctx context.Context, orgs []OrgGroupProperties) error {
	if s.deps.RangePublisher == nil {
		return nil
	}
	for start := 0; start < len(orgs); start += orgGroupBatchSize {
		batch := s.deps.RangePublisher.NewRangeBatch()
		for _, org := range orgs[start:min(start+orgGroupBatchSize, len(orgs))] {
			batch.GroupIdentify("organization", org.OrganizationID, "", org.Properties)
		}
		if err := batch.Send(ctx); err != nil {
			return err
		}
	}
	return nil
}
