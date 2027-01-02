// Package models holds PAM discovery sources, their scan runs and the accounts a scan stages for import.
package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// Type is the kind of environment a discovery source scans.
type Type string

const (
	TypeActiveDirectory Type = "active-directory"
	TypeUnix            Type = "unix"
	TypePostgres        Type = "postgres"
	TypeMsSQL           Type = "mssql"
)

// TypeInfo describes a discovery type and the PAM account type whose credentials it scans with.
type TypeInfo struct {
	Type                  Type
	Name                  string
	Icon                  string
	CredentialAccountType string
}

// Types lists every supported discovery type in the order the API returns them.
func Types() []TypeInfo {
	return []TypeInfo{
		{Type: TypeActiveDirectory, Name: "Active Directory", Icon: "ActiveDirectory.png", CredentialAccountType: "windows-ad"},
		{Type: TypeUnix, Name: "Linux/Unix", Icon: "SSH.png", CredentialAccountType: "ssh"},
		{Type: TypePostgres, Name: "PostgreSQL", Icon: "Postgres.png", CredentialAccountType: "postgres"},
		{Type: TypeMsSQL, Name: "Microsoft SQL Server", Icon: "MsSql.png", CredentialAccountType: "mssql"},
	}
}

// Schedule is how often a source scans on its own.
type Schedule string

const (
	ScheduleManual Schedule = "manual"
	ScheduleDaily  Schedule = "daily"
	ScheduleWeekly Schedule = "weekly"
)

// RunStatus is the state of one scan.
type RunStatus string

const (
	RunRunning   RunStatus = "running"
	RunCompleted RunStatus = "completed"
	RunFailed    RunStatus = "failed"
)

// RunTrigger says what started a scan.
type RunTrigger string

const (
	TriggerManual   RunTrigger = "manual"
	TriggerSchedule RunTrigger = "schedule"
)

// SourceRecord is the stored state of a discovery source.
type SourceRecord struct {
	ID                     uuid.UUID
	ProjectID              string
	Name                   string
	DiscoveryType          Type
	GatewayID              *uuid.UUID
	GatewayPoolID          *uuid.UUID
	CredentialAccountID    uuid.UUID
	DiscoveryConfiguration json.RawMessage
	Schedule               Schedule
	LastRunAt              *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// Source is a configured discovery source.
type Source struct {
	rec SourceRecord
}

// RestoreSource rebuilds a source from stored data.
func RestoreSource(rec SourceRecord) *Source { return &Source{rec: rec} }

func (s *Source) Record() SourceRecord { return s.rec }
func (s *Source) ID() uuid.UUID        { return s.rec.ID }

// IsAddressedBy reports whether a request for this project reaches the source. Routes scoped to one discovery
// type also require the type to match, so a source is never reachable through another type's path.
func (s *Source) IsAddressedBy(projectID string, discoveryType *Type) bool {
	if s.rec.ProjectID != projectID {
		return false
	}
	return discoveryType == nil || s.rec.DiscoveryType == *discoveryType
}

// Run is one scan of a source.
type Run struct {
	ID                     uuid.UUID
	DiscoverySourceID      uuid.UUID
	Status                 RunStatus
	TriggeredBy            RunTrigger
	DiscoveredCount        int
	NewCount               int
	ErrorMessage           *string
	MachineErrors          json.RawMessage
	StartedAt              *time.Time
	CompletedAt            *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
	DependencyCount        *int
	NewDependencyCount     *int
	SkippedAccountCount    *int
	SkippedDependencyCount *int
}

// StagedAccount is a discovered account that has not been imported yet.
type StagedAccount struct {
	ID          uuid.UUID
	AccountType string
	Name        string
	Fingerprint string
	CreatedAt   time.Time
}

// StaleAccount is an imported account the source's latest scans no longer find.
type StaleAccount struct {
	ID               uuid.UUID
	AccountID        uuid.UUID
	AccountName      string
	FolderID         *uuid.UUID
	FolderName       *string
	AccountType      string
	LastDiscoveredAt *time.Time
}

// Dependency is something on a machine (a service, a scheduled task) that runs as a discovered account.
type Dependency struct {
	ID                  uuid.UUID
	DiscoveredAccountID uuid.UUID
	Type                string
	Name                string
	Machine             string
}

// Page narrows a list of discovered accounts.
type Page struct {
	Search string
	Offset int
	Limit  int
}
