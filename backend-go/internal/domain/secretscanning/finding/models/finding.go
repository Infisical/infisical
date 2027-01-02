// Package models holds Secret Scanning findings: one secret value in a project and the places it was found.
// Spec: backend/src/ee/services/secret-scanning-v2 (secret-scanning-v2-dal.ts findings/locations).
package models

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"
)

const (
	StatusResolved      = "resolved"
	StatusUnresolved    = "unresolved"
	StatusFalsePositive = "false-positive"
	StatusIgnore        = "ignore"
)

var Statuses = []string{StatusResolved, StatusUnresolved, StatusFalsePositive, StatusIgnore}

// StatusSortOrder is the order findings take when sorted by status ascending.
var StatusSortOrder = []string{StatusUnresolved, StatusResolved, StatusFalsePositive, StatusIgnore}

func IsStatus(s string) bool { return slices.Contains(Statuses, s) }

const (
	OrderByLastDetectedAt = "lastDetectedAt"
	OrderByCreatedAt      = "createdAt"
	OrderByRule           = "rule"
	OrderByResourceName   = "resourceName"
	// OrderByAuthor sorts by the author of the finding's first location; a finding can have several.
	OrderByAuthor        = "author"
	OrderByStatus        = "status"
	OrderByLocationCount = "locationCount"
)

const MaxTriageCommentLength = 1024

// Details is the scanner's report of one match. Only these keys are returned by the API.
type Details struct {
	Description string   `json:"description"`
	StartLine   float64  `json:"startLine"`
	EndLine     float64  `json:"endLine"`
	StartColumn float64  `json:"startColumn"`
	EndColumn   float64  `json:"endColumn"`
	File        string   `json:"file"`
	Link        string   `json:"link"`
	SymlinkFile string   `json:"symlinkFile"`
	Commit      string   `json:"commit"`
	Entropy     float64  `json:"entropy"`
	Author      string   `json:"author"`
	Email       string   `json:"email"`
	Date        string   `json:"date"`
	Message     string   `json:"message"`
	Tags        []string `json:"tags"`
	RuleID      string   `json:"ruleID"`
	Fingerprint string   `json:"fingerprint"`
}

func ParseDetails(raw json.RawMessage) Details {
	var d Details
	_ = json.Unmarshal(raw, &d)
	if d.Tags == nil {
		d.Tags = []string{}
	}
	return d
}

// Resource is a resource a finding was found in, with how many of its locations are there.
type Resource struct {
	ID             uuid.UUID `json:"id"`
	Name           string    `json:"name"`
	DataSourceID   uuid.UUID `json:"dataSourceId"`
	DataSourceName string    `json:"dataSourceName"`
	DataSourceType string    `json:"dataSourceType"`
	LocationCount  int       `json:"locationCount"`
}

// Finding is a finding row. ResourceID, ScanID, Fingerprint and Details describe its first location and are
// deprecated: a finding's resources are the ones its locations are in.
type Finding struct {
	ID              uuid.UUID
	Rule            string
	Severity        string
	Status          string
	TriageComment   *string
	Fingerprint     string
	Details         json.RawMessage
	ScanID          uuid.UUID
	ResourceID      uuid.UUID
	Confidence      *string
	TriagedByUserID *uuid.UUID
	TriagedAt       *time.Time
	ResolvedAt      *time.Time
	LastDetectedAt  time.Time
	CreatedByScanID *uuid.UUID
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// FindingDetails is a finding with its project, named resource and every resource it was found in.
type FindingDetails struct {
	Finding
	ProjectID      string
	DataSourceID   uuid.UUID
	DataSourceName string
	DataSourceType string
	ResourceName   string
	LocationCount  int
	Resources      []Resource
}

type Location struct {
	ID           uuid.UUID
	FindingID    uuid.UUID
	ResourceID   uuid.UUID
	ScanID       uuid.UUID
	Fingerprint  string
	Rule         string
	Details      json.RawMessage
	CreatedAt    time.Time
	ResourceName string
}

// ListFilter narrows a project's findings. ResourceID, DataSourceID and ScanID also decide which of a finding's
// resources is listed first.
type ListFilter struct {
	Status        *string
	DataSourceID  *uuid.UUID
	ResourceID    *uuid.UUID
	ScanID        *uuid.UUID
	OrderBy       string
	Descending    bool
	Offset, Limit int
}

type LocationFilter struct {
	ResourceID    *uuid.UUID
	Offset, Limit int
}

// Triage is the change a user makes to a finding. TriageCommentSet distinguishes a comment left out from null.
type Triage struct {
	Status           *string
	TriageCommentSet bool
	TriageComment    *string
}

// Patch is the columns a triage writes; nil pointers leave a column unchanged.
type Patch struct {
	Status           *string
	TriageCommentSet bool
	TriageComment    *string
	Triaged          bool
	TriagedAt        time.Time
	TriagedByUserID  *uuid.UUID
	ResolvedAtSet    bool
	ResolvedAt       *time.Time
}

// PatchFor decides the columns a triage writes: triage time and user when the status changes or a comment is
// sent, and the resolution time when the status changes.
func PatchFor(current *Finding, t Triage, now time.Time, userID *uuid.UUID) (Patch, bool) {
	isStatusChange := t.Status != nil && *t.Status != current.Status
	p := Patch{Status: t.Status, TriageCommentSet: t.TriageCommentSet, TriageComment: t.TriageComment}
	if isStatusChange || t.TriageCommentSet {
		p.Triaged, p.TriagedAt, p.TriagedByUserID = true, now, userID
	}
	if isStatusChange {
		p.ResolvedAtSet = true
		if *t.Status == StatusResolved {
			p.ResolvedAt = &now
		}
	}
	return p, isStatusChange
}
