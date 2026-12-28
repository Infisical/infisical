package github

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

// InstallationToken is what one token can access. The slice index distinguishes two
// sessions with identical scope without exposing the token in the control plane.
type InstallationToken struct {
	RepositoryIDs []int64           `json:"repositoryIds"`
	Permissions   map[string]string `json:"permissions"`
	Revoked       bool              `json:"revoked"`
	ExpiresAt     time.Time         `json:"expiresAt"`
}

func (a *Account) personalOwner() map[string]any {
	return map[string]any{"login": a.Login, "type": "User", "id": 1}
}

func personalPermissions() map[string]string {
	return map[string]string{"contents": "write", "metadata": "read"}
}

func (a *Account) installation(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.PersonalApp || !a.Installed {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"account": a.personalOwner(), "suspended_at": nil, "repository_selection": "selected", "permissions": personalPermissions(),
	})
}

// An omitted scope defaults to the whole installation, as on GitHub.
func (a *Account) issuePersonalToken(w http.ResponseWriter, credential string, ids []int64, permissions map[string]string) {
	allowed := personalPermissions()
	if permissions == nil {
		permissions = allowed
	}
	for name, level := range permissions {
		if allowed[name] != level && !(allowed[name] == "write" && level == "read") {
			writeErr(w, http.StatusUnprocessableEntity, "Permission not granted to installation")
			return
		}
	}
	permissions["metadata"] = "read"
	names := a.sortedRepos(false)
	repositories := make([]map[string]any, 0)
	selected := make([]int64, 0)
	for _, name := range names {
		id := RepositoryID(name)
		if ids != nil && !slices.Contains(ids, id) {
			continue
		}
		selected = append(selected, id)
		repo := repositoryJSON(name)
		repo["owner"] = a.personalOwner()
		repositories = append(repositories, repo)
	}
	if ids != nil && (len(ids) == 0 || len(ids) != len(selected)) {
		writeErr(w, http.StatusUnprocessableEntity, "Repository not accessible to the installation")
		return
	}
	token := InstallationToken{RepositoryIDs: selected, Permissions: permissions, ExpiresAt: time.Now().Add(time.Hour).UTC().Truncate(time.Second)}
	key := installationTokenPrefix + credential + ":" + strconv.Itoa(len(a.InstallationTokens))
	a.InstallationTokens = append(a.InstallationTokens, token)
	a.events.Publish(InstallationTokenIssued{token})
	writeJSON(w, http.StatusCreated, map[string]any{
		"token": key, "expires_at": token.ExpiresAt, "permissions": permissions, "repository_selection": "selected", "repositories": repositories,
	})
}

func (a *Account) liveToken(r *http.Request) *InstallationToken {
	_, index, _ := strings.Cut(bearer(r), ":")
	id, err := strconv.Atoi(index)
	if err != nil || id < 0 || id >= len(a.InstallationTokens) {
		return nil
	}
	token := &a.InstallationTokens[id]
	if token.Revoked || !time.Now().Before(token.ExpiresAt) {
		return nil
	}
	return token
}

func (a *Account) revokeInstallationToken(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	token := a.liveToken(r)
	if token == nil {
		writeErr(w, http.StatusUnauthorized, "Bad credentials")
		return
	}
	token.Revoked = true
	a.events.Publish(InstallationTokenRevoked{*token})
	w.WriteHeader(http.StatusNoContent)
}
