package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	templatehandler "github.com/infisical/api/internal/domain/pam/accounttemplate/handler"
	templatemodels "github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	templateservice "github.com/infisical/api/internal/domain/pam/accounttemplate/service"
	templatestore "github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// pamProjectType is ProjectType.PAM, the project type every PAM route resolves its project with.
const pamProjectType = permission.ActionProjectType("pam")

func init() {
	var handler *templatehandler.Handler
	RegisterDomain(Domain{
		Name: "pam/accounttemplate",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := templateservice.New(ctx, w.Logger, &templateservice.Deps{
				Store: templatestore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) templateservice.Stores {
					return templateservice.Stores{Templates: templatestore.NewPostgres(c)}
				}),
				Projects:    pamAccountProjects{db: db},
				Membership:  pamAccountMembership{permission: w.Services.Platform.Permission},
				Limits:      pamAccountLimits{w: w},
				Attachments: pamAccountAttachments{w: w},
				Policies:    pamAccountPolicies{},
			})
			handler = templatehandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/account-templates", handler.Register)
		},
	})
}

// pamAccountProjects resolves the org's PAM project as the injectPamProjectId hook does.
// TODO(port): pam-core owns the resolver, including bootstrapping a project for an org that has none.
type pamAccountProjects struct{ db pg.DB }

func (p pamAccountProjects) PamProjectID(ctx context.Context, actor *auth.Identity) (string, error) {
	var id string
	err := p.db.Replica().QueryRow(ctx, `
		SELECT id FROM projects WHERE "orgId" = @orgId AND type = 'pam' AND "deleteAfter" IS NULL
		ORDER BY "createdAt" DESC LIMIT 1`, pgx.NamedArgs{"orgId": actor.OrgID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotImplemented("Bootstrapping the PAM project is not supported in this version")
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to resolve PAM project").WithErrf("pamAccountProjects.PamProjectID: %w", err)
	}
	return id, nil
}

// pamAccountMembership is verifyProductMembership: PAM product roles are the project's admin/member roles.
// TODO(port): pam-core owns the PAM permission service.
type pamAccountMembership struct{ permission *permission.Service }

func (m pamAccountMembership) result(ctx context.Context, actor *auth.Identity, projectID string) (*permission.GetProjectPermissionResult, error) {
	return m.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID, ActionProjectType: pamProjectType,
	})
}

func (m pamAccountMembership) AssertMember(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, err := m.result(ctx, actor, projectID)
	return err
}

func (m pamAccountMembership) IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	r, err := m.result(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return r.HasRole("admin"), nil
}

type pamAccountLimits struct{ w *Wiring }

func (l pamAccountLimits) Resources(ctx context.Context, orgID uuid.UUID) limits.Limits {
	license := Resolve[*licenseservice.Service](l.w, licenseServiceName)
	return limits.ForPlan(true, envResourceLimits{license.GetResourceLimits(ctx, orgID.String())})
}

// pamAccountAttachments ports validateGatewayAttachment and the recording checks of pam-validators.ts.
type pamAccountAttachments struct{ w *Wiring }

func (a pamAccountAttachments) ValidateGateway(ctx context.Context, actor *auth.Identity, gatewayID, gatewayPoolID, previousGatewayID *uuid.UUID) error {
	orgID := actor.OrgID.String()
	if gatewayID != nil {
		gw, err := Resolve[*gatewayservice.ReadService](a.w, gatewayReadServiceName).FindGateway(ctx, gatewayID.String(), orgID)
		if err != nil {
			return err
		}
		if gw == nil {
			return errutil.NotFound("Gateway not found in your organization")
		}
		previous := ""
		if previousGatewayID != nil {
			previous = previousGatewayID.String()
		}
		// With no token review mode this is exactly the AttachGateways check plus the pool requirement.
		if err := Resolve[*gatewayservice.AttachService](a.w, GatewayAttachServiceName).AssertKubernetesProxyAttachable(
			ctx, actor, gatewayservice.KubernetesProxy{GatewayID: gatewayID.String()}, previous); err != nil {
			return err
		}
	}
	if gatewayPoolID != nil {
		return Resolve[*gatewayservice.AttachService](a.w, GatewayAttachServiceName).ResolveAttachableGatewayFromPool(ctx, actor, gatewayPoolID.String(), orgID)
	}
	return nil
}

// ValidateRecordingConnection needs the org app connection Connect check, owned by app-connections.
// TODO(port): app-connections.
func (a pamAccountAttachments) ValidateRecordingConnection(_ context.Context, _ *auth.Identity, connectionID *uuid.UUID) error {
	if connectionID == nil {
		return nil
	}
	return errutil.NotImplemented("Recording connections on PAM templates are not supported in this version")
}

// ValidateRecordingStorage only supports database storage; external storage needs the S3/Azure probe.
// TODO(port): pam-sessions owns recording storage.
func (a pamAccountAttachments) ValidateRecordingStorage(_ context.Context, _ *auth.Identity, _ *uuid.UUID, settings json.RawMessage) (*string, error) {
	if templatemodels.ParseSettings(settings).RecordingStorageBackend.External() {
		return nil, errutil.NotImplemented("External session recording storage is not supported in this version")
	}
	return nil, nil
}

// pamAccountPolicies ports validatePolicyValues and defaultTemplatePolicies (pam-policies.ts).
// TODO(port): pam-core owns the policy registry; structured policy values (command blocking, output masking)
// are checked for their JSON type only, and device posture needs pam-device-posture connections.
type pamAccountPolicies struct{}

