// Package service tells a self-hosted instance that a newer platform release exists and tells
// gateways which CLI releases exist.
//
// Both answers come from GitHub once a day and are served from the key store. The check is an
// optional hint: reads never fail and a failed refresh only delays it.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/updatecheck/models"
)

const (
	latestVersionKey = "update-check-latest-version"
	cliReleasesKey   = "update-check-cli-releases"
	// Both outlive several missed daily refreshes.
	latestVersionTTL = 14 * 24 * time.Hour
	cliReleasesTTL   = 7 * 24 * time.Hour

	latestReleaseURL = "https://api.github.com/repos/Infisical/infisical/releases/latest"
	// The newest page is enough: it holds months of releases, and a gateway older than all of them
	// is recommended an update either way.
	cliReleasesURL = "https://api.github.com/repos/Infisical/cli/releases?per_page=100"
)

type KeyStore interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

type Config struct {
	// IsInfisicalCloud is INFISICAL_CLOUD; IsCloud is true when a cloud license key is configured.
	IsInfisicalCloud  bool
	IsCloud           bool
	Disabled          bool
	HasOfflineLicense bool
	PlatformVersion   string
}

type Deps struct {
	KeyStore KeyStore
	// HTTP reaches api.github.com, with a ten second timeout.
	HTTP   *http.Client
	Config Config
}

type Service struct {
	logger *slog.Logger
	deps   Deps

	current         models.Version
	platformEnabled bool
	cliEnabled      bool
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	cfg := deps.Config
	current, comparable := models.ParsePlatformVersion(cfg.PlatformVersion)
	// An offline license marks an instance that is air-gapped on purpose.
	cliEnabled := !cfg.Disabled && !cfg.HasOfflineLicense
	return &Service{
		logger: logger, deps: *deps, current: current,
		// Cloud deploys continuously and dedicated instances run hash versions; gateways of both
		// still run whatever CLI release the customer installed.
		platformEnabled: cliEnabled && !cfg.IsInfisicalCloud && !cfg.IsCloud && comparable,
		cliEnabled:      cliEnabled,
	}
}

// Enabled reports whether there is anything to refresh.
func (s *Service) Enabled() bool { return s.platformEnabled || s.cliEnabled }

// Refresh fetches what is enabled. It is the daily job.
func (s *Service) Refresh(ctx context.Context) {
	if s.platformEnabled {
		s.refreshLatestVersion(ctx)
	}
	if s.cliEnabled {
		s.refreshCLIReleases(ctx)
	}
}

// RefreshMissing fetches what the key store does not hold, so a fresh instance is not blind until
// the first daily run.
func (s *Service) RefreshMissing(ctx context.Context) {
	if s.platformEnabled && s.missing(ctx, latestVersionKey) {
		s.refreshLatestVersion(ctx)
	}
	if s.cliEnabled && s.missing(ctx, cliReleasesKey) {
		s.refreshCLIReleases(ctx)
	}
}

func (s *Service) missing(ctx context.Context, key string) bool {
	cached, err := s.deps.KeyStore.GetItem(ctx, key)
	if err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to refresh at boot", slog.String("key", key), slog.Any("error", err))
		return false
	}
	return cached == ""
}

// AvailableUpdateVersion is the latest release when it is newer than this instance, "" otherwise
// (up to date, check disabled, nothing fetched yet, or the key store is unavailable).
func (s *Service) AvailableUpdateVersion(ctx context.Context) string {
	if !s.platformEnabled {
		return ""
	}
	latest, err := s.deps.KeyStore.GetItem(ctx, latestVersionKey)
	if err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to read latest platform version from the keystore", slog.Any("error", err))
		return ""
	}
	if version, ok := models.ParsePlatformVersion(latest); !ok || !version.NewerThan(s.current) {
		return ""
	}
	return latest
}

// cachedRelease is the key store shape, shared with pods of the TypeScript backend.
type cachedRelease struct {
	Version     *string `json:"version"`
	PublishedAt *string `json:"publishedAt"`
	IsUrgent    *bool   `json:"isUrgent"`
}

