package server

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	telemetrymetrics "github.com/infisical/api/internal/domain/platform/telemetry/metrics"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/keystore"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/telemetry/posthog"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	telemetrystore "github.com/infisical/api/internal/domain/platform/telemetry/store"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// telemetryServiceName resolves the product analytics recorder: Resolve[*telemetryservice.Service].
const telemetryServiceName = "platform/telemetry"

func init() {
	RegisterDomain(Domain{
		Name: telemetryServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			deps := &telemetryservice.Deps{
				KeyStore: w.Infra.KeyStore,
				Orgs:     telemetryOrgs{w: w, db: w.Infra.DB, logger: w.Logger},
				Instance: telemetryInstance{w: w, db: w.Infra.DB},
				Config: telemetryservice.Config{
					IsCloud: cfg.IsCloud, Region: cfg.InternalRegion, PlatformVersion: cfg.InfisicalPlatformVersion,
					// TODO(port): config. INFISICAL_DEDICATED is not in the shared config yet.
					Dedicated: os.Getenv("INFISICAL_DEDICATED") == "true",
				},
			}
			if cfg.TelemetryEnabled && cfg.PosthogProjectAPIKey != "" {
				client := posthog.New(ctx, w.Logger, egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.IsDevelopmentMode}, cfg.PosthogHost, cfg.PosthogProjectAPIKey)
				deps.Publisher, deps.RangePublisher = client, client
				deps.Streams = telemetryStreams{client: w.Infra.Redis}
				deps.RangeState = telemetryRangeState{KeyStore: w.Infra.KeyStore, client: w.Infra.Redis}
				deps.UsageState = telemetryUsageState{w.Infra.KeyStore}
				deps.InstanceStats = telemetrystore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
				deps.PKIUsage = telemetryPKIUsage{db: w.Infra.DB}
				deps.PAMUsage = telemetryPAMUsage{db: w.Infra.DB}
				deps.GatewayUsage = telemetryGatewayUsage{db: w.Infra.DB}
				metrics, err := telemetrymetrics.NewProductAnalytics(cfg.OTELTelemetryCollectionEnabled)
				if err != nil {
					return err
				}
				deps.Metrics = metrics
			}
			svc := telemetryservice.New(ctx, w.Logger, deps)
			Provide(w, telemetryServiceName, svc)
			if deps.Publisher != nil {
				go runAggregatedEventsCron(ctx, w.Logger, w.Infra.KeyStore, svc)
				startTelemetryUsageCrons(ctx, w.Logger, w.Infra.KeyStore, svc, cfg.IsCloud)
			}
			return nil
		},
		Mount: func(*Wiring) {},
	})
}

// telemetryOrgs describes an org from the organizations and email domain tables and its plan.
// TODO(port): organizations. Replace the queries with the organizations domain's service.
type telemetryOrgs struct {
	w      *Wiring
	db     pg.DB
	logger *slog.Logger
}

func (o telemetryOrgs) OrgProfile(ctx context.Context, orgID string) telemetryservice.OrgProfile {
	var profile telemetryservice.OrgProfile
	args := pgx.NamedArgs{"orgId": orgID}

	err := o.db.Replica().QueryRow(ctx, `SELECT name, "createdAt" FROM organizations WHERE id::text = @orgId`, args).Scan(&profile.Name, &profile.CreatedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		o.logger.ErrorContext(ctx, "Failed to fetch org details for PostHog group properties", slog.Any("error", err))
	}

	license := Resolve[*licenseservice.Service](o.w, licenseServiceName)
	if seats, err := license.GetSeatUsage(ctx, orgID); err != nil {
		o.logger.ErrorContext(ctx, "Failed to fetch org plan for PostHog group properties", slog.Any("error", err))
	} else {
		plan := license.GetPlan(ctx, orgID)
		slug := plan.Slug()
		if slug == "" {
			slug = "free"
		}
		hasSecretScanning := plan.Has(licensemodels.FeatureSecretScanning)
		profile.Plan, profile.SeatCount, profile.HasSecretScanning = &slug, &seats.MembersUsed, &hasSecretScanning
	}

	err = o.db.Replica().QueryRow(ctx, `SELECT domain FROM email_domains WHERE "orgId"::text = @orgId AND status = 'verified' LIMIT 1`, args).Scan(&profile.VerifiedDomain)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		o.logger.ErrorContext(ctx, "Failed to fetch org domain for PostHog group properties", slog.Any("error", err))
	}
	return profile
}