type pamPolicy struct {
	key       string
	appliesTo []accounttype.Type // nil means every type
	check     func(t accounttype.Type, raw json.RawMessage) []string
}

func boolPolicy(_ accounttype.Type, raw json.RawMessage) []string {
	if s := string(raw); s != "true" && s != "false" {
		return []string{"Expected boolean, received " + jsonKind(raw)}
	}
	return nil
}

func intPolicy(lo, awsLo, hi int) func(accounttype.Type, json.RawMessage) []string {
	return func(t accounttype.Type, raw json.RawMessage) []string {
		var f float64
		if json.Unmarshal(raw, &f) != nil {
			return []string{"Expected number, received " + jsonKind(raw)}
		}
		floor := lo
		if t == accounttype.AwsIam && awsLo > 0 {
			floor = awsLo
		}
		switch {
		case f != float64(int(f)):
			return []string{"Expected integer, received float"}
		case f < float64(floor):
			return []string{fmt.Sprintf("Number must be greater than or equal to %d", floor)}
		case f > float64(hi):
			return []string{fmt.Sprintf("Number must be less than or equal to %d", hi)}
		}
		return nil
	}
}

func objectPolicy(_ accounttype.Type, raw json.RawMessage) []string {
	if k := jsonKind(raw); k != "object" {
		return []string{"Expected object, received " + k}
	}
	return nil
}

func jsonKind(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	switch {
	case s == "null":
		return "null"
	case strings.HasPrefix(s, "{"):
		return "object"
	case strings.HasPrefix(s, "["):
		return "array"
	case strings.HasPrefix(s, `"`):
		return "string"
	case s == "true" || s == "false":
		return "boolean"
	}
	return "number"
}

var pamPolicyRegistry = []pamPolicy{
	{key: "requires-approval", check: boolPolicy},
	{key: "allow-auto-approval", check: boolPolicy},
	{key: "allow-break-glass", check: boolPolicy},
	{key: "max-access-duration", check: intPolicy(60, 900, 604_800)},
	{key: "require-mfa", check: boolPolicy},
	{key: "require-reason", check: boolPolicy},
	{key: "device-posture", check: objectPolicy},
	{key: "max-session-duration", check: intPolicy(60, 900, 86_400)},
	{key: "command-blocking", appliesTo: []accounttype.Type{accounttype.SSH, accounttype.Snowflake, accounttype.ClickHouse}, check: objectPolicy},
	{key: "output-masking", appliesTo: []accounttype.Type{accounttype.SSH, accounttype.Postgres, accounttype.Snowflake, accounttype.MongoDB}, check: objectPolicy},
	{key: "max-rows-returned", appliesTo: []accounttype.Type{accounttype.Postgres, accounttype.Snowflake, accounttype.MongoDB}, check: intPolicy(1, 0, 1_000_000)},
}

func (p pamPolicy) appliesToType(t accounttype.Type) bool {
	if p.appliesTo == nil {
		return true
	}
	for _, a := range p.appliesTo {
		if a == t {
			return true
		}
	}
	return false
}

func (pamAccountPolicies) Defaults(t accounttype.Type) json.RawMessage {
	if !t.MasksOutputByDefault() {
		return nil
	}
	return json.RawMessage(`{"output-masking":{"presets":["account-credentials"],"patterns":""}}`)
}

func (pamAccountPolicies) Validate(_ context.Context, _ *auth.Identity, t accounttype.Type, policies, previous json.RawMessage) (json.RawMessage, error) {
	if len(policies) == 0 {
		return nil, nil
	}
	var values map[string]json.RawMessage
	if err := json.Unmarshal(policies, &values); err != nil {
		return nil, errutil.Invalid("Expected object, received "+jsonKind(policies), "policies")
	}
	var valid []string
	for _, def := range pamPolicyRegistry {
		if def.appliesToType(t) {
			valid = append(valid, def.key)
		}
	}
	validList := strings.Join(valid, ", ")
	// JSON object order is not kept by Go maps, so walk the keys in the order they were sent.
	for _, key := range objectKeys(policies) {
		var def *pamPolicy
		for i := range pamPolicyRegistry {
			if pamPolicyRegistry[i].key == key {
				def = &pamPolicyRegistry[i]
			}
		}
		if def == nil {
			return nil, errutil.BadRequest("Unknown PAM policy '%s'. Valid policies for %s: %s", key, t, validList)
		}
		if !def.appliesToType(t) {
			return nil, errutil.BadRequest("Policy '%s' does not apply to account type '%s'. Valid policies for %s: %s", key, t, t, validList)
		}
		if reasons := def.check(t, values[key]); len(reasons) > 0 {
			return nil, errutil.BadRequest("Invalid configuration for policy '%s': %s", key, strings.Join(reasons, "; "))
		}
	}
	if devicePosturePolicyChanged(values, previous) {
		return nil, errutil.NotImplemented("Device posture policies are not supported in this version")
	}
	return policies, nil
}

func devicePosturePolicyChanged(values map[string]json.RawMessage, previous json.RawMessage) bool {
	next, ok := values["device-posture"]
	if !ok || string(next) == "null" {
		return false
	}
	var old map[string]json.RawMessage
	if err := json.Unmarshal(previous, &old); err != nil {
		return true
	}
	return string(old["device-posture"]) != string(next)
}

func objectKeys(raw json.RawMessage) []string {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	if _, err := dec.Token(); err != nil {
		return nil
	}
	var keys []string
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return keys
		}
		key, ok := tok.(string)
		if !ok {
			return keys
		}
		keys = append(keys, key)
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return keys
		}
	}
	return keys
}
