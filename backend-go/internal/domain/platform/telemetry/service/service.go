// Package service records product analytics.
//
// An event has one producer: the backend records commands it accepted. Recording is best effort
// and never fails the request that caused it.
package service

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	secretProcessedKey  = "telemetry-secret-processed"
	secretOperationsKey = "telemetry-secret-operations"
	// A group's properties are refreshed at most once an hour per org.
	groupIdentifyTTL = time.Hour
	// Recording runs after the request has answered, so it gets its own time limit.
	recordTimeout = 15 * time.Second
)

// Publisher sends to PostHog.
type Publisher interface {
	Capture(event, distinctID string, properties map[string]any, groups map[string]string)
	GroupIdentify(groupType, groupKey, distinctID string, properties map[string]any)
	// Identify sets a person's properties.
	Identify(distinctID string, properties map[string]any)
}

// KeyStore is the part of the key store telemetry uses.
type KeyStore interface {
	IncrementBy(ctx context.Context, key string, value int64) (int64, error)
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
}

// OrgProfile describes an org as a PostHog group. Each read that fails is logged by the
// implementation and leaves its fields out.
type OrgProfile struct {
	Name              string
	CreatedAt         *time.Time
	Plan              *string
	SeatCount         *int
	HasSecretScanning *bool
	VerifiedDomain    string
}

type Orgs interface {
	OrgProfile(ctx context.Context, orgID string) OrgProfile
}

// Instance describes this deployment.
type Instance interface {
	// InstanceType is the license's instance type, e.g. "cloud" or "self-hosted".
	InstanceType() string
	// InstanceID identifies a self-hosted instance; ok is false when it cannot be read.
	InstanceID(ctx context.Context) (id string, ok bool)
}

type Config struct {
	IsCloud   bool
	Dedicated bool
	// Region is INTERNAL_REGION; "" when unset.
	Region string
	// PlatformVersion is INFISICAL_PLATFORM_VERSION; "" when unset.
	PlatformVersion string
}

type Deps struct {
	// Publisher is nil when telemetry is disabled: nothing is sent and Redis is not touched.
	Publisher Publisher
	// RangePublisher, Streams and RangeState carry aggregated events; they are set whenever Publisher is.
	RangePublisher RangePublisher
	Streams        Streams
	RangeState     RangeState
	// Metrics defaults to reporting nothing.
	Metrics  Metrics
	KeyStore KeyStore
	Orgs     Orgs
	Instance Instance
	Config   Config
	// The daily usage reports read these; they are set whenever Publisher is.
	UsageState    UsageState
	InstanceStats InstanceStats
	PKIUsage      PKIUsage
	PAMUsage      PAMUsage
	GatewayUsage  GatewayUsage
}

type Service struct {
	logger *slog.Logger
	deps   Deps

	now func() time.Time

	instanceIDMu sync.Mutex
	instanceID   string

	identifyFallback recentKeys
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	s := &Service{logger: logger, deps: *deps, now: time.Now}
	if s.deps.Metrics == nil {
		s.deps.Metrics = noMetrics{}
	}
	return s
}

type noMetrics struct{}

func (noMetrics) Enabled() bool                                                    { return false }
func (noMetrics) ProductAnalyticsPublished(context.Context, string, int)           {}
func (noMetrics) ProductAnalyticsDropped(context.Context, string, DropReason, int) {}
func (noMetrics) ProductAnalyticsBacklog(context.Context, string, int64)           {}

func groupIdentifyKey(orgID string) string { return "telemetry-group-identify:" + orgID }

// Dedup sends at most one event per key within the window, for events a page fires on every poll.
type Dedup struct {
	Key string
	TTL time.Duration
}

// Event is one product analytics event.
type Event struct {
	Name       models.Event
	DistinctID string
	// OrganizationID groups the event under its org; "" for an event outside any org.
	OrganizationID   string
	OrganizationName string
	Properties       map[string]any
	// Channel is the client kind (web, cli, ...), recorded as the channel property when set.
	Channel string
	// Anonymous records the event without creating a person for a synthesized distinct ID.
	Anonymous bool
	Dedup     *Dedup
}

// DistinctID is the PostHog person an actor's events belong to.
//
// TODO(port): auth — the TS id is the user's username and, for service tokens, the creator's
// email; auth.Identity carries the email only, which is the username for every account created by
// signup, and does not carry service tokens.
func DistinctID(actor *auth.Identity) string {
	switch actor.Actor {
	case auth.ActorTypeUser:
		if actor.Email != "" {
			return actor.Email
		}
	case auth.ActorTypeIdentity:
		return "identity-" + actor.ActorID.String()
	}
	return "unknown-auth-data"
}

