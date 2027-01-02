package models

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/errutil"
)

// RecordingBackend is where session recordings of a template's accounts are stored.
type RecordingBackend string

const (
	RecordingPostgres  RecordingBackend = "postgres"
	RecordingAwsS3     RecordingBackend = "aws-s3"
	RecordingAzureBlob RecordingBackend = "azure-blob"
)

// External reports whether recordings leave Infisical's database, which needs a recording connection.
func (b RecordingBackend) External() bool { return b == RecordingAwsS3 || b == RecordingAzureBlob }

// Schedule is a template's rotation or heartbeat config. A nil IntervalSeconds means manual only.
type Schedule struct {
	Enabled         bool
	IntervalSeconds *int
}

// Scheduled reports whether accounts get a next run time.
func (s *Schedule) Scheduled() bool { return s != nil && s.Enabled && s.IntervalSeconds != nil }

// Interval is the interval in seconds, or nil when unset or manual.
func (s *Schedule) Interval() *int {
	if s == nil {
		return nil
	}
	return s.IntervalSeconds
}

// Settings is the part of the settings document the backend has rules for. Defaults are applied on read,
// matching PamTemplateSettingsSchema.
type Settings struct {
	RecordingEnabled        bool
	RecordingStorageBackend RecordingBackend
	Rotation                *Schedule
	Heartbeat               *Schedule
	PasswordLength          *int
	AllowedSymbols          *string
	HasPasswordRequirements bool
}

const (
	minScheduleSeconds = 3600
	maxScheduleSeconds = 31_536_000
	// safePasswordSymbols excludes every character that could end, escape or split the quoted SQL statement a
	// rotation runs (' " \ ` ; ?).
	safePasswordSymbols = "!@#$%^&*()-_=+[]{}|:,.<>/~"
	// OracleMaxPasswordLength is Oracle's limit on a password's length.
	OracleMaxPasswordLength = 30
)

// DefaultHeartbeatSeconds is the daily check a new template gets unless it says otherwise.
const DefaultHeartbeatSeconds = 86_400

type rawSchedule struct {
	Enabled         bool `json:"enabled"`
	IntervalSeconds *int `json:"intervalSeconds"`
}

type rawSettings struct {
	RecordingEnabled        *bool        `json:"recordingEnabled"`
	RecordingStorageBackend *string      `json:"recordingStorageBackend"`
	Rotation                *rawSchedule `json:"rotation"`
	Heartbeat               *rawSchedule `json:"heartbeat"`
	PasswordRequirements    *struct {
		Length         *int    `json:"length"`
		AllowedSymbols *string `json:"allowedSymbols"`
	} `json:"passwordRequirements"`
}

// ParseSettings reads a stored settings document; a missing or unreadable document yields the defaults.
func ParseSettings(raw json.RawMessage) Settings {
	s := Settings{RecordingEnabled: true, RecordingStorageBackend: RecordingPostgres}
	var r rawSettings
	if len(raw) == 0 || json.Unmarshal(raw, &r) != nil {
		return s
	}
	if r.RecordingEnabled != nil {
		s.RecordingEnabled = *r.RecordingEnabled
	}
	if r.RecordingStorageBackend != nil {
		s.RecordingStorageBackend = RecordingBackend(*r.RecordingStorageBackend)
	}
	if r.Rotation != nil {
		s.Rotation = &Schedule{Enabled: r.Rotation.Enabled, IntervalSeconds: r.Rotation.IntervalSeconds}
	}
	if r.Heartbeat != nil {
		s.Heartbeat = &Schedule{Enabled: r.Heartbeat.Enabled, IntervalSeconds: r.Heartbeat.IntervalSeconds}
	}
	if r.PasswordRequirements != nil {
		s.HasPasswordRequirements = true
		s.PasswordLength = r.PasswordRequirements.Length
		s.AllowedSymbols = r.PasswordRequirements.AllowedSymbols
	}
	return s
}

