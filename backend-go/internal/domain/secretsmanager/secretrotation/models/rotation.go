package models

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Status is the outcome of the last rotation attempt.
type Status string

const (
	StatusSuccess Status = "success"
	StatusFailed  Status = "failed"
)

// MaxGeneratedCredentials is how many credentials a rotation keeps: the active one and the one
// the next rotation reissues.
const MaxGeneratedCredentials = 2

// MappingEntry maps one generated credential field (username, password, ...) to a secret key.
type MappingEntry struct {
	Field     string
	SecretKey string
}

// SecretsMapping keeps the order the fields were stored in, which is the order secrets are written.
type SecretsMapping []MappingEntry

// ParseSecretsMapping reads a JSON object of field to secret key, keeping key order.
func ParseSecretsMapping(raw []byte) (SecretsMapping, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, errutil.BadRequest("Secrets mapping must be an object")
	}
	var mapping SecretsMapping
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, errutil.BadRequest("Secrets mapping must be an object")
		}
		var key string
		if err := dec.Decode(&key); err != nil {
			return nil, errutil.BadRequest("Secrets mapping values must be strings")
		}
		mapping = append(mapping, MappingEntry{Field: tok.(string), SecretKey: key})
	}
	return mapping, nil
}

// JSON renders the mapping as an object in its stored order.
func (m SecretsMapping) JSON() json.RawMessage {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, e := range m {
		if i > 0 {
			b.WriteByte(',')
		}
		k, _ := json.Marshal(e.Field)
		v, _ := json.Marshal(e.SecretKey)
		b.Write(k)
		b.WriteByte(':')
		b.Write(v)
	}
	b.WriteByte('}')
	return b.Bytes()
}

// SecretKeys lists the mapped secret keys (Object.values(secretsMapping)).
func (m SecretsMapping) SecretKeys() []string {
	keys := make([]string, len(m))
	for i, e := range m {
		keys[i] = e.SecretKey
	}
	return keys
}

// Key returns the secret key mapped to a credential field.
func (m SecretsMapping) Key(field string) (string, bool) {
	for _, e := range m {
		if e.Field == field {
			return e.SecretKey, true
		}
	}
	return "", false
}

// Equal compares field by field, ignoring order (lodash isEqual on objects).
func (m SecretsMapping) Equal(other SecretsMapping) bool {
	if len(m) != len(other) {
		return false
	}
	for _, e := range m {
		if v, ok := other.Key(e.Field); !ok || v != e.SecretKey {
			return false
		}
	}
	return true
}

// AssertUniqueKeys refuses a mapping that writes two fields to one secret.
func AssertUniqueKeys(keys []string) error {
	seen := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		if _, dup := seen[k]; dup {
			return errutil.BadRequest(`Secrets mapping keys must be unique. "%s" contains duplicate keys.`, strings.Join(keys, ", "))
		}
		seen[k] = struct{}{}
	}
	return nil
}

var secretNamePattern = regexp.MustCompile(`^[^\s]*$`)

// Location is where a rotation writes its secrets.
type Location struct {
	ProjectID  string
	EnvID      uuid.UUID
	EnvSlug    string
	EnvName    string
	FolderID   uuid.UUID
	FolderPath string
}

// Connection is the app connection a rotation runs through, without its credentials.
type Connection struct {
	ID    uuid.UUID
	Name  string
	App   string
	OrgID uuid.UUID
}

// Record is the stored shape; only stores build one.
type Record struct {
	ID                            uuid.UUID
	Name                          string
	Description                   *string
	Type                          Type
	Parameters                    json.RawMessage
	SecretsMapping                SecretsMapping
	EncryptedGeneratedCredentials []byte
	IsAutoRotationEnabled         bool
	ActiveIndex                   int
	RotationInterval              int
	RotateAt                      RotateAtUTC
	Status                        Status
	LastRotationAttemptedAt       time.Time
	LastRotatedAt                 time.Time
	EncryptedLastRotationMessage  []byte
	LastRotationJobID             *string
	NextRotationAt                *time.Time
	IsLastRotationManual          bool
	CreatedAt                     time.Time
	UpdatedAt                     time.Time
	Location                      Location
	Connection                    Connection
}

// Rotation is a configured secret rotation.
type Rotation struct{ r Record }

// Restore trusts stored data.
func Restore(r Record) *Rotation { return &Rotation{r: r} }

// NewInput is a validated create request after the folder and connection were resolved.
type NewInput struct {
	Name                          string
	Description                   *string
	Type                          Type
	Parameters                    json.RawMessage
	SecretsMapping                SecretsMapping
	EncryptedGeneratedCredentials []byte
	IsAutoRotationEnabled         bool
	RotationInterval              int
	RotateAt                      RotateAtUTC
	Location                      Location
	Connection                    Connection
	Now                           time.Time
}

