// Package models holds PKI alert (v2) entities: an alert's filter rules, channels and last run.
//
// Legacy PKI alerts can no longer be created or edited (the TS LEGACY_ALERT_WRITES_BLOCKED switch is on),
// so an Alert is only ever restored from storage; the rules here cover reading, matching and deleting.
package models

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"
)

type EventType string

const (
	EventExpiration EventType = "expiration"
	EventRenewal    EventType = "renewal"
	EventIssuance   EventType = "issuance"
	EventRevocation EventType = "revocation"
)

func (e EventType) Valid() bool {
	switch e {
	case EventExpiration, EventRenewal, EventIssuance, EventRevocation:
		return true
	}
	return false
}

type ChannelType string

const (
	ChannelEmail     ChannelType = "email"
	ChannelWebhook   ChannelType = "webhook"
	ChannelSlack     ChannelType = "slack"
	ChannelPagerDuty ChannelType = "pagerduty"
)

func (c ChannelType) Valid() bool {
	switch c {
	case ChannelEmail, ChannelWebhook, ChannelSlack, ChannelPagerDuty:
		return true
	}
	return false
}

type RunStatus string

const (
	RunSuccess RunStatus = "success"
	RunFailed  RunStatus = "failed"
)

// NotificationConfig is the alert's daily-notification setting.
type NotificationConfig struct {
	EnableDailyNotification bool
}

// LastRun summarises the alert's most recent history entry.
type LastRun struct {
	TriggeredAt         time.Time
	HasNotificationSent bool
	NotificationError   *string
}

func (r LastRun) Status() RunStatus {
	if r.NotificationError == nil && r.HasNotificationSent {
		return RunSuccess
	}
	return RunFailed
}

// Channel is one notification destination of an alert. Config is the decrypted channel configuration
// (or the legacy plaintext column when the row predates encryption); SealedConfig is the stored ciphertext.
type Channel struct {
	ID           uuid.UUID
	AlertID      uuid.UUID
	Type         ChannelType
	PlainConfig  []byte
	SealedConfig []byte
	Enabled      bool
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// Record is the stored shape of an alert, as the store reads it.
type Record struct {
	ID                 uuid.UUID
	ProjectID          string
	ApplicationID      *uuid.UUID
	ApplicationName    *string
	Name               string
	Description        *string
	EventType          EventType
	AlertBefore        *string
	Filters            []FilterRule
	Enabled            *bool
	NotificationConfig *NotificationConfig
	Channels           []Channel
	LastRun            *LastRun
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

type Alert struct{ rec Record }

// Restore rebuilds an alert from stored data without validation.
func Restore(rec Record) *Alert { return &Alert{rec: rec} }

func (a *Alert) Record() Record { return a.rec }

func (a *Alert) ID() uuid.UUID               { return a.rec.ID }
func (a *Alert) ProjectID() string           { return a.rec.ProjectID }
func (a *Alert) ApplicationID() *uuid.UUID   { return a.rec.ApplicationID }
func (a *Alert) ApplicationName() *string    { return a.rec.ApplicationName }
func (a *Alert) Name() string                { return a.rec.Name }
func (a *Alert) EventType() EventType        { return a.rec.EventType }
func (a *Alert) Filters() []FilterRule       { return a.rec.Filters }
func (a *Alert) Channels() []Channel         { return a.rec.Channels }
func (a *Alert) LastRun() *LastRun           { return a.rec.LastRun }
func (a *Alert) AlertBefore() *string        { return a.rec.AlertBefore }
func (a *Alert) Enabled() bool               { return a.rec.Enabled == nil || *a.rec.Enabled }
func (a *Alert) HasApplication() bool        { return a.rec.ApplicationID != nil }
func (a *Alert) BelongsTo(app uuid.UUID) bool { return a.rec.ApplicationID != nil && *a.rec.ApplicationID == app }

// ExcludesAlertedCertificates reports whether certificates already notified for this alert stop matching it:
// an expiration alert fires once per certificate.
func (a *Alert) ExcludesAlertedCertificates() bool { return a.rec.EventType == EventExpiration }

var (
	nameRe        = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	alertBeforeRe = regexp.MustCompile(`^(\d+)([dwmy])$`)
)

const (
	MaxNameLength        = 255
	MaxDescriptionLength = 1000
	MaxAlertBeforeLength = 32
	MaxChannels          = 10
	MaxEmailRecipients   = 10
	MaxSigningSecret     = 256
)

// ValidName reports whether s is a valid alert name: lowercase alphanumeric segments joined by hyphens.
func ValidName(s string) bool { return nameRe.MatchString(s) }

// ValidAlertBefore reports whether s has the "<number><d|w|m|y>" shape the API accepts.
func ValidAlertBefore(s string) bool { return len(s) <= MaxAlertBeforeLength && alertBeforeRe.MatchString(s) }

var ErrInvalidDuration = errors.New("invalid duration")

// PostgresInterval converts an alertBefore duration such as "30d" into a Postgres interval ("30 days").
// The amount must be between 1 and 9999.
func PostgresInterval(duration string) (string, error) {
	if len(duration) > MaxAlertBeforeLength {
		return "", ErrInvalidDuration
	}
	m := alertBeforeRe.FindStringSubmatch(duration)
	if m == nil {
		return "", ErrInvalidDuration
	}
	amount, err := strconv.Atoi(m[1])
	if err != nil || amount <= 0 || amount > 9999 {
		return "", ErrInvalidDuration
	}
	units := map[string]string{"d": "days", "w": "weeks", "m": "months", "y": "years"}
	return fmt.Sprintf("%d %s", amount, units[m[2]]), nil
}
