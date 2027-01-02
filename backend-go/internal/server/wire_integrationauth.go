package server

import (
	"context"
	"net"

	"github.com/google/uuid"

	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	botsservice "github.com/infisical/api/internal/domain/platform/projectbot/service"
	integrationservice "github.com/infisical/api/internal/domain/secretsmanager/integration/service"
	iahandler "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/handler"
	iamodels "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
	iaservice "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/service"
	iastore "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
)

func init() {
	var handler *iahandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/integrationauth",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc := iaservice.New(ctx, w.Logger, &iaservice.Deps{
				Store:      iastore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: integrationAuthPermission{integrationPermission{w: w, db: w.Infra.DB}},
				Keys:       integrationAuthKeys{w: w, kms: w.Services.Platform.KMS},
				Limits:     integrationAuthLimits{w},
				URLs:       savedURLCheck{skip: cfg.IsDevelopmentMode, allowInternal: cfg.AllowInternalIPConnections, resolver: net.DefaultResolver},
				Clients: iaservice.OAuthClients{
					HerokuID: cfg.ClientIDHeroku, NetlifyID: cfg.ClientIDNetlify, GitHubID: cfg.ClientIDGithub,
					AzureID: cfg.ClientIDAzure, GitLabID: cfg.ClientIDGitlab, GCPSecretManagerID: cfg.ClientIDGCPSecretManager,
					BitbucketID: cfg.ClientIDBitbucket, VercelSlug: cfg.ClientSlugVercel, GitHubAppSlug: cfg.ClientSlugGithubApp,
				},
			})
			handler = iahandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/integration-auth", handler.Register)
		},
	})
}

type integrationAuthPermission struct{ secrets integrationPermission }

func (p integrationAuthPermission) AssertIntegrations(ctx context.Context, actor *auth.Identity, projectID string, action iaservice.Action) error {
	ability, err := p.secrets.SecretsAbility(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return ability.AssertIntegrations(integrationservice.Action(action))
}

type integrationAuthKeys struct {
	w   *Wiring
	kms *kms.Service
}

func (k integrationAuthKeys) ProjectSealer(ctx context.Context, projectID string) (iaservice.Sealer, error) {
	key, err := Resolve[*botsservice.Service](k.w, ProvidedProjectBot).GetBotKey(ctx, projectID, false)
	if err != nil {
		return nil, err
	}
	if key.UseSecretV2Bridge {
		cipher, err := k.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
		if err != nil {
			return nil, err
		}
		return kmsSealer{cipher}, nil
	}
	if key.Key == "" {
		return nil, errutil.NotFound("Project bot key for project with ID '%s' not found", projectID)
	}
	return botKeySealer{key.Key}, nil
}

type kmsSealer struct{ cipher *kms.CipherPair }

func (s kmsSealer) Seal(plaintext string) (iamodels.Sealed, error) {
	blob, err := s.cipher.Encrypt([]byte(plaintext))
	if err != nil {
		return iamodels.Sealed{}, err
	}
	return iamodels.Sealed{KMS: blob}, nil
}

type botKeySealer struct{ key string }

func (s botKeySealer) Seal(plaintext string) (iamodels.Sealed, error) {
	enc, err := symmetric.EncryptWithRawKey(plaintext, []byte(s.key))
	if err != nil {
		return iamodels.Sealed{}, err
	}
	return iamodels.Sealed{Legacy: &iamodels.LegacyCiphertext{Ciphertext: enc.Ciphertext, IV: enc.IV, Tag: enc.Tag}}, nil
}

type integrationAuthLimits struct{ w *Wiring }

func (l integrationAuthLimits) ForOrg(ctx context.Context, orgID uuid.UUID) (limits.Limits, error) {
	license := Resolve[*licenseservice.Service](l.w, licenseServiceName)
	// GetResourceLimits already caps nothing off Infisical Cloud.
	return limits.ForPlan(true, envResourceLimits{license.GetResourceLimits(ctx, orgID.String())}), nil
}
