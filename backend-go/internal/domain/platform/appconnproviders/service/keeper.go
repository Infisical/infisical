package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const keeperRequestTimeout = 30 * time.Second

var keeperUIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type keeperCredentials struct {
	APIKey      string `json:"apiKey"`
	InstanceURL string `json:"instanceUrl"`
}

type KeeperSharedFolder struct {
	UID  string
	Name string
}

// keeperCommandError is a command Keeper Commander refused or that never reached it.
type keeperCommandError struct{ message string }

func (e *keeperCommandError) Error() string { return e.message }

type keeperResponse struct {
	Status  string `json:"status"`
	Error   any    `json:"error"`
	Message any    `json:"message"`
}

func (r keeperResponse) reason() string {
	for _, value := range []any{r.Error, r.Message} {
		if text, ok := value.(string); ok && strings.TrimSpace(text) != "" {
			return strings.TrimSpace(text)
		}
	}
	return ""
}

// ListKeeperSharedFolders lists the shared folders Commander can address, by name.
func (l *Lookups) ListKeeperSharedFolders(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]KeeperSharedFolder, error) {
	var credentials keeperCredentials
	if _, err := l.connect(ctx, actor, models.AppKeeper, connectionID, &credentials); err != nil {
		return nil, err
	}
	folders, err := l.keeperSharedFolders(ctx, credentials)
	if err != nil {
		var refused *keeperCommandError
		if errors.As(err, &refused) {
			return nil, errutil.BadRequest("Unable to list Keeper shared folders: %s", refused.message)
		}
		return nil, upstreamFailure("Keeper", err)
	}
	return folders, nil
}

func (l *Lookups) keeperSharedFolders(ctx context.Context, credentials keeperCredentials) ([]KeeperSharedFolder, error) {
	if err := l.keeperCommand(ctx, credentials, "sync-down", nil); err != nil {
		return nil, err
	}
	var data json.RawMessage
	if err := l.keeperCommand(ctx, credentials, "list-sf --format=json", &data); err != nil {
		return nil, err
	}
	var rows []struct {
		UID  any    `json:"shared_folder_uid"`
		Name string `json:"name"`
	}
	// Anything but a list reads as no shared folders.
	if json.Unmarshal(data, &rows) != nil {
		return []KeeperSharedFolder{}, nil
	}
	folders := make([]KeeperSharedFolder, 0, len(rows))
	for _, row := range rows {
		uid, ok := row.UID.(string)
		if !ok || !keeperUIDPattern.MatchString(uid) || strings.HasPrefix(uid, "-") {
			continue
		}
		name := row.Name
		if name == "" {
			name = uid
		}
		folders = append(folders, KeeperSharedFolder{UID: uid, Name: name})
	}
	sort.SliceStable(folders, func(i, j int) bool { return folders[i].Name < folders[j].Name })
	return folders, nil
}

// keeperCommand runs one Commander command and stores its data in out when out is set.
func (l *Lookups) keeperCommand(ctx context.Context, credentials keeperCredentials, command string, out *json.RawMessage) error {
	commandName, _, _ := strings.Cut(command, " ")
	ctx, cancel := context.WithTimeout(ctx, keeperRequestTimeout)
	defer cancel()

	var response struct {
		keeperResponse
		Data json.RawMessage `json:"data"`
	}
	err := l.doJSON(ctx, httpCall{
		Method:  http.MethodPost,
		URL:     trimTrailingSlash(credentials.InstanceURL) + "/api/v1/executecommand",
		Headers: map[string]string{"api-key": credentials.APIKey, "Accept": "application/json"},
		Body:    map[string]string{"command": command},
	}, &response)
	if err != nil {
		var failed *statusError
		if !errors.As(err, &failed) {
			return &keeperCommandError{"Could not reach Keeper Commander. Verify the instance URL points to a running Commander Service Mode instance."}
		}
		var body keeperResponse
		_ = json.Unmarshal(failed.Body, &body)
		if reason := body.reason(); reason != "" {
			return &keeperCommandError{fmt.Sprintf("Keeper Commander failed to run '%s' (%d status): %s", commandName, failed.Status, reason)}
		}
		return &keeperCommandError{fmt.Sprintf("Keeper Commander returned %d status when running '%s'.", failed.Status, commandName)}
	}
	if response.Status != "success" {
		if reason := response.reason(); reason != "" {
			return &keeperCommandError{fmt.Sprintf("Keeper Commander failed to run '%s': %s", commandName, reason)}
		}
		return &keeperCommandError{fmt.Sprintf("Keeper Commander did not accept the '%s' command. Verify the API key is allowed to run it.", commandName)}
	}
	if out != nil {
		*out = response.Data
	}
	return nil
}
