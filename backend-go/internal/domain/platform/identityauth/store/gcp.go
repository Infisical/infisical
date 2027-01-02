package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// GCPStore is the identity_gcp_auths table.
type GCPStore = Store[models.GCPAuth]

type gcpRow struct {
	baseRow
	Type                   string  `db:"type"`
	AllowedServiceAccounts *string `db:"allowedServiceAccounts"`
	AllowedProjects        *string `db:"allowedProjects"`
	AllowedZones           *string `db:"allowedZones"`
}

func NewGCP(conn pgtx.Conn) GCPStore {
	own := []string{"type", "allowedServiceAccounts", "allowedProjects", "allowedZones"}
	return &methodStore[gcpRow, models.GCPAuth]{
		own: own,
		t: table[gcpRow, models.GCPAuth]{
			conn: conn, name: "identity_gcp_auths", label: "IdentityGcpAuth", columns: selectColumns(baseColumns, own),
			model: func(r *gcpRow) (*models.GCPAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreGCPAuth(&models.GCPAuthRecord{AuthMethodConfigRecord: base, GCPSettings: models.GCPSettings{
					Type: models.GCPAuthType(r.Type), AllowedServiceAccounts: r.AllowedServiceAccounts,
					AllowedProjects: r.AllowedProjects, AllowedZones: r.AllowedZones,
				}}), nil
			},
		},
		args: func(a *models.GCPAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{
				"type": string(rec.Type), "allowedServiceAccounts": rec.AllowedServiceAccounts,
				"allowedProjects": rec.AllowedProjects, "allowedZones": rec.AllowedZones,
			}
		},
	}
}
