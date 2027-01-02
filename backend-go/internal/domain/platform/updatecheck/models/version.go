// Package models holds the release versions the update check compares.
package models

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Version is a major.minor.patch release version.
type Version struct{ Major, Minor, Patch int }

var (
	platformVersionPattern = regexp.MustCompile(`^[vV]?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$`)
	cliVersionPattern      = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)$`)
)

// ParsePlatformVersion reads a release tag or platform version such as "v0.162.10", "0.162.10" or
// "0.162.10-nightly-20260721" (the suffix is ignored). ok is false for anything else: development
// builds and the hash versions of dedicated instances cannot be compared.
func ParsePlatformVersion(version string) (parsed Version, ok bool) {
	return parse(platformVersionPattern, strings.TrimSpace(version))
}

func parse(pattern *regexp.Regexp, version string) (Version, bool) {
	match := pattern.FindStringSubmatch(version)
	if match == nil {
		return Version{}, false
	}
	var parts [3]int
	for i := range parts {
		number, err := strconv.Atoi(match[i+1])
		if err != nil {
			return Version{}, false
		}
		parts[i] = number
	}
	return Version{Major: parts[0], Minor: parts[1], Patch: parts[2]}, true
}

func (v Version) NewerThan(other Version) bool {
	if v.Major != other.Major {
		return v.Major > other.Major
	}
	if v.Minor != other.Minor {
		return v.Minor > other.Minor
	}
	return v.Patch > other.Patch
}

// CLIRelease is a published Infisical CLI release a gateway can update to.
type CLIRelease struct {
	Version     string
	PublishedAt time.Time
	// Urgent releases make the CLI prompt for an update right away.
	Urgent bool
}

// The CLI's own update check treats a release whose notes contain this marker as urgent.
const urgentReleaseMarker = "#urgent"

// NewCLIRelease accepts a GitHub release only when it is a published plain vX.Y.Z tag: a draft, a
// prerelease or another release line in the repository is not something a gateway can update to.
func NewCLIRelease(tagName, publishedAt, notes string, draft, prerelease bool) (release CLIRelease, ok bool) {
	if draft || prerelease || !strings.HasPrefix(tagName, "v") {
		return CLIRelease{}, false
	}
	version := tagName[1:]
	if _, valid := parse(cliVersionPattern, version); !valid {
		return CLIRelease{}, false
	}
	published, err := time.Parse(time.RFC3339, publishedAt)
	if err != nil {
		return CLIRelease{}, false
	}
	return CLIRelease{Version: version, PublishedAt: published.UTC(), Urgent: strings.Contains(notes, urgentReleaseMarker)}, true
}
