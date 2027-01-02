package store

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// LDAPStore is the identity_ldap_auths table.
type LDAPStore = Store[models.LDAPAuth]

type ldapRow struct {
	baseRow
	URL                        string                    `db:"url"`
	SearchBase                 string                    `db:"searchBase"`
	SearchFilter               string                    `db:"searchFilter"`
	EncryptedBindDN            []byte                    `db:"encryptedBindDN"`
	EncryptedBindPass          []byte                    `db:"encryptedBindPass"`
	EncryptedCACertificate     []byte                    `db:"encryptedLdapCaCertificate"`
	AllowedFields              []models.LDAPAllowedField `db:"allowedFields"`
	TemplateID                 *uuid.UUID                `db:"templateId"`
	LockoutEnabled             bool                      `db:"lockoutEnabled"`
	LockoutThreshold           int                       `db:"lockoutThreshold"`
	LockoutDurationSeconds     int                       `db:"lockoutDurationSeconds"`
	LockoutCounterResetSeconds int                       `db:"lockoutCounterResetSeconds"`
}

func NewLDAP(conn pgtx.Conn) LDAPStore {
	own := []string{
		"url", "searchBase", "searchFilter", "encryptedBindDN", "encryptedBindPass", "encryptedLdapCaCertificate",
		"allowedFields", "templateId", "lockoutEnabled", "lockoutThreshold", "lockoutDurationSeconds", "lockoutCounterResetSeconds",
	}
	return &methodStore[ldapRow, models.LDAPAuth]{
		own: own,
		t: table[ldapRow, models.LDAPAuth]{
			conn: conn, name: "identity_ldap_auths", label: "IdentityLdapAuth", columns: selectColumns(baseColumns, own),
			model: func(r *ldapRow) (*models.LDAPAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreLDAPAuth(&models.LDAPAuthRecord{AuthMethodConfigRecord: base, LDAPSettings: models.LDAPSettings{
					URL: r.URL, SearchBase: r.SearchBase, SearchFilter: r.SearchFilter,
					EncryptedBindDN: r.EncryptedBindDN, EncryptedBindPass: r.EncryptedBindPass,
					EncryptedCACertificate: r.EncryptedCACertificate, AllowedFields: r.AllowedFields, TemplateID: r.TemplateID,
					Lockout: mi.LockoutPolicyRecord{
						Enabled: r.LockoutEnabled, Threshold: int64(r.LockoutThreshold),
						DurationSeconds: int64(r.LockoutDurationSeconds), CounterResetSeconds: int64(r.LockoutCounterResetSeconds),
					},
				}}), nil
			},
		},
		args: func(a *models.LDAPAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			// A config that restricts no attribute stores NULL, not a JSON null.
			var allowedFields any
			if rec.AllowedFields != nil {
				allowedFields = rec.AllowedFields
			}
			return rec.AuthMethodConfigRecord, map[string]any{
				"url": rec.URL, "searchBase": rec.SearchBase, "searchFilter": rec.SearchFilter,
				"encryptedBindDN": rec.EncryptedBindDN, "encryptedBindPass": rec.EncryptedBindPass,
				"encryptedLdapCaCertificate": rec.EncryptedCACertificate, "allowedFields": allowedFields, "templateId": rec.TemplateID,
				"lockoutEnabled": rec.Lockout.Enabled, "lockoutThreshold": rec.Lockout.Threshold,
				"lockoutDurationSeconds": rec.Lockout.DurationSeconds, "lockoutCounterResetSeconds": rec.Lockout.CounterResetSeconds,
			}
		},
	}
}
