package server

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/gcptoken"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	resourceauthstore "github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
)

// cloudRequestTimeout bounds a call to AWS STS or the Google certificate endpoints.
const cloudRequestTimeout = 30 * time.Second

// orgDataKeys hands resource auth the cipher of an organization's KMS data key.
type orgDataKeys struct{ kms *kms.Service }

func (k orgDataKeys) OrgCipher(ctx context.Context, orgID string) (resourceauthservice.Cipher, error) {
	id, err := uuid.Parse(orgID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid organization ID").WithErrf("OrgCipher(orgId=%s): %w", orgID, err)
	}
	return k.kms.CreateCipherPairWithOrgDataKey(ctx, id)
}

// Resource auth has no routes of its own: the gateway, KMIP and Agent Vault
// domains Resolve "platform/resourceauth" and call it from theirs.
func init() {
	RegisterDomain(Domain{
		Name: "platform/resourceauth",
		Build: func(ctx context.Context, w *Wiring) error {
			pool := pgtx.PoolConn(w.Infra.DB)
			cfg := w.Infra.Config
			svc := resourceauthservice.New(ctx, w.Logger, &resourceauthservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) resourceauthservice.Stores {
					return resourceauthservice.Stores{
						Bindings:         resourceauthstore.NewPostgresBindings(c),
						EnrollmentTokens: resourceauthstore.NewPostgresEnrollmentTokens(c),
					}
				}),
				Bindings:         resourceauthstore.NewPostgresBindings(pool),
				EnrollmentTokens: resourceauthstore.NewPostgresEnrollmentTokens(pool),
				IdentityNames:    resourceauthstore.NewPostgresIdentityNames(pool),
				OrgDataKeys:      orgDataKeys{kms: w.Services.Platform.KMS},
				AwsSts:           awssts.New(w.Logger, egress.Policy{}.HTTPClient(cloudRequestTimeout)),
				GcpTokens:        gcptoken.New(w.Logger, egress.Policy{}.HTTPClient(cloudRequestTimeout)),
				Kubernetes: kubernetes.New(w.Logger, egress.Policy{
					AllowInternal: cfg.IsDevelopmentMode || cfg.AllowInternalIPConnections,
				}),
				AuthSecret: cfg.AuthSecret,
			})
			Provide(w, "platform/resourceauth", svc)
			w.Services.Platform.ApiAuthenticator.SetCloudRegion(cfg.InfisicalCloud, cfg.InternalRegion)
			return nil
		},
	})
}
