package store

import (
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AzureStore is the identity_azure_auths table.
type AzureStore = Store[models.AzureAuth]

type azureRow struct {
	baseRow
	TenantID                   string `db:"tenantId"`
	Resource                   string `db:"resource"`
	AllowedServicePrincipalIDs string `db:"allowedServicePrincipalIds"`
}

func NewAzure(conn pgtx.Conn) AzureStore {
	own := []string{"tenantId", "resource", "allowedServicePrincipalIds"}
	return &methodStore[azureRow, models.AzureAuth]{
		own: own,
		t: table[azureRow, models.AzureAuth]{
			conn: conn, name: "identity_azure_auths", label: "IdentityAzureAuth", columns: selectColumns(baseColumns, own),
			model: func(r *azureRow) (*models.AzureAuth, error) {
				base, err := r.record()
				if err != nil {
					return nil, err
				}
				return models.RestoreAzureAuth(&models.AzureAuthRecord{AuthMethodConfigRecord: base, AzureSettings: models.AzureSettings{
					TenantID: r.TenantID, Resource: r.Resource, AllowedServicePrincipalIDs: r.AllowedServicePrincipalIDs,
				}}), nil
			},
		},
		args: func(a *models.AzureAuth) (mi.AuthMethodConfigRecord, map[string]any) {
			rec := a.Record()
			return rec.AuthMethodConfigRecord, map[string]any{
				"tenantId": rec.TenantID, "resource": rec.Resource, "allowedServicePrincipalIds": rec.AllowedServicePrincipalIDs,
			}
		},
	}
}
