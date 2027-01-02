package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AWSStore is the identity_aws_auths table.
type AWSStore = Store[models.AWSAuth]

type awsRow struct {
	baseRow
	Type                 string `db:"type"`
	STSEndpoint          string `db:"stsEndpoint"`
	AllowedPrincipalARNs string `db:"allowedPrincipalArns"`
	AllowedAccountIDs    string `db:"allowedAccountIds"`
}

func NewAWS(conn pgtx.Conn) AWSStore {
	own := []string{"type", "stsEndpoint", "allowedPrincipalArns", "allowedAccountIds"}
	return &methodStore[awsRow, models.AWSAuth]{
		own: own,
		t: table[awsRow, models.AWSAuth]{
			conn: conn, name: "identity_aws_auths", label: "IdentityAwsAuth", columns: selectColumns(baseColumns, own),
			model: func(r *awsRow) (*models.AWSAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreAWSAuth(&models.AWSAuthRecord{
					AuthMethodConfigRecord: base, Type: r.Type, STSEndpoint: r.STSEndpoint,
					AllowedPrincipalARNs: r.AllowedPrincipalARNs, AllowedAccountIDs: r.AllowedAccountIDs,
				}), nil
			},
		},
		args: func(a *models.AWSAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{
				"type": rec.Type, "stsEndpoint": rec.STSEndpoint,
				"allowedPrincipalArns": rec.AllowedPrincipalARNs, "allowedAccountIds": rec.AllowedAccountIDs,
			}
		},
	}
}
