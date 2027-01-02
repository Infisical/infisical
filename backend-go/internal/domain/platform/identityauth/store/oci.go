package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OCIStore is the identity_oci_auths table.
type OCIStore = Store[models.OCIAuth]

type ociRow struct {
	baseRow
	Type             string  `db:"type"`
	TenancyOCID      string  `db:"tenancyOcid"`
	AllowedUsernames *string `db:"allowedUsernames"`
}

func NewOCI(conn pgtx.Conn) OCIStore {
	own := []string{"type", "tenancyOcid", "allowedUsernames"}
	return &methodStore[ociRow, models.OCIAuth]{
		own: own,
		t: table[ociRow, models.OCIAuth]{
			conn: conn, name: "identity_oci_auths", label: "IdentityOciAuth", columns: selectColumns(baseColumns, own),
			model: func(r *ociRow) (*models.OCIAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreOCIAuth(&models.OCIAuthRecord{
					AuthMethodConfigRecord: base, Type: r.Type,
					OCISettings: models.OCISettings{TenancyOCID: r.TenancyOCID, AllowedUsernames: r.AllowedUsernames},
				}), nil
			},
		},
		args: func(a *models.OCIAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{"type": rec.Type, "tenancyOcid": rec.TenancyOCID, "allowedUsernames": rec.AllowedUsernames}
		},
	}
}