// ValidateSettingsShape checks what PamTemplateSettingsInputSchema checks: the storage backend is known and
// schedule intervals are whole numbers of seconds between an hour and a year.
func ValidateSettingsShape(raw json.RawMessage) error {
	var r rawSettings
	if err := json.Unmarshal(raw, &r); err != nil {
		return errutil.Invalid("Expected object, received "+jsonKind(raw), "settings")
	}
	if r.RecordingStorageBackend != nil {
		switch RecordingBackend(*r.RecordingStorageBackend) {
		case RecordingPostgres, RecordingAwsS3, RecordingAzureBlob:
		default:
			return errutil.Invalid("Invalid enum value. Expected 'postgres' | 'aws-s3' | 'azure-blob', received '"+
				*r.RecordingStorageBackend+"'", "settings", "recordingStorageBackend")
		}
	}
	for _, sched := range []struct {
		name string
		s    *rawSchedule
	}{{"rotation", r.Rotation}, {"heartbeat", r.Heartbeat}} {
		if sched.s == nil || sched.s.IntervalSeconds == nil {
			continue
		}
		if *sched.s.IntervalSeconds < minScheduleSeconds {
			return errutil.Invalid("Number must be greater than or equal to 3600", "settings", sched.name, "intervalSeconds")
		}
		if *sched.s.IntervalSeconds > maxScheduleSeconds {
			return errutil.Invalid("Number must be less than or equal to 31536000", "settings", sched.name, "intervalSeconds")
		}
	}
	return nil
}

// ValidateSettings checks a settings input against the template's type: rotation config only on rotatable
// types, password symbols from an allowlist and Oracle's password length limit.
func ValidateSettings(t accounttype.Type, raw json.RawMessage) error {
	if len(raw) == 0 {
		return nil
	}
	var r rawSettings
	if err := json.Unmarshal(raw, &r); err != nil {
		return errutil.Invalid("Expected object, received "+jsonKind(raw), "settings")
	}
	if (r.Rotation != nil || r.PasswordRequirements != nil) && !t.Rotatable() {
		return errutil.BadRequest("Credential rotation is only supported for %s accounts", rotatableNames())
	}
	if r.PasswordRequirements == nil {
		return nil
	}
	if symbols := r.PasswordRequirements.AllowedSymbols; symbols != nil {
		for _, ch := range *symbols {
			if !strings.ContainsRune(safePasswordSymbols, ch) {
				return errutil.BadRequest("Allowed symbols may only include: %s", safePasswordSymbols)
			}
		}
	}
	if length := r.PasswordRequirements.Length; t == accounttype.OracleDB && length != nil && *length > OracleMaxPasswordLength {
		return errutil.BadRequest("Oracle passwords are limited to %d characters, so a template cannot request a longer one", OracleMaxPasswordLength)
	}
	return nil
}

// seedSettings adds a daily heartbeat and the type's default for built-in log masking when the caller left
// them out. Other defaults stay implicit and are applied on read.
func seedSettings(t accounttype.Type, raw json.RawMessage) (json.RawMessage, error) {
	doc := map[string]any{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, errutil.Invalid("Expected object, received "+jsonKind(raw), "settings")
		}
	}
	if v, ok := doc["heartbeat"]; !ok || v == nil {
		doc["heartbeat"] = map[string]any{"enabled": true, "intervalSeconds": DefaultHeartbeatSeconds}
	}
	if v, ok := doc["sessionLogMaskingBuiltInDetection"]; !ok || v == nil {
		doc["sessionLogMaskingBuiltInDetection"] = t.SupportsSessionLogMasking()
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, errutil.InternalServer("Failed to encode template settings").WithErr(err)
	}
	return out, nil
}

func jsonKind(raw json.RawMessage) string {
	switch strings.TrimSpace(string(raw))[0] {
	case '[':
		return "array"
	case '"':
		return "string"
	case 'n':
		return "null"
	case 't', 'f':
		return "boolean"
	}
	return "number"
}

// recordingConnectionApps are the app connection types each external backend can write to.
var recordingConnectionApps = map[RecordingBackend][]string{
	RecordingAwsS3:     {"aws", "s3-compatible"},
	RecordingAzureBlob: {"azure-blob-storage"},
}

func (b RecordingBackend) displayName() string {
	if b == RecordingAzureBlob {
		return "Azure Blob Storage"
	}
	return "S3"
}

// AssertOverridesCompatible refuses switching to a backend that an account's own recording connection cannot
// write to. It counts rather than names them: a product admin may not be allowed to read every account.
func AssertOverridesCompatible(b RecordingBackend, overrideApps []string) error {
	incompatible := 0
	for _, app := range overrideApps {
		if !slices.Contains(recordingConnectionApps[b], app) {
			incompatible++
		}
	}
	switch incompatible {
	case 0:
		return nil
	case 1:
		return errutil.BadRequest("1 account on this template uses its own recording connection, which can't store recordings in %s. Remove its recording connection override first.", b.displayName())
	}
	return errutil.BadRequest("%d accounts on this template use their own recording connection, which can't store recordings in %s. Remove their recording connection override first.", incompatible, b.displayName())
}
