// Package models holds the secret sync entity and the rules that need only its own fields.
//
// A sync's destinationConfig and syncOptions are destination-specific JSON. The model keeps them
// as decoded JSON objects: the registry of destination providers validates their shape, and the
// model only reads the generic sync options every destination shares.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	NameMaxLength        = 256
	DescriptionMaxLength = 256
)

// Connection is the app connection a sync writes through, as joined onto the sync.
type Connection struct {
	ID    uuid.UUID
	Name  string
	App   string
	OrgID uuid.UUID
}

// Environment is the sync's source environment; nil when it was deleted.
type Environment struct {
	ID   uuid.UUID
	Name string
	Slug string
}

// Folder is the sync's source folder; nil when it was deleted.
type Folder struct {
	ID   uuid.UUID
	Path string
}

// JobState is the outcome of the last sync, import or remove job.
type JobState struct {
	Status  *Status
	JobID   *string
	Message *string
	At      *time.Time
}

// Record is the stored form of a sync, including the rows it is joined with.
type Record struct {
	ID                   uuid.UUID
	Name                 string
	Description          *string
	Destination          Destination
	IsAutoSyncEnabled    bool
	Version              int
	DestinationConfig    map[string]any
	SyncOptions          map[string]any
	ProjectID            string
	FolderID             *uuid.UUID
	ConnectionID         uuid.UUID
	CreatedAt            time.Time
	UpdatedAt            time.Time
	Sync                 JobState
	LastSyncResult       *string
	Import               JobState
	Remove               JobState
	IncludeAllSubFolders bool

	Connection  Connection
	Environment *Environment
	Folder      *Folder
}

type SecretSync struct {
	rec Record
}

// NewInput is a sync about to be created; the service has already resolved its folder and
// connection.
type NewInput struct {
	Name                 string
	Description          *string
	Destination          Destination
	IsAutoSyncEnabled    bool
	DestinationConfig    map[string]any
	SyncOptions          map[string]any
	ProjectID            string
	Folder               Folder
	Environment          Environment
	Connection           Connection
	IncludeAllSubFolders bool
}

func New(in NewInput) (*SecretSync, error) {
	if in.Name == "" || len(in.Name) > NameMaxLength {
		return nil, errutil.BadRequest("Invalid secret sync name")
	}
	if in.Description != nil && len(*in.Description) > DescriptionMaxLength {
		return nil, errutil.BadRequest("Description cannot exceed 256 characters")
	}
	if in.DestinationConfig == nil {
		in.DestinationConfig = map[string]any{}
	}
	s := &SecretSync{rec: Record{
		ID:                   uuid.New(),
		Name:                 in.Name,
		Description:          in.Description,
		Destination:          in.Destination,
		IsAutoSyncEnabled:    in.IsAutoSyncEnabled,
		Version:              1,
		DestinationConfig:    in.DestinationConfig,
		ProjectID:            in.ProjectID,
		FolderID:             &in.Folder.ID,
		ConnectionID:         in.Connection.ID,
		IncludeAllSubFolders: in.IncludeAllSubFolders,
		Connection:           in.Connection,
		Environment:          &in.Environment,
		Folder:               &in.Folder,
	}}
	s.SetSyncOptions(in.SyncOptions)
	if in.IsAutoSyncEnabled {
		s.MarkSyncPending()
	}
	return s, nil
}

// Restore rebuilds a sync from storage without validation.
func Restore(rec Record) *SecretSync { return &SecretSync{rec: rec} }

// Record returns a copy of the stored form.
func (s *SecretSync) Record() Record { return s.rec }

func (s *SecretSync) ID() uuid.UUID            { return s.rec.ID }
func (s *SecretSync) Name() string             { return s.rec.Name }
func (s *SecretSync) ProjectID() string        { return s.rec.ProjectID }
func (s *SecretSync) Destination() Destination { return s.rec.Destination }
func (s *SecretSync) ConnectionID() uuid.UUID  { return s.rec.ConnectionID }
func (s *SecretSync) Connection() Connection   { return s.rec.Connection }
func (s *SecretSync) FolderID() *uuid.UUID     { return s.rec.FolderID }
func (s *SecretSync) IsAutoSyncEnabled() bool  { return s.rec.IsAutoSyncEnabled }
func (s *SecretSync) IncludesSubFolders() bool { return s.rec.IncludeAllSubFolders }

// DestinationConfig returns the destination-specific configuration.
func (s *SecretSync) DestinationConfig() map[string]any { return s.rec.DestinationConfig }

// SyncOptions returns the stored sync options, including the mirrored includeAllSubFolders.
func (s *SecretSync) SyncOptions() map[string]any { return s.rec.SyncOptions }

// EnvironmentSlug is "" when the source environment no longer exists.
func (s *SecretSync) EnvironmentSlug() string {
	if s.rec.Environment == nil {
		return ""
	}
	return s.rec.Environment.Slug
}

