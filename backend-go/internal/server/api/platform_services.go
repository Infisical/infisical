package api

import (
	"context"
	"fmt"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontrolstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"

	"github.com/infisical/api/internal/platform/audit/auditwire"

	"github.com/infisical/api/internal/ee/services/externalkms"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/ee/services/ratelimit"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/server/api/shared"
	"github.com/infisical/api/internal/services/kms"
	"github.com/infisical/api/internal/services/project"
)

// PlatformServices holds platform-level services shared across handlers.
type PlatformServices struct {
	ApiAuthenticator *apiauth.ApiAuthenticator
	Permission       *permission.Service
	KMS              *kms.Service
	License          *license.Service
	Project          *project.Service
	AuditLog         *auditlog.Service
	RateLimit        *ratelimit.Service
}

func newPlatformServices(ctx context.Context, infra *Infra) (*PlatformServices, error) {
	externalKmsSvc, err := externalkms.NewService(ctx, infra.Logger, &externalkms.Deps{})
	if err != nil {
		return nil, fmt.Errorf("external kms: %w", err)
	}

	kmsSvc, err := kms.NewService(ctx, infra.Logger, &kms.Deps{
		DB:          infra.DB,
		HSM:         infra.HSM,
		ExternalKms: externalKmsSvc,
		Config:      infra.Config,
	})
	if err != nil {
		return nil, fmt.Errorf("kms: %w", err)
	}

	err = kmsSvc.Start(ctx, infra.HSM != nil)
	if err != nil {
		return nil, fmt.Errorf("kms start: %w", err)
	}

	permissionSvc := permission.NewService(ctx, infra.Logger, &permission.Deps{
		DB: infra.DB,
		Grants: accesscontrolservice.NewActorGrants(infra.Logger, accesscontrolservice.ActorGrantsDeps{
			Grants:                   accesscontrolstore.NewGrantsPostgres(pgtx.PoolConn(infra.DB)),
			Cache:                    infra.KeyStore,
			FingerprintCheckInterval: accesscontrolservice.DefaultFingerprintCheckInterval,
		}),
	})

	projectSvc := project.NewService(ctx, infra.Logger, &project.Deps{DB: infra.DB})

	apiAuthenticator := apiauth.NewApiAuthenticator(infra.Logger, infra.DB, infra.Config.AuthSecret, infra.KeyStore, nil, shared.NewErrorHandler(infra.Logger))

	auditLogSvc := auditwire.NewService(ctx, infra.Logger, &auditwire.Infra{
		DB: infra.DB, Redis: infra.Redis, KeyStore: infra.KeyStore,
		Queue: infra.Queue, License: infra.License, Config: infra.Config,
	})

	rateLimitSvc := ratelimit.NewService(ctx, infra.Logger, &ratelimit.Deps{
		Redis:      infra.Redis,
		LicenseSvc: infra.License,
		IsCloud:    infra.Config.IsCloud,
		IsEnabled:  infra.Config.IsCloud && infra.Config.IsProductionMode,
	})

	svc := &PlatformServices{
		ApiAuthenticator: apiAuthenticator,
		Permission:       permissionSvc,
		KMS:              kmsSvc,
		License:          infra.License,
		Project:          projectSvc,
		AuditLog:         auditLogSvc,
		RateLimit:        rateLimitSvc,
	}

	return svc, nil
}