// New builds a rotation whose first credentials were just issued.
func New(in NewInput, clock Clock) (*Rotation, error) {
	if in.RotationInterval < 1 {
		return nil, errutil.Invalid("Number must be greater than or equal to 1", "rotationInterval")
	}
	if !in.RotateAt.valid() {
		return nil, errutil.BadRequest("Invalid rotateAtUtc")
	}
	for _, e := range in.SecretsMapping {
		if e.SecretKey == "" || !secretNamePattern.MatchString(e.SecretKey) {
			return nil, errutil.BadRequest("Secret name cannot contain spaces.")
		}
	}
	r := Record{
		ID: uuid.New(), Name: in.Name, Description: in.Description, Type: in.Type,
		Parameters: in.Parameters, SecretsMapping: in.SecretsMapping,
		EncryptedGeneratedCredentials: in.EncryptedGeneratedCredentials,
		IsAutoRotationEnabled:         in.IsAutoRotationEnabled, RotationInterval: in.RotationInterval,
		RotateAt: in.RotateAt, Status: StatusSuccess,
		LastRotationAttemptedAt: in.Now, LastRotatedAt: in.Now, IsLastRotationManual: true,
		CreatedAt: in.Now, UpdatedAt: in.Now, Location: in.Location, Connection: in.Connection,
	}
	r.NextRotationAt = clock.NextRotationAt(ScheduleInput{
		IsAutoRotationEnabled: r.IsAutoRotationEnabled, RotationInterval: r.RotationInterval,
		RotateAt: r.RotateAt, Status: StatusSuccess, LastRotatedAt: in.Now, IsManualRotation: true,
	})
	return &Rotation{r: r}, nil
}

func (r *Rotation) Record() Record                 { return r.r }
func (r *Rotation) ID() uuid.UUID                  { return r.r.ID }
func (r *Rotation) Name() string                   { return r.r.Name }
func (r *Rotation) Type() Type                     { return r.r.Type }
func (r *Rotation) ProjectID() string              { return r.r.Location.ProjectID }
func (r *Rotation) Location() Location             { return r.r.Location }
func (r *Rotation) Connection() Connection         { return r.r.Connection }
func (r *Rotation) SecretsMapping() SecretsMapping { return r.r.SecretsMapping }
func (r *Rotation) Parameters() json.RawMessage    { return r.r.Parameters }
func (r *Rotation) ActiveIndex() int               { return r.r.ActiveIndex }
func (r *Rotation) EncryptedCredentials() []byte   { return r.r.EncryptedGeneratedCredentials }
func (r *Rotation) EncryptedLastMessage() []byte   { return r.r.EncryptedLastRotationMessage }
func (r *Rotation) LastRotatedAt() time.Time       { return r.r.LastRotatedAt }
func (r *Rotation) IsAutoRotationEnabled() bool    { return r.r.IsAutoRotationEnabled }
func (r *Rotation) RotateAt() RotateAtUTC          { return r.r.RotateAt }
func (r *Rotation) NextRotationAt() *time.Time     { return r.r.NextRotationAt }
func (r *Rotation) Status() Status                 { return r.r.Status }
func (r *Rotation) InactiveIndex() int             { return (r.r.ActiveIndex + 1) % MaxGeneratedCredentials }

// AssertType refuses a rotation addressed through another provider's routes.
func (r *Rotation) AssertType(t Type) error {
	if r.r.Type != t {
		return errutil.BadRequest(`Secret Rotation with ID "%s" is not configured for %s`, r.r.ID, t.Name())
	}
	return nil
}

// Update is a partial edit of the settings a user may change.
type Update struct {
	Name                  *string
	Description           **string
	IsAutoRotationEnabled *bool
	RotationInterval      *int
	RotateAt              *RotateAtUTC
	Parameters            json.RawMessage
	SecretsMapping        SecretsMapping
}

