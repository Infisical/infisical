package server

import (
	"context"
	"errors"
	"github.com/infisical/api/internal/platform/egress"
	"log/slog"
	"os"

	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/telemetry/posthog"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/pg"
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
					IsCloud: cfg.IsCloud, Region: cfg.InternalRegion,
					// TODO(port): config. INFISICAL_DEDICATED is not in the shared config yet.
					Dedicated: os.Getenv("INFISICAL_DEDICATED") == "true",
				},
			}
			if cfg.TelemetryEnabled && cfg.PosthogProjectAPIKey != "" {
				deps.Publisher = posthog.New(ctx, w.Logger, egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.IsDevelopmentMode}, cfg.PosthogHost, cfg.PosthogProjectAPIKey)
			}
			Provide(w, telemetryServiceName, telemetryservice.New(ctx, w.Logger, deps))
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
