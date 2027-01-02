// Package handler serves the product stats route of the organization API.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
	"github.com/infisical/api/internal/domain/platform/orgstats/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type statsRes struct {
	SecretManager struct {
		SecretsCount      int `json:"secretsCount"`
		EnvironmentsCount int `json:"environmentsCount"`
		ProjectsCount     int `json:"projectsCount"`
	} `json:"secretManager"`
	CertificateManager struct {
		CertificatesCount           int `json:"certificatesCount"`
		CertificateAuthoritiesCount int `json:"certificateAuthoritiesCount"`
		SignersCount                int `json:"signersCount"`
	} `json:"certificateManager"`
	KMS struct {
		KeysCount     int `json:"keysCount"`
		ClientsCount  int `json:"clientsCount"`
		ProjectsCount int `json:"projectsCount"`
	} `json:"kms"`
	SecretScanning struct {
		DataSourcesCount int `json:"dataSourcesCount"`
		ResourcesCount   int `json:"resourcesCount"`
		FindingsCount    int `json:"findingsCount" doc:"The number of secret scanning findings. Cached for up to five minutes."`
		ProjectsCount    int `json:"projectsCount"`
	} `json:"secretScanning"`
	PAM struct {
		AccountsCount         int `json:"accountsCount"`
		AccountTemplatesCount int `json:"accountTemplatesCount"`
		FoldersCount          int `json:"foldersCount"`
	} `json:"pam"`
	AgentVault struct {
		ServicesCount int `json:"servicesCount"`
		SkillsCount   int `json:"skillsCount"`
		ProjectsCount int `json:"projectsCount"`
	} `json:"agentVault"`
}

func toStatsRes(stats *models.Stats) *statsRes {
	res := &statsRes{}
	res.SecretManager.SecretsCount = stats.Secrets
	res.SecretManager.EnvironmentsCount = stats.Environments
	res.SecretManager.ProjectsCount = stats.ProjectsByType[models.ProjectTypeSecretManager]
	res.CertificateManager.CertificatesCount = stats.Certificates
	res.CertificateManager.CertificateAuthoritiesCount = stats.CertificateAuthorities
	res.CertificateManager.SignersCount = stats.Signers
	res.KMS.KeysCount = stats.KMSKeys
	res.KMS.ClientsCount = stats.KMIPClients
	res.KMS.ProjectsCount = stats.ProjectsByType[models.ProjectTypeKMS]
	res.SecretScanning.DataSourcesCount = stats.ScanningDataSources
	res.SecretScanning.ResourcesCount = stats.ScanningResources
	res.SecretScanning.FindingsCount = stats.ScanningFindings
	res.SecretScanning.ProjectsCount = stats.ProjectsByType[models.ProjectTypeSecretScanning]
	res.PAM.AccountsCount = stats.PAMAccounts
	res.PAM.AccountTemplatesCount = stats.PAMAccountTemplates
	res.PAM.FoldersCount = stats.PAMFolders
	res.AgentVault.ServicesCount = stats.AgentVaultServices
	res.AgentVault.SkillsCount = stats.AgentVaultSkills
	res.AgentVault.ProjectsCount = stats.ProjectsByType[models.ProjectTypeAgentVault]
	return res
}

// Register mounts the route under /api/v1/organizations.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, statsRes]{
		Method:      http.MethodGet,
		Path:        "/product-stats",
		OperationID: "getOrganizationProductStats",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*statsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			stats, err := h.svc.ProductStats(ctx, actor)
			if err != nil {
				return nil, err
			}
			return toStatsRes(stats), nil
		},
	})
}
