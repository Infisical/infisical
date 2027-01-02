// Package models holds an onboarding milestone a user has passed, recorded once per action name.
package models

import (
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/platform/errutil"
)

// The column is varchar(255).
const maxActionLength = 255

type UserAction struct {
	ID        string
	UserID    string
	Action    string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ValidateAction refuses a name the column cannot hold. Length is counted in UTF-16 units, as the TS backend does.
func ValidateAction(action string) error {
	if len(utf16.Encode([]rune(action))) > maxActionLength {
		return errutil.BadRequest("Action must be at most %d characters", maxActionLength)
	}
	return nil
}