// SecretPath is "" when the source folder no longer exists.
func (s *SecretSync) SecretPath() string {
	if s.rec.Folder == nil {
		return ""
	}
	return s.rec.Folder.Path
}

// IsFor reports whether the sync writes through the destination's kind of connection, which is how
// the TS routes tell a sync belongs to the destination in the URL.
func (s *SecretSync) IsFor(d Destination) bool {
	return s.rec.Connection.App == d.Info().Connection
}

// HasSource reports whether the source folder still exists, which every job needs.
func (s *SecretSync) HasSource() bool { return s.rec.FolderID != nil }

// KeySchema is the stored key schema; "" when none.
func (s *SecretSync) KeySchema() string { return OptionString(s.rec.SyncOptions, "keySchema") }

// OptionString reads a string sync option; "" when absent or not a string.
func OptionString(options map[string]any, key string) string {
	v, _ := options[key].(string)
	return v
}

// OptionBool reads a boolean sync option; false when absent.
func OptionBool(options map[string]any, key string) bool {
	v, _ := options[key].(bool)
	return v
}

func (s *SecretSync) Rename(name string) error {
	if name == "" || len(name) > NameMaxLength {
		return errutil.BadRequest("Invalid secret sync name")
	}
	s.rec.Name = name
	return nil
}

// Describe sets the description; nil clears it.
func (s *SecretSync) Describe(description *string) { s.rec.Description = description }

func (s *SecretSync) Reconnect(conn Connection) {
	s.rec.ConnectionID = conn.ID
	s.rec.Connection = conn
}

func (s *SecretSync) Configure(destinationConfig map[string]any) {
	s.rec.DestinationConfig = destinationConfig
}

// MoveSource points the sync at another folder.
func (s *SecretSync) MoveSource(env Environment, folder Folder) {
	s.rec.FolderID = &folder.ID
	s.rec.Environment = &env
	s.rec.Folder = &folder
}

// SetSyncOptions stores options with includeAllSubFolders mirrored in, because callers still read
// it from the deprecated location.
func (s *SecretSync) SetSyncOptions(options map[string]any) {
	out := make(map[string]any, len(options)+1)
	for k, v := range options {
		out[k] = v
	}
	out["includeAllSubFolders"] = s.rec.IncludeAllSubFolders
	s.rec.SyncOptions = out
}

// SetIncludeAllSubFolders changes whether subfolders are synced and keeps the mirror in the options.
func (s *SecretSync) SetIncludeAllSubFolders(include bool) {
	s.rec.IncludeAllSubFolders = include
	s.SetSyncOptions(s.rec.SyncOptions)
}

func (s *SecretSync) SetAutoSync(enabled bool) { s.rec.IsAutoSyncEnabled = enabled }

func (s *SecretSync) MarkSyncPending()   { s.rec.Sync.Status = statusPtr(StatusPending) }
func (s *SecretSync) MarkImportPending() { s.rec.Import.Status = statusPtr(StatusPending) }
func (s *SecretSync) MarkRemovePending() { s.rec.Remove.Status = statusPtr(StatusPending) }

// JobKind names the three jobs a sync runs.
type JobKind string

const (
	JobSync   JobKind = "sync"
	JobImport JobKind = "import"
	JobRemove JobKind = "remove"
)

// MarkRunning records that a job began running.
func (s *SecretSync) MarkRunning(kind JobKind) { s.job(kind).Status = statusPtr(StatusRunning) }

// FinishJob records a job's outcome. A success records when it ran and clears the message; a failure
// keeps the previous run time. A sync job's outcome is also the sync's lastSyncResult.
func (s *SecretSync) FinishJob(kind JobKind, jobID string, at time.Time, failure string) {
	st := s.job(kind)
	st.JobID = &jobID
	result := string(StatusSucceeded)
	if failure == "" {
		st.Status = statusPtr(StatusSucceeded)
		st.Message = nil
		st.At = &at
	} else {
		result = string(StatusFailed)
		st.Status = statusPtr(StatusFailed)
		st.Message = &failure
	}
	if kind == JobSync {
		s.rec.LastSyncResult = &result
	}
}

// FailToStart records a job that never reached its destination, such as one that could not take
// the sync's lock. The last run time and lastSyncResult stay as they were.
func (s *SecretSync) FailToStart(kind JobKind, jobID, message string) {
	st := s.job(kind)
	st.Status = statusPtr(StatusFailed)
	st.JobID = &jobID
	st.Message = &message
}

func (s *SecretSync) job(kind JobKind) *JobState {
	switch kind {
	case JobSync:
		return &s.rec.Sync
	case JobImport:
		return &s.rec.Import
	case JobRemove:
		return &s.rec.Remove
	default:
		panic("secretsync: unknown job kind " + string(kind))
	}
}

func statusPtr(s Status) *Status { return &s }
