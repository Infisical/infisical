// Package railway syncs secrets to the variables of a Railway environment, optionally scoped to a service,
// and redeploys that service so it picks them up.
//
// Spec: backend/src/services/secret-sync/railway.
package railway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

func init() {
	provider.Register(provider.Definition{
		Destination:                provider.Railway,
		Connection:                 "railway",
		CanImportSecrets:           true,
		CanRemoveSecretsOnDeletion: true,
		ParseConfig:                parseConfig,
		Impl:                       destination{},
	})
}

const apiURL = "https://backboard.railway.app/graphql/v2"

// systemPrefix marks variables Railway injects itself; they are never imported or deleted.
const systemPrefix = "RAILWAY_"

// Deployments in these states have no build snapshot, and Railway refuses to redeploy them.
var nonRedeployable = map[string]bool{
	"BUILDING": true, "DEPLOYING": true, "QUEUED": true, "INITIALIZING": true, "WAITING": true,
	"NEEDS_APPROVAL": true, "SKIPPED": true, "FAILED": true, "REMOVED": true, "REMOVING": true,
}

type config struct {
	ProjectID       string  `json:"projectId"`
	ProjectName     string  `json:"projectName"`
	EnvironmentID   string  `json:"environmentId"`
	EnvironmentName string  `json:"environmentName"`
	ServiceID       *string `json:"serviceId,omitempty"`
	ServiceName     *string `json:"serviceName,omitempty"`
}

func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	r := provider.NewConfigReader(raw)
	c := config{
		ProjectID:       strings.TrimSpace(r.String("projectId", "")),
		ProjectName:     strings.TrimSpace(r.String("projectName", "")),
		EnvironmentID:   strings.TrimSpace(r.String("environmentId", "")),
		EnvironmentName: strings.TrimSpace(r.String("environmentName", "")),
	}
	var serviceID, serviceName string
	if r.Decode("serviceId", "string", &serviceID) {
		c.ServiceID = &serviceID
	}
	if r.Decode("serviceName", "string", &serviceName) {
		c.ServiceName = &serviceName
	}
	if err := r.Err(); err != nil {
		return nil, err
	}
	if c.ProjectID == "" {
		r.Custom("Railway project ID required", "projectId")
	}
	if c.EnvironmentID == "" {
		r.Custom("Railway environment ID required", "environmentId")
	}
	return r.Result(c)
}

type client struct {
	http   *http.Client
	header http.Header
	config config
}

var rateLimitWait = func(d time.Duration) time.Duration { return d }

func open(deps *provider.Deps, s *provider.Sync) (*client, error) {
	var cfg config
	if err := json.Unmarshal(s.DestinationConfig, &cfg); err != nil {
		return nil, &provider.Error{Permanent: true, Message: "Invalid Railway sync destination config", Err: err}
	}
	var creds struct {
		APIToken string `json:"apiToken"`
	}
	_ = json.Unmarshal(s.Connection.Credentials, &creds)
	header := http.Header{}
	switch s.Connection.Method {
	case "account-token", "team-token":
		header.Set("Authorization", creds.APIToken)
	case "project-token":
		header.Set("Project-Access-Token", creds.APIToken)
	default:
		return nil, errors.New("Unsupported Railway connection method")
	}
	return &client{http: deps.HTTPClient, header: header, config: cfg}, nil
}

// serviceID is the optional service scope; an empty id means the whole environment, as in TS.
func (c *client) serviceID() any {
	if c.config.ServiceID == nil || *c.config.ServiceID == "" {
		return nil
	}
	return *c.config.ServiceID
}

// send posts a GraphQL operation. Railway reports failures in the errors array with a 200; the first one is
// the error. A rate-limited answer is retried (up to four times) once the limit resets.
func (c *client) send(ctx context.Context, query string, variables map[string]any, out any) error {
	for attempt := 0; ; attempt++ {
		var res struct {
			Data   json.RawMessage `json:"data"`
			Errors []struct {
				Message string `json:"message"`
			} `json:"errors"`
		}
		resp, err := provider.Do(ctx, c.http, provider.Request{
			Method: http.MethodPost, URL: apiURL, Header: c.header,
			Body: map[string]any{"query": query, "variables": variables},
		}, &res)
		if err != nil {
			return err
		}
		if len(res.Errors) > 0 {
			return errors.New(res.Errors[0].Message)
		}
		remaining, convErr := strconv.Atoi(resp.Header.Get("X-RateLimit-Remaining"))
		limited := resp.Header.Get("Retry-After") != "" || (convErr == nil && remaining == 0)
		if limited && attempt <= 3 {
			var wait time.Duration
			if reset, err := time.Parse(time.RFC3339, resp.Header.Get("X-RateLimit-Reset")); err == nil {
				wait = max(0, time.Until(reset))
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(rateLimitWait(wait)):
			}
			continue
		}
		if out == nil || len(res.Data) == 0 || string(res.Data) == "null" {
			return nil
		}
		return json.Unmarshal(res.Data, out)
	}
}

func (c *client) variables(ctx context.Context) (map[string]*string, error) {
	var res struct {
		Variables map[string]*string `json:"variables"`
	}
	err := c.send(ctx, `query variables($projectId: String!, $environmentId: String!, $serviceId: String, $unrendered: Boolean) { variables( projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId, unrendered: $unrendered ) }`,
		map[string]any{"projectId": c.config.ProjectID, "environmentId": c.config.EnvironmentID, "serviceId": c.serviceID(), "unrendered": true}, &res)
	if err != nil {
		return nil, err
	}
	if res.Variables == nil {
		return nil, errors.New("Failed to get railway variables - empty response")
	}
	return res.Variables, nil
}