// Record sends the event in the background and returns at once.
func (s *Service) Record(ctx context.Context, event Event) {
	if s.deps.Publisher == nil {
		return
	}
	background, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	go func() {
		defer cancel()
		s.Send(background, event)
	}()
}

// Send records the event before returning.
func (s *Service) Send(ctx context.Context, event Event) {
	enabled := s.deps.Publisher != nil
	if enabled && !s.deps.Config.IsCloud && event.Name.CountsSecrets() {
		// JSON numbers decode as float64; in-process callers pass ints.
		var secrets int64
		switch count := event.Properties["numberOfSecrets"].(type) {
		case int:
			secrets = int64(count)
		case int64:
			secrets = count
		case float64:
			secrets = int64(count)
		}
		_, err := s.deps.KeyStore.IncrementBy(ctx, secretProcessedKey, secrets)
		if err == nil {
			_, err = s.deps.KeyStore.IncrementBy(ctx, secretOperationsKey, 1)
		}
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to increment telemetry secret counters in Redis", slog.Any("error", err))
		}
	}
	if !enabled {
		return
	}

	if event.Dedup != nil {
		first, err := s.deps.KeyStore.SetItemWithExpiryNX(ctx, event.Dedup.Key, event.Dedup.TTL, "1")
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to check telemetry dedup cache", slog.String("event", string(event.Name)), slog.Any("error", err))
		} else if !first {
			return
		}
	}

	properties := make(map[string]any, len(event.Properties)+3)
	for key, value := range event.Properties {
		properties[key] = value
	}
	if event.Channel != "" {
		properties["channel"] = event.Channel
	}

	if event.Name.IsAggregated() {
		s.buffer(ctx, event, properties)
		return
	}

	// A group identify is itself an event under the distinct ID, so an anonymous event skips it:
	// it would create the person the anonymous flag is there to avoid.
	if event.OrganizationID != "" && !event.Anonymous {
		s.identifyOrg(ctx, event)
	}
	if event.Anonymous {
		properties["$process_person_profile"] = false
	}
	if instanceID := s.cachedInstanceID(ctx); instanceID != "" {
		properties["instanceId"] = instanceID
	}
	var groups map[string]string
	if event.OrganizationID != "" {
		groups = map[string]string{"organization": event.OrganizationID}
	}
	s.deps.Publisher.Capture(string(event.Name), event.DistinctID, properties, groups)
}

func (s *Service) identifyOrg(ctx context.Context, event Event) {
	first, err := s.deps.KeyStore.SetItemWithExpiryNX(ctx, groupIdentifyKey(event.OrganizationID), groupIdentifyTTL, "1")
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to identify PostHog organization", slog.Any("error", err))
		return
	}
	if !first {
		return
	}
	s.deps.Publisher.GroupIdentify("organization", event.OrganizationID, event.DistinctID, s.orgGroupProperties(ctx, event.OrganizationID, event.OrganizationName))
}

func (s *Service) orgGroupProperties(ctx context.Context, orgID, orgName string) map[string]any {
	instanceType := s.deps.Instance.InstanceType()
	isCloud := instanceType == "cloud"
	deployment := "self-hosted"
	switch {
	case isCloud && s.deps.Config.Region == "eu":
		deployment = "eu-cloud"
	case isCloud:
		deployment = "us-cloud"
	case s.deps.Config.Dedicated:
		deployment = "dedicated"
	}
	properties := map[string]any{"is_cloud": isCloud, "instance_type": instanceType, "deployment_type": deployment}
	if s.deps.Config.Region != "" {
		properties["region"] = s.deps.Config.Region
	}

	profile := s.deps.Orgs.OrgProfile(ctx, orgID)
	if orgName == "" {
		orgName = profile.Name
	}
	if orgName != "" {
		properties["name"] = orgName
	}
	if profile.CreatedAt != nil {
		properties["created_at"] = profile.CreatedAt.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if profile.Plan != nil {
		properties["plan"] = *profile.Plan
	}
	if profile.SeatCount != nil {
		properties["seat_count"] = *profile.SeatCount
	}
	if profile.HasSecretScanning != nil {
		properties["has_secret_scanning"] = *profile.HasSecretScanning
	}
	if profile.VerifiedDomain != "" {
		properties["domain"] = profile.VerifiedDomain
	}
	return properties
}

// cachedInstanceID is "" on cloud. A failed read is retried on the next event.
func (s *Service) cachedInstanceID(ctx context.Context) string {
	if s.deps.Config.IsCloud {
		return ""
	}
	s.instanceIDMu.Lock()
	defer s.instanceIDMu.Unlock()
	if s.instanceID == "" {
		if id, ok := s.deps.Instance.InstanceID(ctx); ok {
			s.instanceID = id
		}
	}
	return s.instanceID
}
