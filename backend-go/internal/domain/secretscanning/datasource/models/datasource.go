// Package models holds Secret Scanning data sources: a connected GitHub, GitLab or Bitbucket account whose
// repositories are scanned. Reads are plain shapes; the dashboard summary is derived from a data source's scans.
package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

type Type string

const (
	TypeGitHub    Type = "github"
	TypeGitLab    Type = "gitlab"
	TypeBitbucket Type = "bitbucket"
)

type Option struct {
	Name       string
	Type       Type
	Connection string
}

// Options is sorted by name, as the TS backend returns it.
var Options = []Option{
	{Name: "Bitbucket", Type: TypeBitbucket, Connection: "bitbucket"},
	{Name: "GitHub", Type: TypeGitHub, Connection: "github-radar"},
	{Name: "GitLab", Type: TypeGitLab, Connection: "gitlab"},
}

// DisplayName is the provider's name as error messages spell it.
func (t Type) DisplayName() string {
	switch t {
	case TypeGitHub:
		return "GitHub"
	case TypeGitLab:
		return "GitLab"
	case TypeBitbucket:
		return "Bitbucket"
	default:
		return string(t)
	}
}

type Connection struct {
	ID   uuid.UUID
	App  string
	Name string
}

type DataSource struct {
	ID                      uuid.UUID
	ExternalID              *string
	Name                    string
	Description             *string
	Type                    Type
	Config                  json.RawMessage
	ConnectionID            *uuid.UUID
	Connection              *Connection
	IsAutoScanEnabled       *bool
	ProjectID               string
	CreatedAt               time.Time
	UpdatedAt               time.Time
	IsDisconnected          bool
	IsHistoricalScanEnabled bool
	IsScanNewCommitsEnabled bool
	IsDiscoveryEnabled      bool
}

type Scan struct {
	DataSourceID  uuid.UUID
	Status        string
	StatusMessage *string
	CreatedAt     time.Time
	StartedAt     *time.Time
}

type Summary struct {
	DataSource
	LastScannedAt         *time.Time
	LastScanStatus        *string
	LastScanStatusMessage *string
	UnresolvedFindings    *int
	ResourceCount         int
}

// Summarize reports the latest scan's status, the latest start time (a queued scan has not started yet), and
// unresolved findings only once the data source has been scanned.
func Summarize(ds DataSource, scans []Scan, resourceCount, unresolvedFindings int) Summary {
	s := Summary{DataSource: ds, ResourceCount: resourceCount}
	var last *Scan
	for i := range scans {
		scan := &scans[i]
		if last == nil || scan.CreatedAt.After(last.CreatedAt) {
			last = scan
		}
		if scan.StartedAt != nil && (s.LastScannedAt == nil || scan.StartedAt.After(*s.LastScannedAt)) {
			s.LastScannedAt = scan.StartedAt
		}
	}
	if last != nil {
		status := last.Status
		s.LastScanStatus, s.LastScanStatusMessage = &status, last.StatusMessage
		s.UnresolvedFindings = &unresolvedFindings
	}
	return s
}
