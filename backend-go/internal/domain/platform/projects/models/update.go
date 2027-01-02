package models

import "time"

type Update struct {
	Name, Description, Slug, DefaultMembershipRole                              *string
	AutoCapitalization, HasDeleteProtection, SecretSharing, ShowSnapshotsLegacy *bool
	EnforceEncryptedSecretManagerSecretMetadata                                 *bool
	SecretDetectionIgnoreValues                                                 []string
	PitVersionLimit, AuditLogsRetentionDays                                     *int
}

func (p *Project) ApplyUpdate(u *Update, now time.Time) {
	r := &p.rec
	if u.Name != nil {
		r.Name = *u.Name
	}
	if u.Description != nil {
		r.Description = u.Description
	}
	if u.Slug != nil {
		r.Slug = *u.Slug
	}
	if u.DefaultMembershipRole != nil {
		r.DefaultMembershipRole = *u.DefaultMembershipRole
	}
	if u.AutoCapitalization != nil {
		r.AutoCapitalization, r.EnforceCapitalization = u.AutoCapitalization, *u.AutoCapitalization
	}
	if u.HasDeleteProtection != nil {
		r.HasDeleteProtection = u.HasDeleteProtection
	}
	if u.SecretSharing != nil {
		r.SecretSharing = *u.SecretSharing
	}
	if u.ShowSnapshotsLegacy != nil {
		r.ShowSnapshotsLegacy = *u.ShowSnapshotsLegacy
	}
	if u.SecretDetectionIgnoreValues != nil {
		r.SecretDetectionIgnoreValues = u.SecretDetectionIgnoreValues
	}
	if u.PitVersionLimit != nil {
		r.PitVersionLimit = *u.PitVersionLimit
	}
	if u.AuditLogsRetentionDays != nil {
		r.AuditLogsRetentionDays = u.AuditLogsRetentionDays
	}
	if u.EnforceEncryptedSecretManagerSecretMetadata != nil {
		r.EnforceEncryptedSecretManagerSecretMetadata = u.EnforceEncryptedSecretManagerSecretMetadata
	}
	r.UpdatedAt = now
}

type Revision struct {
	UpdatedAt   time.Time
	DeleteAfter *time.Time
}
