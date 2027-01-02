// Package models holds the secret as stored in secrets_v2 and the invariants every write keeps.
package models

import (
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Type string

const (
	TypeShared   Type = "shared"
	TypePersonal Type = "personal"
)

const (
	NameMaxLength         = 500
	ReminderNoteMaxLength = 1024
)

// Record is a secrets_v2 row. Values are ciphertext: the service encrypts before building a Secret.
type Record struct {
	ID                    uuid.UUID
	Version               int
	Type                  Type
	Key                   string
	EncryptedValue        []byte
	EncryptedComment      []byte
	ReminderNote          *string
	ReminderRepeatDays    *int
	SkipMultilineEncoding *bool
	UserID                *uuid.UUID
	FolderID              uuid.UUID
	ValueBlindIndex       *string
	OrgValueBlindIndex    *string
	TagIDs                []uuid.UUID
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

type Secret struct{ rec Record }

// NewInput is a secret about to be created.
type NewInput struct {
	Key                   string
	Type                  Type
	UserID                *uuid.UUID
	FolderID              uuid.UUID
	EncryptedValue        []byte
	EncryptedComment      []byte
	ReminderNote          *string
	ReminderRepeatDays    *int
	SkipMultilineEncoding *bool
	ValueBlindIndex       *string
	OrgValueBlindIndex    *string
	TagIDs                []uuid.UUID
}

// ValidateName applies the TS SecretNameSchema: trimmed, 1-500 code points, no colon or forward slash.
func ValidateName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errutil.BadRequest("Secret name is required")
	}
	if utf8.RuneCountInString(name) > NameMaxLength {
		return "", errutil.BadRequest("Secret name must be %d or fewer characters", NameMaxLength)
	}
	if strings.ContainsAny(name, ":/") {
		return "", errutil.BadRequest("Secret name cannot contain colon or forward slash.")
	}
	return name, nil
}

func New(in NewInput) (*Secret, error) {
	key, err := ValidateName(in.Key)
	if err != nil {
		return nil, err
	}
	switch in.Type {
	case TypeShared:
		if in.UserID != nil {
			return nil, errutil.BadRequest("A shared secret cannot belong to a user")
		}
	case TypePersonal:
		if in.UserID == nil {
			return nil, errutil.BadRequest("Must be user to create personal secret")
		}
	default:
		return nil, errutil.BadRequest("Invalid secret type %q", in.Type)
	}
	if in.FolderID == uuid.Nil {
		return nil, errutil.BadRequest("Secret folder is required")
	}
	if err := validateReminder(in.ReminderNote); err != nil {
		return nil, err
	}
	return &Secret{rec: Record{
		ID: uuid.New(), Version: 1, Type: in.Type, Key: key, UserID: in.UserID, FolderID: in.FolderID,
		EncryptedValue: in.EncryptedValue, EncryptedComment: in.EncryptedComment,
		ReminderNote: in.ReminderNote, ReminderRepeatDays: in.ReminderRepeatDays,
		SkipMultilineEncoding: in.SkipMultilineEncoding, ValueBlindIndex: in.ValueBlindIndex,
		OrgValueBlindIndex: in.OrgValueBlindIndex, TagIDs: in.TagIDs,
	}}, nil
}

// Restore rebuilds a Secret from a stored row without validating it.
func Restore(rec Record) *Secret { return &Secret{rec: rec} }

func (s *Secret) Record() Record { return s.rec }

// Change is a partial update; nil fields keep their stored value.
type Change struct {
	Key                   *string
	EncryptedValue        []byte
	ValueBlindIndex       *string
	OrgValueBlindIndex    *string
	EncryptedComment      []byte
	ClearComment          bool
	ReminderNote          *string
	ReminderRepeatDays    *int
	SkipMultilineEncoding *bool
	TagIDs                []uuid.UUID
	ReplaceTags           bool
}

// Apply changes the secret and bumps its version, as every secrets_v2 update does.
func (s *Secret) Apply(c Change) error {
	if c.Key != nil {
		key, err := ValidateName(*c.Key)
		if err != nil {
			return err
		}
		s.rec.Key = key
	}
	if err := validateReminder(c.ReminderNote); err != nil {
		return err
	}
	if c.EncryptedValue != nil {
		s.rec.EncryptedValue = c.EncryptedValue
		s.rec.ValueBlindIndex = c.ValueBlindIndex
		s.rec.OrgValueBlindIndex = c.OrgValueBlindIndex
	}
	if c.EncryptedComment != nil {
		s.rec.EncryptedComment = c.EncryptedComment
	}
	if c.ClearComment {
		s.rec.EncryptedComment = nil
	}
	if c.ReminderNote != nil {
		s.rec.ReminderNote = c.ReminderNote
	}
	if c.ReminderRepeatDays != nil {
		s.rec.ReminderRepeatDays = c.ReminderRepeatDays
	}
	if c.SkipMultilineEncoding != nil {
		s.rec.SkipMultilineEncoding = c.SkipMultilineEncoding
	}
	if c.ReplaceTags {
		s.rec.TagIDs = c.TagIDs
	}
	s.rec.Version++
	return nil
}

func validateReminder(note *string) error {
	if note != nil && utf8.RuneCountInString(*note) > ReminderNoteMaxLength {
		return errutil.BadRequest("Secret reminder note cannot exceed %d characters", ReminderNoteMaxLength)
	}
	return nil
}

// Actor is who wrote a secret version.
type Actor struct {
	Type       string
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
}

// Version is a secret_versions_v2 row: a snapshot of the secret after a write.
type Version struct {
	ID       uuid.UUID
	SecretID uuid.UUID
	Secret   Record
	Actor    Actor
}
