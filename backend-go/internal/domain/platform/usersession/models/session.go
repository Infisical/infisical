// Package models holds a user's session: the row every access and refresh token of one device points
// at. Bumping a version on the row is how tokens already issued are refused.
package models

import "time"

// Device is what tells one session of a user from another.
type Device struct {
	UserID    string
	IP        string
	UserAgent string
}

// Key names one session of one user. A lookup by Key never returns another user's session.
type Key struct {
	ID     string
	UserID string
}

// Record is a session as stored.
type Record struct {
	ID             string
	IP             string
	UserAgent      *string
	RefreshVersion int
	AccessVersion  int
	LastUsed       time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
	UserID         string
}

type Session struct {
	rec Record
}

// Restore trusts stored data; only stores call it.
func Restore(rec Record) *Session {
	return &Session{rec: rec}
}

func (s *Session) ID() string          { return s.rec.ID }
func (s *Session) UserID() string      { return s.rec.UserID }
func (s *Session) AccessVersion() int  { return s.rec.AccessVersion }
func (s *Session) RefreshVersion() int { return s.rec.RefreshVersion }
func (s *Session) LastUsed() time.Time { return s.rec.LastUsed }
func (s *Session) Record() Record      { return s.rec }

// AcceptsAccessVersion is false for an access token issued before the session was logged out.
func (s *Session) AcceptsAccessVersion(accessVersion int) bool {
	return accessVersion == s.rec.AccessVersion
}

// IsCurrentRefreshVersion is false for a refresh token that has already been rotated.
func (s *Session) IsCurrentRefreshVersion(refreshVersion int) bool {
	return refreshVersion == s.rec.RefreshVersion
}
