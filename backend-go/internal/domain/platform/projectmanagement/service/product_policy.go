package service

import "github.com/infisical/api/internal/domain/platform/projects/models"

type productPolicy struct {
	createRefusal, templateRefusal, updateRefusal, adminUpdateRefusal, deleteRefusal string
	oneProject, noDefaultEnvironments, planLimit, orgCap, deleteGrace, defaultRole   bool
}

func policyFor(kind models.Type) productPolicy {
	switch kind {
	case models.TypeSecretManager:
		return productPolicy{planLimit: true, orgCap: true, deleteGrace: true, defaultRole: true}
	case models.TypeCertificateManager:
		return productPolicy{adminUpdateRefusal: "Only admins can update Certificate Manager project settings"}
	case models.TypePAM:
		return productPolicy{
			createRefusal: "Privileged Access Manager projects cannot be created directly. One is created for your organization automatically.",
			updateRefusal: "Privileged Access Manager is managed for your organization and cannot be renamed or reconfigured here.",
			deleteRefusal: "Privileged Access Manager projects cannot be deleted.",
		}
	case models.TypeAgentVault:
		return productPolicy{templateRefusal: "Agent Vault projects don't use project templates", noDefaultEnvironments: true}
	case models.TypeIacManagement:
		return productPolicy{templateRefusal: "Infrastructure Management projects don't use project templates", noDefaultEnvironments: true}
	case models.TypeSecretScanning:
		return productPolicy{oneProject: true}
	case models.TypeKMS:
		return productPolicy{}
	default:
		return productPolicy{}
	}
}
