package providers

import (
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
)

func register(d models.Destination, parse func(map[string]any) (map[string]any, error)) {
	registry.Register(registry.Provider{Destination: d, ParseConfig: parse})
}

func fields(fs ...field) func(map[string]any) (map[string]any, error) {
	return func(config map[string]any) (map[string]any, error) { return parse(config, fs...) }
}

var (
	parameterStorePathSegment = regexp.MustCompile(`^[a-zA-Z0-9_\-]+$`)
	secretsManagerName        = regexp.MustCompile(`^[a-zA-Z0-9/_+=.@\-]+$`)
	workerScriptID            = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?$`)
	azureKeyVaultURL          = regexp.MustCompile(`^https://[a-zA-Z0-9-]{3,24}\.vault\.azure\.net/?$`)
)

const parameterStorePathMessage = `Invalid path - must follow "/example/path/" format`

func parseParameterStore(config map[string]any) (map[string]any, error) {
	out, err := parse(config, field{name: "region", anyType: true}, field{name: "path", trim: true, emptyMessage: "Parameter Store Path required", max: 2048, maxMessage: "Cannot exceed 2048 characters"})
	if err != nil {
		return nil, err
	}
	path := out["path"].(string)
	if !strings.HasPrefix(path, "/") || !strings.HasSuffix(path, "/") {
		return nil, invalid(parameterStorePathMessage, "path")
	}
	for _, segment := range strings.Split(path, "/") {
		if segment != "" && !parameterStorePathSegment.MatchString(segment) {
			return nil, invalid(parameterStorePathMessage, "path")
		}
	}
	return out, nil
}

func parseSecretsManager(config map[string]any) (map[string]any, error) {
	switch config["mappingBehavior"] {
	case "one-to-one":
		return parse(config, field{name: "mappingBehavior", anyType: true}, field{name: "region", anyType: true})
	case "many-to-one":
		return parse(config, field{name: "mappingBehavior", anyType: true}, field{name: "region", anyType: true}, field{
			name: "secretName", emptyMessage: "Secret name is required", max: 256, maxMessage: "Secret name cannot exceed 256 characters",
			pattern: secretsManagerName, patternMsg: "Secret name must contain only alphanumeric characters and the characters /_+=.@-",
		})
	default:
		return nil, invalid("Invalid discriminator value. Expected 'one-to-one' | 'many-to-one'", "mappingBehavior")
	}
}

// parseGCP also drops locationId from a global config, as the TS pre-save transform does.
func parseGCP(config map[string]any) (map[string]any, error) {
	project := field{name: "projectId", emptyMessage: "Project ID is required"}
	switch config["scope"] {
	case "global":
		out, err := parse(config, field{name: "scope", anyType: true}, project,
			field{name: "userReplicaLocationIds", optional: true, anyType: true})
		if err != nil {
			return nil, err
		}
		if _, ok := out["userReplicaLocationIds"]; !ok {
			out["userReplicaLocationIds"] = []any{}
		}
		return out, nil
	case "region":
		return parse(config, field{name: "scope", anyType: true}, project, field{name: "locationId", anyType: true})
	default:
		return nil, invalid("Invalid discriminator value. Expected 'global' | 'region'", "scope")
	}
}

func parseAzureKeyVault(config map[string]any) (map[string]any, error) {
	out, err := parse(config, field{name: "vaultBaseUrl", emptyMessage: "Vault base URL required"})
	if err != nil {
		return nil, err
	}
	if !azureKeyVaultURL.MatchString(out["vaultBaseUrl"].(string)) {
		return nil, invalid("Vault base URL must be a valid Azure Key Vault URL (https://<vault-name>.vault.azure.net)", "vaultBaseUrl")
	}
	return out, nil
}

func init() {
	register(models.DestinationAWSParameterStore, parseParameterStore)
	registry.Register(registry.Provider{
		Destination: models.DestinationAWSSecretsManager, ParseConfig: parseSecretsManager,
		ParseOptions: parseSecretsManagerOptions, CheckRequest: checkSecretsManagerRequest,
	})
	register(models.DestinationAzureAppConfiguration, fields(
		field{name: "configurationUrl", emptyMessage: "App Configuration URL required"},
		field{name: "label", optional: true},
	))
	register(models.DestinationAzureDevOps, fields(
		field{name: "devopsProjectId", emptyMessage: "Project ID required"},
		field{name: "devopsProjectName", optional: true},
	))
	registry.Register(registry.Provider{Destination: models.DestinationAzureKeyVault, ParseConfig: parseAzureKeyVault, ParseOptions: parseAzureKeyVaultOptions})
	register(models.DestinationBitbucket, fields(
		field{name: "repositorySlug"},
		field{name: "environmentId", optional: true},
		field{name: "workspaceSlug"},
	))
	register(models.DestinationCircleCI, fields(
		field{name: "orgName", trim: true, emptyMessage: "Organization is required"},
		field{name: "projectName", trim: true, emptyMessage: "Project is required"},
		field{name: "projectId", trim: true, emptyMessage: "Project ID is required"},
	))
	register(models.DestinationCloudflarePages, fields(
		field{name: "projectName", emptyMessage: "Project name is required"},
		field{name: "environment", emptyMessage: "Environment is required"},
		field{name: "variableType", optional: true, anyType: true},
	))
	register(models.DestinationCloudflareWorkers, fields(
		field{name: "scriptId", emptyMessage: "Script ID is required", max: 64, pattern: workerScriptID, patternMsg: "Invalid script ID format"},
		field{name: "variableType", optional: true, anyType: true},
		field{name: "previewName", trim: true, optional: true, emptyMessage: "Preview name is required", max: 255},
	))
	register(models.DestinationDigitalOceanAppPlatform, fields(
		field{name: "appId", emptyMessage: "Account ID is required", max: 255, maxMessage: "Account ID must be less than 255 characters"},
		field{name: "appName", emptyMessage: "Account Name is required", max: 255, maxMessage: "Account Name must be less than 255 characters"},
	))
	register(models.DestinationExternalInfisical, fields(
		field{name: "projectId", trim: true, emptyMessage: "Project ID is required"},
		field{name: "environment", trim: true, emptyMessage: "Environment slug is required"},
		field{name: "secretPath", trim: true, emptyMessage: "Secret path is required"},
	))
	register(models.DestinationFlyio, fields(
		field{name: "appId", trim: true, emptyMessage: "App required", max: 255},
	))
	register(models.DestinationGCPSecretManager, parseGCP)
}
