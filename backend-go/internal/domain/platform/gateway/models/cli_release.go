package models

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// CLIRelease is a CLI release as the instance's update check last read it from GitHub.
type CLIRelease struct {
	Version     string
	PublishedAt time.Time
	IsUrgent    bool
}

// The CLI ships several releases a week and most do not change the gateway, so a newer patch
// release alone is worth an update only once it has been out this long. A newer minor or major
// version, or a release marked urgent, is worth one right away.
const patchUpdateGrace = 30 * 24 * time.Hour

var releaseVersionPattern = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)$`)

type cliVersion [3]int

// parseReleaseVersion reads a plain major.minor.patch release; a build from source ("devel") or
// a snapshot ("0.43.131-devel") is not one.
func parseReleaseVersion(version string) (cliVersion, bool) {
	match := releaseVersionPattern.FindStringSubmatch(version)
	if match == nil {
		return cliVersion{}, false
	}
	var parsed cliVersion
	for i := range parsed {
		n, err := strconv.Atoi(match[i+1])
		if err != nil {
			return cliVersion{}, false
		}
		parsed[i] = n
	}
	return parsed, true
}

// compare orders by release, not text: 0.43.9 is older than 0.43.131.
func (v cliVersion) compare(other cliVersion) int {
	for i := range v {
		if v[i] != other[i] {
			return v[i] - other[i]
		}
	}
	return 0
}

// RecommendedCLIVersion is the newest CLI release when an update to it is worth recommending for
// this gateway, and nil otherwise, including when no releases are known.
func (g *Gateway) RecommendedCLIVersion(releases []CLIRelease, now time.Time) *string {
	if g.rec.CLIVersionReportedAt == nil {
		return nil
	}
	type knownRelease struct {
		CLIRelease
		version cliVersion
	}
	var known []knownRelease
	for _, release := range releases {
		if version, ok := parseReleaseVersion(release.Version); ok {
			known = append(known, knownRelease{CLIRelease: release, version: version})
		}
	}
	if len(known) == 0 {
		return nil
	}
	latest := known[0]
	for _, release := range known[1:] {
		if release.version.compare(latest.version) > 0 {
			latest = release
		}
	}
	// Only a CLI older than v0.43.131 reports no version.
	if g.rec.CLIVersion == nil || *g.rec.CLIVersion == "" {
		return &latest.Version
	}
	current, ok := parseReleaseVersion(*g.rec.CLIVersion)
	if !ok || latest.version.compare(current) <= 0 {
		return nil
	}
	if latest.version[0] != current[0] || latest.version[1] != current[1] {
		return &latest.Version
	}
	var supersededAt time.Time
	for _, release := range known {
		if release.version.compare(current) <= 0 {
			continue
		}
		if release.IsUrgent {
			return &latest.Version
		}
		if supersededAt.IsZero() || release.PublishedAt.Before(supersededAt) {
			supersededAt = release.PublishedAt
		}
	}
	if now.Sub(supersededAt) >= patchUpdateGrace {
		return &latest.Version
	}
	return nil
}

// OldestAndNewestRelease picks the oldest and newest of the versions gateways reported, by
// release order. A reported version may carry a build suffix ("0.43.131-devel"), which is kept
// in the result and ignored for the ordering; a version with no release number ("devel") is
// skipped. Both are nil when no version has a release number.
func OldestAndNewestRelease(versions []string) (oldest, newest *string) {
	var oldestRelease, newestRelease cliVersion
	for _, version := range versions {
		base, _, _ := strings.Cut(version, "-")
		release, ok := parseReleaseVersion(base)
		if !ok {
			continue
		}
		if oldest == nil || release.compare(oldestRelease) < 0 {
			oldest, oldestRelease = &version, release
		}
		if newest == nil || release.compare(newestRelease) >= 0 {
			newest, newestRelease = &version, release
		}
	}
	return oldest, newest
}

const (
	cliUserAgentName      = "cli"
	cliDevelopmentVersion = "devel"
)

var reportedCLIVersion = regexp.MustCompile(`^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-devel|-SNAPSHOT-[0-9a-f]{7,40})?$`)

// CLIVersionReport is what a gateway's user agent says about the CLI it runs. It is written on every
// connect, register and heartbeat, nulls included, so a downgrade or a non-CLI caller clears a stale version.
type CLIVersionReport struct {
	Version    *string
	ReportedAt *time.Time
}

// ReportCLIVersion reads the user agent "cli/<version>". A CLI that sends no version is still a CLI,
// so ReportedAt is set without a version.
func ReportCLIVersion(userAgent string, now time.Time) CLIVersionReport {
	if userAgent == cliUserAgentName {
		return CLIVersionReport{ReportedAt: &now}
	}
	segment, isCLI := strings.CutPrefix(userAgent, cliUserAgentName+"/")
	if !isCLI || segment == "" || (segment != cliDevelopmentVersion && !reportedCLIVersion.MatchString(segment)) {
		return CLIVersionReport{}
	}
	return CLIVersionReport{Version: &segment, ReportedAt: &now}
}
