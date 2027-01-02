package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Pinger is a connection that can be probed (the Redis client).
type Pinger interface {
	Ping(ctx context.Context) error
}

// CheckOptions configure Check. It ports bootstrapCheck in
// backend/src/server/boot-strap-check.ts: the lines go to the console, not the
// structured log, because operators read them in `docker logs` on first start.
type CheckOptions struct {
	Out    io.Writer
	Logger *slog.Logger
	DB     *pgxpool.Pool
	Redis  Pinger
	// VerifySMTP connects and authenticates to the configured SMTP server.
	VerifySMTP func(ctx context.Context) error

	DevelopmentMode   bool
	RedisSentinelMode bool
	SMTPHost          string
	SMTPPort          int
	SiteURL           string
	Port              int
}

// Check reports whether SMTP, Postgres and Redis are reachable. A failed check
// is printed and never stops the boot. The returned function prints the welcome
// message and is called once the server is built, just before it listens.
func Check(ctx context.Context, opts *CheckOptions) (welcome func(ctx context.Context) error) {
	welcome = func(ctx context.Context) error { return printWelcome(ctx, opts) }
	say := func(format string, args ...any) {
		fmt.Fprintf(opts.Out, format+"\n", args...) //nolint:errcheck // a console that cannot be written to must not stop the boot
	}

	if opts.DevelopmentMode {
		say("Development mode. Skipping initial check")
		return welcome
	}

	say("Checking configurations...")
	say("Testing smtp connection")
	if err := opts.VerifySMTP(ctx); err != nil {
		opts.Logger.ErrorContext(ctx, "SMTP error", slog.Any("error", err))
		say("SMTP - Failed to connect to %s:%d", opts.SMTPHost, opts.SMTPPort)
	} else {
		say("SMTP - Verified connection to %s:%d", opts.SMTPHost, opts.SMTPPort)
	}

	say("Testing Postgres connection")
	if _, err := opts.DB.Exec(ctx, "SELECT NOW()"); err != nil {
		say("Failed to connect to PostgreSQL")
		opts.Logger.ErrorContext(ctx, "postgres connection check failed", slog.Any("error", err))
	} else {
		say("PostgreSQL - Connected successfully")
	}

	say("Testing redis connection")
	if err := opts.Redis.Ping(ctx); err != nil {
		say("Redis - Failed to connect")
	} else {
		say("Redis successfully connected")
		if opts.RedisSentinelMode {
			say("Redis Sentinel Mode")
		}
	}
	return welcome
}

func printWelcome(ctx context.Context, opts *CheckOptions) error {
	initialized, err := instanceInitialized(ctx, opts.DB)
	if err != nil {
		return err
	}
	_, err = fmt.Fprint(opts.Out, WelcomeMessage(initialized, opts.SiteURL, opts.Port))
	return err
}

// WelcomeMessage points the operator at admin signup on a new instance and at the admin panel afterwards.
func WelcomeMessage(initialized bool, siteURL string, port int) string {
	baseURL := siteURL
	if baseURL == "" {
		baseURL = fmt.Sprintf("http://localhost:%d", port)
	}
	if !initialized {
		return "Welcome to Infisical\n\nCreate your Infisical administrator account at:\n" + baseURL + "/admin/signup\n\n"
	}
	return "Welcome back!\n\nTo access Infisical Administrator Panel open\n" + baseURL + "/admin\n\nTo access Infisical server\n" + baseURL + "\n\n"
}

// instanceInitialized reads whether the first admin signed up.
// TODO(port): instance-config. Replace with InstanceConfigCoreModule.readInitialized.
func instanceInitialized(ctx context.Context, db *pgxpool.Pool) (bool, error) {
	var initialized *bool
	err := db.QueryRow(ctx,
		`SELECT initialized FROM super_admin WHERE id = '00000000-0000-0000-0000-000000000000'`,
	).Scan(&initialized)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("bootstrap: reading instance settings: %w", err)
	}
	return initialized != nil && *initialized, nil
}