// CLIReleases lists the newest CLI releases, or none when the check is off or has not run yet.
func (s *Service) CLIReleases(ctx context.Context) []models.CLIRelease {
	if !s.cliEnabled {
		return nil
	}
	cached, err := s.deps.KeyStore.GetItem(ctx, cliReleasesKey)
	if err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to read CLI releases from the keystore", slog.Any("error", err))
		return nil
	}
	var entries []cachedRelease
	if cached == "" || json.Unmarshal([]byte(cached), &entries) != nil {
		return nil
	}
	releases := make([]models.CLIRelease, 0, len(entries))
	for _, entry := range entries {
		// One malformed entry discards the whole cache, as a failed schema parse does.
		if entry.Version == nil || entry.PublishedAt == nil || entry.IsUrgent == nil {
			return nil
		}
		published, _ := time.Parse(time.RFC3339, *entry.PublishedAt)
		releases = append(releases, models.CLIRelease{Version: *entry.Version, PublishedAt: published, Urgent: *entry.IsUrgent})
	}
	return releases
}

// A failed refresh stays quiet: an air-gapped instance cannot reach GitHub, and a miss only delays
// the hint until the next day.
func (s *Service) refreshLatestVersion(ctx context.Context) {
	var release struct {
		TagName any `json:"tag_name"`
	}
	if err := s.getJSON(ctx, latestReleaseURL, &release); err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to refresh latest platform version", slog.Any("error", err))
		return
	}
	tagName, _ := release.TagName.(string)
	latest := strings.TrimPrefix(strings.TrimPrefix(tagName, "v"), "V")
	if _, ok := models.ParsePlatformVersion(latest); !ok {
		s.logger.WarnContext(ctx, "update-check: could not interpret latest release tag", slog.Any("tagName", release.TagName))
		return
	}
	if err := s.deps.KeyStore.SetItemWithExpiry(ctx, latestVersionKey, latestVersionTTL, latest); err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to refresh latest platform version", slog.Any("error", err))
		return
	}
	s.logger.InfoContext(ctx, "update-check: refreshed latest platform version", slog.String("latestVersion", latest))
}

func (s *Service) refreshCLIReleases(ctx context.Context) {
	var page any
	if err := s.getJSON(ctx, cliReleasesURL, &page); err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to refresh CLI releases", slog.Any("error", err))
		return
	}
	items, _ := page.([]any)
	cached := make([]cachedRelease, 0, len(items))
	for _, item := range items {
		fields, _ := item.(map[string]any)
		tagName, hasTag := fields["tag_name"].(string)
		publishedAt, hasDate := fields["published_at"].(string)
		draft, hasDraft := fields["draft"].(bool)
		prerelease, hasPrerelease := fields["prerelease"].(bool)
		if !hasTag || !hasDate || !hasDraft || !hasPrerelease {
			continue
		}
		notes, _ := fields["body"].(string)
		release, ok := models.NewCLIRelease(tagName, publishedAt, notes, draft, prerelease)
		if !ok {
			continue
		}
		published := release.PublishedAt.Format("2006-01-02T15:04:05.000Z")
		cached = append(cached, cachedRelease{Version: &release.Version, PublishedAt: &published, IsUrgent: &release.Urgent})
	}
	if len(cached) == 0 {
		s.logger.WarnContext(ctx, "update-check: found no CLI releases in the GitHub response")
		return
	}
	encoded, err := json.Marshal(cached)
	if err == nil {
		err = s.deps.KeyStore.SetItemWithExpiry(ctx, cliReleasesKey, cliReleasesTTL, string(encoded))
	}
	if err != nil {
		s.logger.DebugContext(ctx, "update-check: failed to refresh CLI releases", slog.Any("error", err))
		return
	}
	s.logger.InfoContext(ctx, "update-check: refreshed CLI releases", slog.Int("count", len(cached)))
}

func (s *Service) getJSON(ctx context.Context, url string, into any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, http.NoBody)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	res, err := s.deps.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
		return fmt.Errorf("GET %s: status %d", url, res.StatusCode)
	}
	return json.NewDecoder(res.Body).Decode(into)
}
