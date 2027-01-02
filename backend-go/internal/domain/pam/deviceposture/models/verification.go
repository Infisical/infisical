// Package models holds PAM device verifications: a user's device checked against an account's device posture
// policy, valid for a short window after it passes.
package models

import (
	"time"

	"github.com/google/uuid"
)

// Status is where a verification stands.
type Status string

const (
	StatusPending Status = "pending"
	StatusPassed  Status = "passed"
	StatusFailed  Status = "failed"
	StatusError   Status = "error"
	StatusExpired Status = "expired"
)

const (
	CheckApprovedDevice = "approved-device"

	// ValidityWindow is how long a passed verification unlocks access.
	ValidityWindow = 5 * time.Minute

	FailedMessage      = "This device doesn't meet your organization's device requirements. Contact your IT team."
	WrongDeviceMessage = "This access was approved for another device. Use that device, or request access again in Infisical in your browser."
	ErrorMessage       = "Infisical couldn't check this device. Try again in a few minutes, or contact your IT team if it keeps happening."
)

// CheckResult is one policy check run against the device.
type CheckResult struct {
	Provider string
	Check    string
	Label    string
	Passed   bool
	Detail   string
}

type Record struct {
	ID          uuid.UUID
	ProjectID   string
	AccountID   uuid.UUID
	UserID      uuid.UUID
	Code        *string
	AccessType  string
	ForRequest  bool
	Status      Status
	Message     *string
	Checks      []CheckResult
	ExpiresAt   time.Time
	CompletedAt *time.Time
	CreatedAt   time.Time
}

type Verification struct{ r Record }

func Restore(r *Record) *Verification { return &Verification{r: *r} }

func (v *Verification) Record() Record { return v.r }
func (v *Verification) ID() uuid.UUID  { return v.r.ID }

// StartedBy reports whether the user started this verification in the project; anyone else sees it as missing.
func (v *Verification) StartedBy(projectID string, userID uuid.UUID) bool {
	return v.r.ProjectID == projectID && v.r.UserID == userID
}

// View is what the user who started a verification sees. Details of a failed check stay in the audit log: the
// check accepts any serial, so showing them would let a user read other devices' posture.
type View struct {
	ID              uuid.UUID
	Status          Status
	ShowsMessage    bool
	Message         *string
	ValidForSeconds *int
}

func (v *Verification) View(now time.Time) View {
	switch v.r.Status {
	case StatusPending:
		if v.r.ExpiresAt.Before(now) {
			return View{ID: v.r.ID, Status: StatusExpired}
		}
		return View{ID: v.r.ID, Status: StatusPending}
	case StatusPassed, StatusFailed, StatusError, StatusExpired:
	}
	view := View{ID: v.r.ID, Status: v.r.Status, ShowsMessage: true, Message: v.r.Message}
	if v.r.Status == StatusPassed && v.r.CompletedAt != nil {
		left := max(0, int(v.r.CompletedAt.Add(ValidityWindow).Sub(now)/time.Second))
		view.ValidForSeconds = &left
	}
	switch v.r.Status {
	case StatusFailed:
		msg := FailedMessage
		if v.failedApprovedDevice() {
			msg = WrongDeviceMessage
		}
		view.Message = &msg
	case StatusError:
		msg := ErrorMessage
		view.Message = &msg
	case StatusPending, StatusPassed, StatusExpired:
	}
	return view
}

func (v *Verification) failedApprovedDevice() bool {
	for _, c := range v.r.Checks {
		if c.Check == CheckApprovedDevice && !c.Passed {
			return true
		}
	}
	return false
}
