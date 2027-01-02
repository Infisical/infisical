// Package clients talks to the external KMS providers: AWS KMS, GCP Cloud KMS
// and Azure Key Vault. Each client is bound to one key and is closed after use.
// Every connection goes through the egress policy.
package clients

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/egress"
)

const requestTimeout = 30 * time.Second

// Providers opens provider clients; it is the service.Providers of the server.
type Providers struct {
	Egress egress.Policy
	// FIPS selects the AWS FIPS endpoints.
	FIPS bool

	azureTokensOnce sync.Once
	azureTokens     *azureTokenCache
}

// azureTokenCache is one cache per Providers: saving a credential and using it must see the same entries.
func (p *Providers) azureTokenCache() *azureTokenCache {
	p.azureTokensOnce.Do(func() { p.azureTokens = newAzureTokenCache(time.Now) })
	return p.azureTokens
}

func (p *Providers) Aws(ctx context.Context, inputs models.AwsInputs) (service.AwsClient, error) {
	return newAwsClient(ctx, p, inputs)
}

func (p *Providers) Gcp(ctx context.Context, inputs models.GcpInputs) (service.GcpClient, error) {
	return newGcpClient(ctx, p, inputs)
}

func (p *Providers) Azure(ctx context.Context, inputs models.AzureInputs, kmsID *uuid.UUID) (service.AzureClient, error) {
	return newAzureClient(p, inputs, kmsID)
}