type telemetryInstance struct {
	w  *Wiring
	db pg.DB
}

func (i telemetryInstance) InstanceType() string {
	return string(Resolve[*licenseservice.Service](i.w, licenseServiceName).InstanceEntitlements().InstanceType())
}

// TODO(port): instance-config. Replace with the instance config service's settings.
func (i telemetryInstance) InstanceID(ctx context.Context) (string, bool) {
	var instanceID string
	err := i.db.Replica().QueryRow(ctx, `SELECT "instanceId"::text FROM super_admin LIMIT 1`).Scan(&instanceID)
	return instanceID, err == nil && instanceID != ""
}

const (
	aggregatedEventsInterval = 10 * time.Minute
	// A run stops starting new ranges short of the next fire: two runs draining one shard publish it twice.
	aggregatedEventsDrainBudget    = 7 * time.Minute
	aggregatedEventsNextFireMargin = 15 * time.Second
	aggregatedEventsLease          = 8 * time.Minute
)

// runAggregatedEventsCron drains the aggregated event buffer on every tenth minute ("*/10 * * * *")
// until ctx ends. Every pod's timer fires; the first to take the fire's key runs it.
// TODO(port): queue-cron. Register with the shared cron manager once it exists.
func runAggregatedEventsCron(ctx context.Context, logger *slog.Logger, keyStore keystore.KeyStore, svc *telemetryservice.Service) {
	for {
		nextFire := time.Now().Truncate(aggregatedEventsInterval).Add(aggregatedEventsInterval)
		timer := time.NewTimer(time.Until(nextFire))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}

		acquired, err := keyStore.SetItemWithExpiryNX(ctx, "cron-run:telemetry-aggregated-events:"+nextFire.UTC().Format(time.RFC3339), aggregatedEventsLease, "1")
		if err != nil || !acquired {
			continue
		}
		now := time.Now()
		deadline := now.Add(aggregatedEventsDrainBudget)
		if beforeNextFire := nextFire.Add(aggregatedEventsInterval - aggregatedEventsNextFireMargin); beforeNextFire.Before(deadline) {
			deadline = beforeNextFire
		}
		if err := svc.ProcessAggregatedEvents(ctx, deadline); err != nil {
			logger.ErrorContext(ctx, "Failed to process aggregated product analytics events", slog.Any("error", err))
		}
	}
}

// telemetryStreams is the Redis stream access of the aggregated event buffer.
// TODO(port): keystore. Move to the key store once it has stream range, trim and length.
type telemetryStreams struct{ client redis.UniversalClient }

func (s telemetryStreams) Add(ctx context.Context, key, payload string, maxLen int64, ttl time.Duration) error {
	pipe := s.client.TxPipeline()
	pipe.XAdd(ctx, &redis.XAddArgs{Stream: key, MaxLen: maxLen, Approx: true, ID: "*", Values: []string{"data", payload}})
	pipe.Expire(ctx, key, ttl)
	_, err := pipe.Exec(ctx)
	return err
}

func (s telemetryStreams) Range(ctx context.Context, key, start, end string, count int64) ([]telemetryservice.StreamEntry, error) {
	messages, err := s.client.XRangeN(ctx, key, start, end, count).Result()
	if err != nil {
		return nil, err
	}
	entries := make([]telemetryservice.StreamEntry, len(messages))
	for i, message := range messages {
		payload, _ := message.Values["data"].(string)
		entries[i] = telemetryservice.StreamEntry{ID: message.ID, Payload: payload}
	}
	return entries, nil
}

func (s telemetryStreams) TrimBefore(ctx context.Context, key, minID string) (int64, error) {
	return s.client.XTrimMinID(ctx, key, minID).Result()
}

func (s telemetryStreams) Len(ctx context.Context, key string) (int64, error) {
	return s.client.XLen(ctx, key).Result()
}

type telemetryRangeState struct {
	keystore.KeyStore
	client redis.UniversalClient
}

var deleteIfValueScript = redis.NewScript(`if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0`)

func (s telemetryRangeState) DeleteItemIfValue(ctx context.Context, key, value string) (bool, error) {
	deleted, err := deleteIfValueScript.Run(ctx, s.client, []string{key}, value).Int64()
	return deleted == 1, err
}