// Apply edits the settings and recomputes the schedule from the last rotation.
func (r *Rotation) Apply(u Update, clock Clock, now time.Time) error {
	next := r.r
	if u.Name != nil {
		next.Name = *u.Name
	}
	if u.Description != nil {
		next.Description = *u.Description
	}
	if u.IsAutoRotationEnabled != nil {
		next.IsAutoRotationEnabled = *u.IsAutoRotationEnabled
	}
	if u.RotationInterval != nil {
		if *u.RotationInterval < 1 {
			return errutil.Invalid("Number must be greater than or equal to 1", "rotationInterval")
		}
		next.RotationInterval = *u.RotationInterval
	}
	if u.RotateAt != nil {
		if !u.RotateAt.valid() {
			return errutil.BadRequest("Invalid rotateAtUtc")
		}
		next.RotateAt = *u.RotateAt
	}
	if u.Parameters != nil {
		next.Parameters = u.Parameters
	}
	if u.SecretsMapping != nil {
		next.SecretsMapping = u.SecretsMapping
	}
	next.NextRotationAt = clock.NextRotationAt(ScheduleInput{
		IsAutoRotationEnabled: next.IsAutoRotationEnabled, RotationInterval: next.RotationInterval,
		RotateAt: next.RotateAt, Status: next.Status, LastRotatedAt: next.LastRotatedAt,
		IsManualRotation: next.IsLastRotationManual,
	})
	next.UpdatedAt = now
	r.r = next
	return nil
}

// MoveTo places the rotation in another folder of the same project.
func (r *Rotation) MoveTo(dest Location, now time.Time) error {
	if dest.FolderID == r.r.Location.FolderID {
		return errutil.BadRequest("Source and destination locations are the same")
	}
	r.r.Location = dest
	r.r.UpdatedAt = now
	return nil
}

// RotatedInput describes a successful rotation.
type RotatedInput struct {
	EncryptedGeneratedCredentials []byte
	IsManualRotation              bool
	JobID                         *string
	Now                           time.Time
}

// MarkRotated activates the credential just reissued and schedules the next rotation.
// It reports whether the rotation recovered from a failed state.
func (r *Rotation) MarkRotated(in RotatedInput, clock Clock) (recovered bool) {
	recovered = r.r.Status == StatusFailed
	r.r.EncryptedGeneratedCredentials = in.EncryptedGeneratedCredentials
	r.r.ActiveIndex = r.InactiveIndex()
	r.r.IsLastRotationManual = in.IsManualRotation
	r.r.LastRotatedAt = in.Now
	r.r.LastRotationAttemptedAt = in.Now
	r.r.Status = StatusSuccess
	r.r.LastRotationJobID = in.JobID
	r.r.EncryptedLastRotationMessage = nil
	r.r.NextRotationAt = clock.NextRotationAt(ScheduleInput{
		IsAutoRotationEnabled: r.r.IsAutoRotationEnabled, RotationInterval: r.r.RotationInterval,
		RotateAt: r.r.RotateAt, Status: StatusSuccess, LastRotatedAt: in.Now, IsManualRotation: in.IsManualRotation,
	})
	r.r.UpdatedAt = in.Now
	return recovered
}

// MarkReconciled replaces the active credential with one reset through the app connection, leaving
// which credential is active and the schedule alone. It reports whether the rotation recovered
// from a failed state.
func (r *Rotation) MarkReconciled(encryptedGeneratedCredentials []byte, now time.Time) (recovered bool) {
	recovered = r.r.Status == StatusFailed
	r.r.EncryptedGeneratedCredentials = encryptedGeneratedCredentials
	r.r.LastRotatedAt = now
	r.r.Status = StatusSuccess
	r.r.UpdatedAt = now
	return recovered
}

// MarkFailed records a final failed attempt and retries at the next daily slot. It reports
// whether the rotation was healthy before.
func (r *Rotation) MarkFailed(encryptedMessage []byte, jobID *string, now time.Time, clock Clock) (wasHealthy bool) {
	wasHealthy = r.r.Status == StatusSuccess
	r.r.Status = StatusFailed
	r.r.LastRotationJobID = jobID
	r.r.LastRotationAttemptedAt = now
	r.r.EncryptedLastRotationMessage = encryptedMessage
	next := clock.NextCronRun(r.r.RotateAt)
	r.r.NextRotationAt = &next
	r.r.UpdatedAt = now
	return wasHealthy
}

// ShouldSkipQueuedRun: a job queued before the last rotation has nothing left to do.
func (r *Rotation) ShouldSkipQueuedRun(queuedAt time.Time) bool {
	return !r.r.LastRotatedAt.Before(queuedAt)
}

// AssertRotationNameFree is the message used when another rotation in the folder has the name.
func NameTakenError(name, secretPath string) error {
	return errutil.BadRequest(`A Secret Rotation with the name "%s" already exists at the secret path "%s"`, name, secretPath)
}

// ParseErrorMessage is the message stored and returned for a failed rotation (parseRotationErrorMessage).
func ParseErrorMessage(cause string) string {
	if cause == "" {
		cause = "An unknown error occurred."
	}
	msg := "Infisical encountered an issue while generating credentials with the configured inputs: " + cause
	const maxLen = 1024
	if len(msg) <= maxLen {
		return msg
	}
	return msg[:maxLen-3] + "..."
}