func (c *client) deleteVariable(ctx context.Context, name string) error {
	input := map[string]any{"projectId": c.config.ProjectID, "environmentId": c.config.EnvironmentID, "name": name}
	if id := c.serviceID(); id != nil {
		input["serviceId"] = id
	}
	return c.send(ctx, `mutation variableDelete($input: VariableDeleteInput!) { variableDelete(input: $input) }`, map[string]any{"input": input}, nil)
}

func (c *client) upsert(ctx context.Context, values map[string]string) (bool, error) {
	input := map[string]any{
		"projectId": c.config.ProjectID, "environmentId": c.config.EnvironmentID,
		"skipDeploys": true, "variables": values, "replace": false,
	}
	if id := c.serviceID(); id != nil {
		input["serviceId"] = id
	}
	var res map[string]any
	err := c.send(ctx, `mutation variableCollectionUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`, map[string]any{"input": input}, &res)
	return res != nil, err
}

func (c *client) redeploy(ctx context.Context, serviceID string) error {
	var res struct {
		Deployments struct {
			Edges []struct {
				Node struct {
					ID     string `json:"id"`
					Status string `json:"status"`
				} `json:"node"`
			} `json:"edges"`
		} `json:"deployments"`
	}
	err := c.send(ctx, `query deployments($input: DeploymentListInput!, $first: Int) { deployments(first: $first, input: $input) { edges { node { id status } } } }`,
		map[string]any{"input": map[string]any{"serviceId": serviceID, "environmentId": c.config.EnvironmentID}, "first": 10}, &res)
	if err != nil {
		return err
	}
	for _, edge := range res.Deployments.Edges {
		if nonRedeployable[edge.Node.Status] {
			continue
		}
		return c.send(ctx, `mutation deploymentRedeploy($deploymentId: String!) { deploymentRedeploy(id: $deploymentId) { id } }`,
			map[string]any{"deploymentId": edge.Node.ID}, nil)
	}
	// The service has never deployed successfully; the variables are stored, so there is nothing to redeploy.
	return nil
}

// sealed variables come back as null: Railway never reveals them, so they are neither imported nor deleted.
func sealed(value *string) bool { return value == nil }

type destination struct{}

func (destination) Get(ctx context.Context, deps *provider.Deps, s *provider.Sync) (provider.SecretMap, error) {
	c, err := open(deps, s)
	if err != nil {
		return nil, &provider.Error{Message: "Failed to import secrets from Railway", Err: err}
	}
	vars, err := c.variables(ctx)
	if err != nil {
		return nil, &provider.Error{Message: "Failed to import secrets from Railway", Err: err}
	}
	out := provider.SecretMap{}
	for key, value := range vars {
		if strings.HasPrefix(key, systemPrefix) || !provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) || sealed(value) {
			continue
		}
		out[key] = provider.SecretEntry{Value: *value}
	}
	return out, nil
}

// Sync upserts with replace=false and deletes drift key by key: a replace=true upsert would wipe sealed
// variables, which cannot be read back and resubmitted.
func (destination) Sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	if err := sync(ctx, deps, s, secrets); err != nil {
		var syncErr *provider.Error
		if errors.As(err, &syncErr) {
			return err
		}
		return &provider.Error{Message: "Failed to sync secrets to Railway", Err: err}
	}
	return nil
}

func sync(ctx context.Context, deps *provider.Deps, s *provider.Sync, secrets provider.SecretMap) error {
	c, err := open(deps, s)
	if err != nil {
		return err
	}
	values := make(map[string]string, len(secrets))
	for key, entry := range secrets {
		values[key] = entry.Value
	}
	upserted, err := c.upsert(ctx, values)
	if err != nil {
		return err
	}
	if !upserted {
		return &provider.Error{Message: "Failed to upsert secrets to Railway"}
	}
	if !s.Options.DisableSecretDeletion {
		existing, err := c.variables(ctx)
		if err != nil {
			return err
		}
		for _, key := range sortedNames(existing) {
			_, keep := secrets[key]
			if keep || sealed(existing[key]) || strings.HasPrefix(key, systemPrefix) || !provider.MatchesSchema(key, s.Environment, s.Options.KeySchema) {
				continue
			}
			if err := c.deleteVariable(ctx, key); err != nil {
				return err
			}
		}
	}
	if c.config.ServiceID == nil || *c.config.ServiceID == "" {
		return nil
	}
	return c.redeploy(ctx, *c.config.ServiceID)
}

func (destination) Remove(ctx context.Context, deps *provider.Deps, s *provider.Sync, payload provider.Payload) error {
	secrets, err := payload.Flatten(false)
	if err != nil {
		return err
	}
	c, err := open(deps, s)
	if err != nil {
		return &provider.Error{Message: "Failed to remove secrets from Railway", Err: err}
	}
	existing, err := c.variables(ctx)
	if err != nil {
		return &provider.Error{Message: "Failed to remove secrets from Railway", Err: err}
	}
	for _, key := range sortedNames(existing) {
		if _, synced := secrets[key]; !synced || sealed(existing[key]) {
			continue
		}
		if err := c.deleteVariable(ctx, key); err != nil {
			return &provider.Error{Message: "Failed to remove secrets from Railway", Err: err}
		}
	}
	return nil
}

func sortedNames(vars map[string]*string) []string {
	names := make([]string, 0, len(vars))
	for name := range vars {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}
