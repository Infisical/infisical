package models

import (
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// MaxAutoRenewalDaysBeforeExpiry caps how early before expiry a CA may renew itself.
const MaxAutoRenewalDaysBeforeExpiry = 30

// RenewalStatus is the outcome of the last automatic renewal or certificate installation.
type RenewalStatus string

const (
	RenewalPending RenewalStatus = "pending"
	RenewalSuccess RenewalStatus = "success"
	RenewalFailed  RenewalStatus = "failed"
)

// AutoRenewal is an internal CA's automatic renewal setting and the result of its last renewal.
type AutoRenewal struct {
	enabled          bool
	daysBeforeExpiry *int
	lastStatus       *string
	lastMessage      *string
	lastAt           *time.Time
}

type AutoRenewalRecord struct {
	Enabled          bool
	DaysBeforeExpiry *int
	LastStatus       *string
	LastMessage      *string
	LastAt           *time.Time
}

func RestoreAutoRenewal(r AutoRenewalRecord) *AutoRenewal {
	return &AutoRenewal{
		enabled: r.Enabled, daysBeforeExpiry: r.DaysBeforeExpiry, lastStatus: r.LastStatus,
		lastMessage: r.LastMessage, lastAt: r.LastAt,
	}
}

func (a *AutoRenewal) Record() AutoRenewalRecord {
	return AutoRenewalRecord{
		Enabled: a.enabled, DaysBeforeExpiry: a.daysBeforeExpiry, LastStatus: a.lastStatus,
		LastMessage: a.lastMessage, LastAt: a.lastAt,
	}
}

// AutoRenewalChange is a partial update; nil leaves a field as it is.
type AutoRenewalChange struct {
	Enabled          *bool
	DaysBeforeExpiry *int
}

// Enables reports whether the change turns auto-renewal on (TS treats only `true` as enabling).
func (ch AutoRenewalChange) Enables() bool { return ch.Enabled != nil && *ch.Enabled }

// AutoRenewalContext is what the rules read from the CA and its signing configuration.
// SigningConfig is loaded only when the change enables renewal of an intermediate CA.
type AutoRenewalContext struct {
	CA            *CA
	SigningConfig *SigningConfig
}

// NeedsSigningConfig reports whether Reconfigure will read the CA's signing configuration.
func (ch AutoRenewalChange) NeedsSigningConfig(ca *CA) bool {
	return ch.Enables() && ca.internal != nil && ca.internal.Type != InternalRoot
}

// Reconfigure validates the change against the CA in the TS order and applies it, reporting whether
// anything was applied. Enabling clears the last renewal's status and message.
func (a *AutoRenewal) Reconfigure(ch AutoRenewalChange, rc AutoRenewalContext) (bool, error) {
	ca := rc.CA
	if ch.Enables() && ca.status != StatusActive {
		return false, errutil.BadRequest("CA must be active to enable auto-renewal")
	}
	if ch.Enables() && ch.DaysBeforeExpiry == nil && a.daysBeforeExpiry == nil {
		return false, errutil.BadRequest("autoRenewalDaysBeforeExpiry must be provided when enabling auto-renewal")
	}
	effective := a.daysBeforeExpiry
	if ch.DaysBeforeExpiry != nil {
		effective = ch.DaysBeforeExpiry
	}
	if effective != nil {
		if *effective > MaxAutoRenewalDaysBeforeExpiry {
			return false, errutil.BadRequest("autoRenewalDaysBeforeExpiry cannot exceed %d days", MaxAutoRenewalDaysBeforeExpiry)
		}
		if in := ca.internal; in != nil && in.NotBefore != nil && in.NotAfter != nil {
			ttlDays := int(in.NotAfter.Sub(*in.NotBefore) / (24 * time.Hour))
			if *effective >= ttlDays {
				return false, errutil.BadRequest("autoRenewalDaysBeforeExpiry (%d) must be less than the certificate's TTL (%d days)", *effective, ttlDays)
			}
		}
	}
	if ch.NeedsSigningConfig(ca) {
		if rc.SigningConfig == nil {
			return false, NoSigningConfig()
		}
		if rc.SigningConfig.configType == SigningManual {
			return false, errutil.BadRequest("Auto-renewal cannot be enabled for CAs with manual signing configuration")
		}
	}
	if ch.Enabled == nil && ch.DaysBeforeExpiry == nil {
		return false, nil
	}
	if ch.Enabled != nil {
		a.enabled = *ch.Enabled
	}
	if ch.DaysBeforeExpiry != nil {
		days := *ch.DaysBeforeExpiry
		a.daysBeforeExpiry = &days
	}
	if ch.Enables() {
		a.lastStatus, a.lastMessage = nil, nil
	}
	return true, nil
}

// AssertNoInstallationInFlight refuses a certificate installation while another one is pending.
func (a *AutoRenewal) AssertNoInstallationInFlight() error {
	if a.lastStatus != nil && RenewalStatus(*a.lastStatus) == RenewalPending {
		return errutil.BadRequest("A certificate installation is already in progress for this CA")
	}
	return nil
}

func (a *AutoRenewal) Enabled() bool          { return a.enabled }
func (a *AutoRenewal) DaysBeforeExpiry() *int { return a.daysBeforeExpiry }
func (a *AutoRenewal) LastStatus() *string    { return a.lastStatus }
func (a *AutoRenewal) LastMessage() *string   { return a.lastMessage }
func (a *AutoRenewal) LastAt() *time.Time     { return a.lastAt }
