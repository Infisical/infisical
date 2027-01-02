package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AliCloudStore is the identity_alicloud_auths table, which has no accessTokenPeriod column.
type AliCloudStore = Store[models.AliCloudAuth]

type aliCloudRow struct {
	baseRow
	Type        string `db:"type"`
	AllowedARNs string `db:"allowedArns"`
}

func NewAliCloud(conn pgtx.Conn) AliCloudStore {
	own := []string{"type", "allowedArns"}
	return &methodStore[aliCloudRow, models.AliCloudAuth]{
		own: own, noPeriod: true,
		t: table[aliCloudRow, models.AliCloudAuth]{
			conn: conn, name: "identity_alicloud_auths", label: "IdentityAliCloudAuth", columns: selectColumns(baseColumnsNoPeriod, own),
			model: func(r *aliCloudRow) (*models.AliCloudAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreAliCloudAuth(&models.AliCloudAuthRecord{AuthMethodConfigRecord: base, Type: r.Type, AllowedARNs: r.AllowedARNs}), nil
			},
		},
		args: func(a *models.AliCloudAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{"type": rec.Type, "allowedArns": rec.AllowedARNs}
		},
	}
}
