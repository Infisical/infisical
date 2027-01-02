package models

import (
	"time"

	"github.com/google/uuid"
)

// Resource is one repository or project a data source scans.
type Resource struct {
	ID           uuid.UUID
	ExternalID   string
	Name         string
	DataSourceID uuid.UUID
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// ResourceSummary is a resource with its latest scan and unresolved finding count, as the dashboard lists it.
type ResourceSummary struct {
	Resource
	LastScannedAt         *time.Time
	LastScanStatus        *string
	LastScanStatusMessage *string
	UnresolvedFindings    int
}

type ResourceOrderBy string

const (
	ResourceOrderByName        ResourceOrderBy = "name"
	ResourceOrderByStatus      ResourceOrderBy = "status"
	ResourceOrderByLastScanned ResourceOrderBy = "lastScanned"
)

type ResourceFilter struct {
	Search     string
	OrderBy    ResourceOrderBy
	Descending bool
	Offset     int
	Limit      int
}

const (
	ScanStatusCompleted = "completed"
	ScanStatusFailed    = "failed"
	ScanStatusQueued    = "queued"
	ScanStatusScanning  = "scanning"
)

// StatusRank is the position a resource takes when sorted by status ascending: the status the UI shows, where an
// unfinished or failed last scan wins over findings.
func (r ResourceSummary) StatusRank() int {
	switch {
	case r.LastScanStatus != nil && *r.LastScanStatus == ScanStatusFailed:
		return 0
	case r.LastScanStatus != nil && *r.LastScanStatus == ScanStatusScanning:
		return 2
	case r.LastScanStatus != nil && *r.LastScanStatus == ScanStatusQueued:
		return 3
	case r.LastScanStatus == nil:
		return 4
	case r.UnresolvedFindings > 0:
		return 1
	default:
		return 5
	}
}

// ScanRecord is one scan of a resource as the API returns it.
type ScanRecord struct {
	ID                uuid.UUID
	Status            string
	StatusMessage     *string
	Type              string
	ResourceID        uuid.UUID
	CreatedAt         time.Time
	StartedAt         *time.Time
	TriggeredByUserID *uuid.UUID
	CompletedAt       *time.Time
	Trigger           *string
}

// ScanWithFindings counts the distinct findings a scan located, split by whether they are still unresolved.
type ScanWithFindings struct {
	ScanRecord
	UnresolvedFindings int
	ResolvedFindings   int
	ResourceName       string
}

// DetachScope names the resources whose findings are detached before they are deleted: either listed resources or
// every resource of a data source.
type DetachScope struct {
	ResourceIDs  []uuid.UUID
	DataSourceID *uuid.UUID
}
