package models

import (
	"regexp"
	"strconv"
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
