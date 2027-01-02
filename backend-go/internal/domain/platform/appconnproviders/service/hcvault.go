package service

import (
	"context"
	"errors"
	"net/http"
	"sort"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const hcVaultMethodAppRole = "app-role"

type hcVaultCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	Namespace   string `json:"namespace"`
	AccessToken string `json:"accessToken"`
	RoleID      string `json:"roleId"`
	SecretID    string `json:"secretId"`
}

// ListHCVaultMounts lists the paths of the KV (v1 and v2) mounts in the connection's namespace.
// A Vault failure reads as no mounts.
func (l *Lookups) ListHCVaultMounts(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]string, error) {
	var credentials hcVaultCredentials
	connection, err := l.connectDirect(ctx, actor, models.AppHCVault, connectionID, &credentials)
	if err != nil {
		return nil, err
	}
	paths, err := l.hcVaultKVMountPaths(ctx, connection.Method, credentials)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Hashicorp Vault", "error", err)
		return []string{}, nil
	}
	return paths, nil
}

func (l *Lookups) hcVaultKVMountPaths(ctx context.Context, method string, credentials hcVaultCredentials) ([]string, error) {
	instanceURL := trimTrailingSlash(credentials.InstanceURL)
	token, err := l.hcVaultToken(ctx, method, instanceURL, credentials)
	if err != nil {
		return nil, err
	}

	var body struct {
		Data map[string]struct {
			Type    string `json:"type"`
			Options *struct {
				Version string `json:"version"`
			} `json:"options"`
		} `json:"data"`
	}
	fetch := func(namespace string) error {
		headers := map[string]string{"X-Vault-Token": token}
		if namespace != "" {
			headers["X-Vault-Namespace"] = namespace
		}
		return l.doJSON(ctx, httpCall{URL: instanceURL + "/v1/sys/mounts", Headers: headers, NoRedirects: true}, &body)
	}
	err = fetch(credentials.Namespace)
	// Vault 1.0.0 has no root namespace and answers 301 when the header names it.
	isRoot := credentials.Namespace == "" || credentials.Namespace == "/" || credentials.Namespace == "root"
	if responseStatus(err) == http.StatusMovedPermanently && isRoot {
		err = fetch("")
	}
	if err != nil {
		return nil, err
	}

	paths := []string{}
	for path, mount := range body.Data {
		if mount.Type == "kv" && mount.Options != nil && (mount.Options.Version == "1" || mount.Options.Version == "2") {
			paths = append(paths, path)
		}
	}
	// Vault returns the mounts as an object, whose order Go does not keep.
	sort.Strings(paths)
	return paths, nil
}

// hcVaultToken is the stored token, or a short-lived one from an AppRole login.
func (l *Lookups) hcVaultToken(ctx context.Context, method, instanceURL string, credentials hcVaultCredentials) (string, error) {
	if method != hcVaultMethodAppRole {
		return credentials.AccessToken, nil
	}
	headers := map[string]string{}
	if credentials.Namespace != "" {
		headers["X-Vault-Namespace"] = credentials.Namespace
	}
	var granted struct {
		Auth struct {
			ClientToken string `json:"client_token"`
		} `json:"auth"`
	}
	err := l.doJSON(ctx, httpCall{
		Method:      http.MethodPost,
		URL:         instanceURL + "/v1/auth/approle/login",
		Headers:     headers,
		Body:        map[string]string{"role_id": credentials.RoleID, "secret_id": credentials.SecretID},
		NoRedirects: true,
	}, &granted)
	if err != nil {
		return "", err
	}
	if granted.Auth.ClientToken == "" {
		return "", errors.New("vault AppRole login returned no token")
	}
	return granted.Auth.ClientToken, nil
}
