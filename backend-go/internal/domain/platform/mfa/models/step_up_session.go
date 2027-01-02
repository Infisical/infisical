package models

import (
	"crypto/rand"
	"encoding/hex"
)

type StepUpStatus string

const (
	StepUpPending StepUpStatus = "PENDING"
	StepUpActive  StepUpStatus = "ACTIVE"
)

// StepUpResource is the kind of sensitive action a step-up session unlocks.
type StepUpResource string

const (
	ResourceMfaManagement StepUpResource = "mfa-management"
	ResourceMfaActivation StepUpResource = "mfa-activation"
)

// StepUpSessionRecord is the cached form; its JSON names are shared with pods of the TS backend.
type StepUpSessionRecord struct {
	SessionID                string       `json:"sessionId"`
	UserID                   string       `json:"userId"`
	ResourceID               string       `json:"resourceId"`
	Status                   StepUpStatus `json:"status"`
	MfaMethod                Method       `json:"mfaMethod"`
	InitiatingTokenVersionID string       `json:"initiatingTokenVersionId,omitempty"`
	AllowCliHandoff          bool         `json:"allowCliHandoff,omitempty"`
}

// StepUpSession is a short-lived proof that the user passed a second factor for one action, in one
// login session.
type StepUpSession struct{ rec StepUpSessionRecord }

// StepUpCompletion is whether a login session may complete a step-up session.
type StepUpCompletion int

const (
	CompletionSameSession StepUpCompletion = iota
	CompletionNeedsCliHandoff
	CompletionRefused
)

func NewStepUpSession(userID string, resource StepUpResource, method Method, initiatingTokenVersionID string) *StepUpSession {
	id := make([]byte, 32)
	_, _ = rand.Read(id)
	return &StepUpSession{rec: StepUpSessionRecord{
		SessionID: hex.EncodeToString(id), UserID: userID, ResourceID: string(resource), Status: StepUpPending,
		MfaMethod: method, InitiatingTokenVersionID: initiatingTokenVersionID,
	}}
}

func RestoreStepUpSession(rec StepUpSessionRecord) *StepUpSession { return &StepUpSession{rec: rec} }

func (s *StepUpSession) Record() StepUpSessionRecord { return s.rec }
func (s *StepUpSession) ID() string                  { return s.rec.SessionID }
func (s *StepUpSession) UserID() string              { return s.rec.UserID }
func (s *StepUpSession) Method() Method              { return s.rec.MfaMethod }
func (s *StepUpSession) Status() StepUpStatus        { return s.rec.Status }
func (s *StepUpSession) IsActive() bool              { return s.rec.Status == StepUpActive }
func (s *StepUpSession) InitiatingTokenVersionID() string {
	return s.rec.InitiatingTokenVersionID
}

func (s *StepUpSession) CompletionFrom(tokenVersionID string) StepUpCompletion {
	initiating := s.rec.InitiatingTokenVersionID
	if initiating == "" || initiating == tokenVersionID {
		return CompletionSameSession
	}
	if s.rec.AllowCliHandoff {
		return CompletionNeedsCliHandoff
	}
	return CompletionRefused
}

// Authorizes reports whether the session is a verified proof for this user, action and login
// session, of a factor the action accepts (nil accepts any).
func (s *StepUpSession) Authorizes(userID string, resource StepUpResource, tokenVersionID string, accepted []Method) bool {
	if !s.IsActive() || s.rec.UserID != userID || s.rec.ResourceID != string(resource) {
		return false
	}
	if s.rec.InitiatingTokenVersionID != "" && s.rec.InitiatingTokenVersionID != tokenVersionID {
		return false
	}
	return accepted == nil || IsProofAccepted(string(s.rec.MfaMethod), accepted)
}

func (s *StepUpSession) Activate() { s.rec.Status = StepUpActive }
