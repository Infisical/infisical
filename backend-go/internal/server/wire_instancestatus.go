package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/instancestatus"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

func init() {
	var handler *instancestatus.Handler
	RegisterDomain(Domain{
		Name: "platform/instancestatus",
		Build: func(_ context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			// TODO(port): config-env. MAX_MACHINE_IDENTITY_TOKEN_AGE is not in config.Config yet.
			maxTokenAge, err := msDuration(envOr("MAX_MACHINE_IDENTITY_TOKEN_AGE", "90d"))
			if err != nil {
				return fmt.Errorf("MAX_MACHINE_IDENTITY_TOKEN_AGE: %w", err)
			}
			handler = instancestatus.NewHandler(instancestatus.Features{
				EmailConfigured:           cfg.IsSmtpConfigured,
				RedisConfigured:           cfg.IsRedisConfigured,
				SecretScanningConfigured:  cfg.IsSecretScanningConfigured,
				SAMLDefaultOrgSlug:        cfg.DefaultSAMLOrgSlug,
				MaxIdentityAccessTokenTTL: int64(maxTokenAge / time.Second),
			}, instanceStatusSettings{db: w.Infra.DB})
			return nil
		},
		Mount: func(w *Wiring) { handler.Register(w.Router) },
	})
}

// instanceStatusSettings reads the settings row directly.
// TODO(port): instance-config. Replace with instanceConfigService.getSettings and getOverridableEnv;
// until then an audit-log-storage override saved in the admin console (encryptedEnvOverrides) is not
// applied and only the environment variables are read.
type instanceStatusSettings struct{ db pg.DB }

func (s instanceStatusSettings) InstanceStatusSettings(ctx context.Context) (instancestatus.Settings, error) {
	settings := instancestatus.Settings{AuditLogStorageDisabled: auditLogStorageDisabledByEnv()}

	var allowSignUp *bool
	err := s.db.Replica().QueryRow(ctx,
		`SELECT "allowSignUp" FROM super_admin WHERE id = '00000000-0000-0000-0000-000000000000'`,
	).Scan(&allowSignUp)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		// The row is created on first read of the instance settings, with the column default.
		settings.AllowSignUp = true
	case err != nil:
		return settings, errutil.DatabaseErr("Failed to load instance settings").WithErrf("instanceStatusSettings: %w", err)
	default:
		settings.AllowSignUp = allowSignUp != nil && *allowSignUp
	}
	return settings, nil
}

// DISABLE_AUDIT_LOG_STORAGE is the deprecated alias and only applies when the current name is unset.
func auditLogStorageDisabledByEnv() bool {
	if value, set := os.LookupEnv("DISABLE_POSTGRES_AUDIT_LOG_STORAGE"); set {
		return value == "true"
	}
	return os.Getenv("DISABLE_AUDIT_LOG_STORAGE") == "true"
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

var msPattern = regexp.MustCompile(`^(-?\d*\.?\d+) *([a-z]*)$`)

// msDuration parses the duration strings of the npm `ms` package ("90d", "15m", "1.5h"),
// which is how the TS backend reads lifetime settings. A bare number is milliseconds.
func msDuration(value string) (time.Duration, error) {
	match := msPattern.FindStringSubmatch(strings.ToLower(strings.TrimSpace(value)))
	if match == nil {
		return 0, fmt.Errorf("%q is not a duration", value)
	}
	amount, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, fmt.Errorf("%q is not a duration", value)
	}
	var unit time.Duration
	switch match[2] {
	case "", "ms", "msec", "msecs", "millisecond", "milliseconds":
		unit = time.Millisecond
	case "s", "sec", "secs", "second", "seconds":
		unit = time.Second
	case "m", "min", "mins", "minute", "minutes":
		unit = time.Minute
	case "h", "hr", "hrs", "hour", "hours":
		unit = time.Hour
	case "d", "day", "days":
		unit = 24 * time.Hour
	case "w", "week", "weeks":
		unit = 7 * 24 * time.Hour
	case "y", "yr", "yrs", "year", "years":
		unit = time.Duration(365.25 * 24 * float64(time.Hour))
	default:
		return 0, fmt.Errorf("%q has an unknown unit", value)
	}
	return time.Duration(amount * float64(unit)), nil
}
