package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	streamservice "github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"io"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pamsessionhandler "github.com/infisical/api/internal/domain/pam/pamsession/handler"
	pamsessionmodels "github.com/infisical/api/internal/domain/pam/pamsession/models"
	pamsessionservice "github.com/infisical/api/internal/domain/pam/pamsession/service"
	pamsessionstore "github.com/infisical/api/internal/domain/pam/pamsession/store"
	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	streamstore "github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	onetimetokenmodels "github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	onetimetokenservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/eventbus"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/kms"
)

// PamSessionServiceName resolves to *pamsessionservice.Service.
const PamSessionServiceName = "pam/pamsession"

func init() {
	var handler *pamsessionhandler.Handler
	RegisterDomain(Domain{
		Name: PamSessionServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			deps := &pamsessionservice.Deps{
				Store:            pamsessionstore.NewPostgres(conn),
				Projects:         pamSessionProjects{orgPamProjects{db: w.Infra.DB}},
				Permission:       pamSessionPermission{permission: w.Services.Platform.Permission, grants: accessstore.NewGrantsPostgres(conn), conn: conn},
				Accounts:         pamSessionAccounts{conn: conn},
				AccountSecrets:   pamAccountSecrets{conn: conn, keys: pamRecordingKeys{kms: w.Services.Platform.KMS}},
				GatewayDirectory: pamGatewayDirectory{conn: conn},
				Connector:        pamGatewayConnector{w: w},
				Limits:           pamLaunchLimits{w: w},
				Actors:           pamActorProfiles{conn: conn},
				Tickets:          pamWebAccessTickets{w: w},
				Keys:             pamRecordingKeys{kms: w.Services.Platform.KMS},
				Events:           pamSessionEvents{w: w},
				Gateways:         pamSessionGateways{w: w},
				Users:            pamSessionUsers{conn: conn},
				Telemetry:        pamSessionTelemetry{w: w, conn: conn},
				Audit:            w.Services.Platform.AuditLog,

				Chunks:           pamsessionstore.NewChunkPostgres(conn),
				RecordingConfigs: pamRecordingConfigs{conn: conn},
				Counter:          w.Infra.KeyStore,
			}
			if w.Infra.Queue != nil {
				deps.Queue = w.Infra.Queue
				deps.ActivityExportEnabled = w.Infra.Config.AuditLogStreamsEnabled && !w.Infra.Config.DisableAuditLogGeneration
				deps.ActivityStreams = pamActivityStreams{events: streamservice.NewEvents(&streamservice.EventsDeps{
					Streams:  streamstore.NewPostgres(conn),
					Tx:       pgtx.NewRunner(w.Infra.DB, streamstore.NewDeliveryPostgres),
					Projects: streamProjectTypes{conn: conn},
					Flush:    newStreamFlushQueue(w),
				})}
				deps.ActivityQueue = pamActivityQueue{queue: w.Infra.Queue}
			}
			svc := pamsessionservice.New(ctx, w.Logger, deps)
			if w.Infra.Queue != nil && !w.Infra.Config.IsSecondaryInstance {
				if err := w.Infra.Queue.StartWorker(queue.QueuePamSessionExpiration, svc.HandleExpirationJob, queue.WorkerOptions{}); err != nil {
					return err
				}
				// Each job holds a whole chunk in memory while it decrypts and parses it.
				if err := w.Infra.Queue.StartWorker(queue.QueuePamSessionActivityExport, func(ctx context.Context, job *queue.Job) error {
					var export pamsessionservice.ActivityExportJob
					if err := job.Decode(&export); err != nil {
						return err
					}
					return svc.ExportChunkActivity(ctx, export, job.AttemptsMade+1 >= pamActivityExportAttempts)
				}, queue.WorkerOptions{Concurrency: 2}); err != nil {
					return err
				}
			}
			Provide(w, PamSessionServiceName, svc)
			handler = pamsessionhandler.New(svc, w.Services.Platform.AuditLog, svc, pamWebAccessTickets{w: w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/sessions", handler.Register)
			w.Router.Route("/api/v1/pam/accounts", handler.RegisterWebAccess)
		},
	})
}

// TODO(port): pam-core. Replace with its project resolver, which also creates the project on first use.
type pamSessionProjects struct{ projects orgPamProjects }

func (p pamSessionProjects) PamProjectID(ctx context.Context, orgID uuid.UUID) (string, error) {
	id, err := p.projects.FindNewestPamProjectID(ctx, orgID)
	if err != nil {
		return "", err
	}
	if id == nil {
		return "", errutil.NotImplemented("Creating the organization's PAM project is not available yet")
	}
	return *id, nil
}

// pamResourceRoleActions is what each folder and account role allows (pam-roles.ts).
// TODO(port): pam-core. Read the role tables from its models.
var pamResourceRoleActions = map[string][]pamsessionservice.Action{
	"admin": {
		"read-folder", "edit-folder", "delete-folder", "read-accounts", "create-accounts", "edit-accounts",
		"delete-accounts", "launch-sessions", "view-sessions", "terminate-sessions", "view-credentials",
		"approve-requests", "revoke-grants", "manage-policies", "manage-rotation", "manage-members", "view-audit-logs",
	},
	"operator":  {"read-folder", "read-accounts", "launch-sessions", "view-credentials"},
	"connector": {"read-folder", "read-accounts", "launch-sessions"},
	"auditor":   {"read-folder", "read-accounts", "view-sessions", "view-audit-logs"},
}

func pamRoleAllows(slug string, action pamsessionservice.Action) bool {
	for _, allowed := range pamResourceRoleActions[slug] {
		if allowed == action {
			return true
		}
	}
	return false
}

// TODO(port): pam-core. Replace with its PAM permission service.
type pamSessionPermission struct {
	permission *permission.Service
	grants     accessstore.Grants
	conn       pgtx.Conn
}

func (p pamSessionPermission) projectPermission(ctx context.Context, actor *auth.Identity, projectID string) (*permission.GetProjectPermissionResult, error) {
	return p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
}

func (p pamSessionPermission) ProductMembership(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	result, err := p.projectPermission(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return result.HasRole("admin"), nil
}

func (p pamSessionPermission) ResourcesAllowing(ctx context.Context, actor *auth.Identity, projectID string, action pamsessionservice.Action) ([]uuid.UUID, []uuid.UUID, error) {
	var roles []string
	for slug := range pamResourceRoleActions {
		if pamRoleAllows(slug, action) {
			roles = append(roles, slug)
		}
	}
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT DISTINCT m."scopeResourceType", m."scopeResourceId"
		FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m.scope = 'resource' AND m."scopeProjectId" = @project AND m."isActive"
			AND m."scopeResourceType" IN ('pam-folder', 'pam-account')
			AND r.role = ANY(@roles::text[]) AND r."customRoleId" IS NULL
			AND (NOT r."isTemporary" OR (r."temporaryAccessStartTime" <= now() AND r."temporaryAccessEndTime" > now()))
			AND (
				(@kind = 'user' AND (m."actorUserId" = @actor OR m."actorGroupId" IN
					(SELECT "groupId" FROM user_group_membership WHERE "userId" = @actor)))
				OR (@kind = 'identity' AND (m."actorIdentityId" = @actor OR m."actorGroupId" IN
					(SELECT "groupId" FROM identity_group_membership WHERE "identityId" = @actor))))`,
		pgx.NamedArgs{"project": projectID, "roles": roles, "kind": string(actor.Actor), "actor": actor.ActorID})
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to load PAM resource memberships").WithErr(err)
	}
	type resource struct {
		Type string `db:"scopeResourceType"`
		ID   string `db:"scopeResourceId"`
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[resource])
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to load PAM resource memberships").WithErr(err)
	}
	var folders, accounts []uuid.UUID
	for _, r := range found {
		id, err := uuid.Parse(r.ID)
		if err != nil {
			continue
		}
		if r.Type == "pam-folder" {
			folders = append(folders, id)
		} else {
			accounts = append(accounts, id)
		}
	}
	return folders, accounts, nil
}

// AssertAccountAccess counts the actor's folder and account roles together. The product admin is
// not refused without a role but gets nothing from it; anyone else without one is refused.
func (p pamSessionPermission) AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action pamsessionservice.Action) error {
	if actor.AuthMode == auth.AuthModeOAuth {
		return errutil.NotImplemented("PAM resource permissions for OAuth are not available yet")
	}
	project, err := p.projectPermission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	isAdmin := project.HasRole("admin")
	holder := accessmodels.Actor{Kind: accessmodels.ActorKind(actor.Actor), ID: actor.ActorID}
	var grants accessmodels.ActorGrants
	if folderID != nil {
		folderGrants, err := p.grants.FindActorGrants(ctx, holder, accessmodels.ResourceScope(actor.OrgID, projectID, "pam-folder", folderID.String()))
		if err != nil {
			return err
		}
		grants = grants.Merge(folderGrants)
	}
	accountGrants, err := p.grants.FindActorGrants(ctx, holder, accessmodels.ResourceScope(actor.OrgID, projectID, "pam-account", accountID.String()))
	if err != nil {
		return err
	}
	grants = grants.Merge(accountGrants)
	if !grants.HasMembership() && !isAdmin {
		return errutil.Forbidden("You are not a member of this pam-account.").WithName("PermissionDenied")
	}
	allowed := false
	holdsAccount := false
	now := time.Now()
	for _, membership := range grants.Memberships() {
		if membership.Scope().ResourceID == accountID.String() {
			holdsAccount = true
		}
		for _, role := range membership.ActiveRoles(now) {
			slug := role.EffectiveSlug()
			if _, ok := pamResourceRoleActions[slug]; !ok || role.IsCustom() {
				return errutil.NotFound("PAM role '%s' not found", slug).WithName("PamRoleInvalid")
			}
			if pamRoleAllows(slug, action) {
				allowed = true
			}
		}
	}
	if allowed {
		return nil
	}
	if folderID != nil && !isAdmin && grants.HasMembership() && !holdsAccount {
		return errutil.Forbidden("You are not a member of this pam-account.").WithName("PermissionDenied")
	}
	return errutil.PermissionDenied(string(action), "pam-resource", []any{})
}

// TODO(port): pam-accounts. Replace with its account reads.
type pamSessionAccounts struct{ conn pgtx.Conn }

func (a pamSessionAccounts) FindFolder(ctx context.Context, accountID uuid.UUID) (*uuid.UUID, bool, error) {
	var folderID *uuid.UUID
	err := a.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "folderId" FROM pam_accounts WHERE id = $1`, accountID).Scan(&folderID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, errutil.DatabaseErr("Failed to load PAM account").WithErrf("pamSessionAccounts.FindFolder(account=%s): %w", accountID, err)
	}
	return folderID, true, nil
}

// TODO(port): pam-accounts. Replace with its template settings; external storage also needs the
// app-connections unit to reveal the recording connection.
type pamRecordingConfigs struct{ conn pgtx.Conn }

func (c pamRecordingConfigs) Resolve(ctx context.Context, accountID uuid.UUID) (*pamsessionservice.RecordingConfig, error) {
	var settings []byte
	err := c.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT t.settings FROM pam_accounts a JOIN pam_account_templates t ON t.id = a."templateId" WHERE a.id = $1`, accountID).Scan(&settings)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM account template").WithErrf("pamRecordingConfigs.Resolve(account=%s): %w", accountID, err)
	}
	if settings == nil || string(settings) == "null" {
		return nil, nil
	}
	var parsed struct {
		RecordingStorageBackend *string `json:"recordingStorageBackend"`
	}
	if err := json.Unmarshal(settings, &parsed); err != nil {
		return nil, nil
	}
	backend := pamsessionmodels.StoragePostgres
	if parsed.RecordingStorageBackend != nil {
		backend = pamsessionmodels.StorageBackend(*parsed.RecordingStorageBackend)
	}
	switch backend {
	case pamsessionmodels.StoragePostgres:
		return &pamsessionservice.RecordingConfig{Backend: backend}, nil
	case pamsessionmodels.StorageAWSS3, pamsessionmodels.StorageAzureBlob:
		return nil, errutil.NotImplemented("Recording sessions to %s is not available yet", backend.DisplayName())
	default:
		return nil, nil
	}
}

const pamActivityExportAttempts = 5

type pamActivityQueue struct{ queue queue.Producer }

func (q pamActivityQueue) QueueActivityExport(ctx context.Context, job pamsessionservice.ActivityExportJob) error {
	return q.queue.Enqueue(ctx, queue.QueuePamSessionActivityExport, queue.JobPamSessionActivityExport, job, queue.JobOptions{
		JobID:    fmt.Sprintf("pam-session-activity-%s-%d", job.SessionID, job.ChunkIndex),
		Attempts: pamActivityExportAttempts,
		Backoff:  &queue.Backoff{Type: queue.BackoffExponential, Delay: 10 * time.Second},
	})
}

type pamActivityStreams struct{ events *streamservice.Events }

func (a pamActivityStreams) ListActivityTargets(ctx context.Context, orgID uuid.UUID) ([]pamsessionservice.ActivityTarget, error) {
	targets, err := a.events.ListActivityTargets(ctx, orgID)
	if err != nil {
		return nil, err
	}
	out := make([]pamsessionservice.ActivityTarget, 0, len(targets))
	for _, t := range targets {
		out = append(out, pamsessionservice.ActivityTarget{StreamID: t.StreamID, OrgID: t.OrgID, Provider: t.Provider, IncludeOutput: t.IncludeOutput})
	}
	return out, nil
}

func (a pamActivityStreams) EnqueueActivity(ctx context.Context, events []pamsessionservice.ActivityStreamEvent) error {
	rows := make([]streamservice.EventRow, 0, len(events))
	for _, e := range events {
		payload, err := json.Marshal(e.Payload)
		if err != nil {
			return err
		}
		rows = append(rows, streamservice.EventRow{
			FlushJob: streamservice.FlushJob{StreamID: e.Target.StreamID, OrgID: e.Target.OrgID, Provider: e.Target.Provider},
			EventID:  e.EventID, Payload: payload,
		})
	}
	return a.events.EnqueueStreamEvents(ctx, rows)
}

// TODO(port): pam-accounts. Decrypting account credentials, gateway connection details, policy rules
// and cloud credential minting belong to the accounts unit.
// TODO(port): pam-accounts. Replace with its account detail reader once that unit is on the base branch.
type pamAccountSecrets struct {
	conn pgtx.Conn
	keys pamRecordingKeys
}

const pamAccountDetailSelect = `
	SELECT a.id, a.name, a."projectId", a."folderId", f.name, t.type,
		COALESCE(a."recordingConnectionId", t."recordingConnectionId"), a."settingsOverrides",
		COALESCE(a."gatewayId", t."gatewayId"), COALESCE(a."gatewayPoolId", t."gatewayPoolId"),
		t.policies, t.settings, a."encryptedConnectionDetails", a."encryptedCredentials", a."encryptedInternalMetadata"
	FROM pam_accounts a
	JOIN pam_account_templates t ON t.id = a."templateId"
	LEFT JOIN pam_folders f ON f.id = a."folderId"`

func (a pamAccountSecrets) FindByID(ctx context.Context, accountID uuid.UUID) (*pamsessionservice.Account, error) {
	return a.find(ctx, pamAccountDetailSelect+` WHERE a.id = $1`, accountID)
}

func (a pamAccountSecrets) FindByPath(ctx context.Context, projectID, folderName, accountName string) (*pamsessionservice.Account, bool, error) {
	var folderID uuid.UUID
	err := a.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT id FROM pam_folders WHERE "projectId" = $1 AND name = $2 LIMIT 1`, projectID, folderName).Scan(&folderID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, errutil.DatabaseErr("Failed to load PAM folder").WithErrf("pamAccountSecrets.FindByPath(project=%s): %w", projectID, err)
	}
	account, err := a.find(ctx, pamAccountDetailSelect+` WHERE a."folderId" = $1 AND a.name = $2 LIMIT 1`, folderID, accountName)
	return account, true, err
}

func (a pamAccountSecrets) find(ctx context.Context, query string, args ...any) (*pamsessionservice.Account, error) {
	var (
		account                           pamsessionservice.Account
		projectID                         *string
		policies, settings, overrides     []byte
		connection, credentials, internal []byte
	)
	err := a.conn.Reader(pgtx.Replica).QueryRow(ctx, query, args...).Scan(
		&account.ID, &account.Name, &projectID, &account.FolderID, &account.FolderName, &account.AccountType,
		&account.RecordingConnectionID, &overrides,
		&account.GatewayID, &account.GatewayPoolID, &policies, &settings, &connection, &credentials, &internal)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM account").WithErrf("pamAccountSecrets.find: %w", err)
	}
	if projectID != nil {
		account.ProjectID = *projectID
	}
	if account.TemplatePolicies, err = jsonObject(policies); err != nil {
		return nil, errutil.InternalServer("Failed to read account template").WithErrf("pamAccountSecrets.find(account=%s): %w", account.ID, err)
	}
	if account.TemplateSettings, err = jsonObject(settings); err != nil {
		return nil, errutil.InternalServer("Failed to read account template").WithErrf("pamAccountSecrets.find(account=%s): %w", account.ID, err)
	}
	if account.SettingsOverrides, err = jsonObject(overrides); err != nil {
		return nil, errutil.InternalServer("Failed to read account settings").WithErrf("pamAccountSecrets.find(account=%s): %w", account.ID, err)
	}
	if account.ConnectionDetails, err = a.decrypt(ctx, account.ProjectID, connection); err != nil {
		return nil, err
	}
	if account.Credentials, err = a.decrypt(ctx, account.ProjectID, credentials); err != nil {
		return nil, err
	}
	if len(internal) > 0 {
		if account.InternalMetadata, err = a.decrypt(ctx, account.ProjectID, internal); err != nil {
			return nil, err
		}
	}
	return &account, nil
}

func (a pamAccountSecrets) decrypt(ctx context.Context, projectID string, blob []byte) (map[string]any, error) {
	plaintext, err := a.keys.Decrypt(ctx, projectID, blob)
	if err != nil {
		return nil, err
	}
	out, err := jsonObject(plaintext)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read account details").WithErrf("pamAccountSecrets.decrypt(project=%s): %w", projectID, err)
	}
	return out, nil
}

// jsonObject decodes a JSON object, treating an absent or null value as empty.
func jsonObject(raw []byte) (map[string]any, error) {
	out := map[string]any{}
	if len(raw) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

// TODO(port): gateway. Replace with the gateway read service's lookup.
type pamGatewayDirectory struct{ conn pgtx.Conn }

func (g pamGatewayDirectory) FindGateway(ctx context.Context, gatewayID uuid.UUID) (*pamsessionservice.GatewayStatus, error) {
	var (
		status                     pamsessionservice.GatewayStatus
		relayID                    *uuid.UUID
		directAddress              *string
		heartbeat, directHeartbeat *time.Time
		capabilities               []byte
	)
	err := g.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "orgId", name, "relayId", "directAddress", heartbeat, "directHeartbeat", capabilities
		FROM gateways_v2 WHERE id = $1`, gatewayID).Scan(&status.OrgID, &status.Name, &relayID, &directAddress, &heartbeat, &directHeartbeat, &capabilities)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load gateway").WithErrf("pamGatewayDirectory.FindGateway(gateway=%s): %w", gatewayID, err)
	}
	hasCapabilities := len(capabilities) > 0 && string(capabilities) != "null"
	status.NeverConnected = relayID == nil && directAddress == nil && heartbeat == nil && directHeartbeat == nil && !hasCapabilities
	if hasCapabilities {
		if err := json.Unmarshal(capabilities, &status.Capabilities); err != nil {
			status.Capabilities = nil
		}
	}
	return &status, nil
}

type pamRecordingKeys struct{ kms *kms.Service }

func (k pamRecordingKeys) Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error) {
	pair, err := k.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plaintext)
}

func (k pamRecordingKeys) Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error) {
	pair, err := k.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(ciphertext)
}

type pamSessionEvents struct{ w *Wiring }

// SessionTerminated is not awaited, so a stalled Redis cannot delay the cancellation that follows.
func (e pamSessionEvents) SessionTerminated(ctx context.Context, sessionID uuid.UUID) {
	bus := Resolve[*eventbus.Bus](e.w, ProvidedEventBus)
	ctx = context.WithoutCancel(ctx)
	go func() {
		if err := bus.Publish(ctx, eventbus.PamSessionTerminated, map[string]string{"sessionId": sessionID.String()}); err != nil {
			e.w.Logger.ErrorContext(ctx, "Failed to publish PAM session termination", "sessionId", sessionID, "error", err)
		}
	}()
}

// pamCancellationFlushTimeout bounds how long the cancellation tunnel waits for the gateway to close it.
const pamCancellationFlushTimeout = 5 * time.Second

type pamSessionGateways struct{ w *Wiring }

// CancelSession opens a tunnel with the cancellation ALPN; the connection itself is the signal.
func (g pamSessionGateways) CancelSession(ctx context.Context, in pamsessionservice.CancelInput) {
	connections := Resolve[*gatewayservice.ConnectionService](g.w, GatewayConnectionServiceName)
	tunnels := Resolve[*tunnel.Client](g.w, GatewayTunnelClientName)
	logger := g.w.Logger.With("sessionId", in.SessionID, "gatewayId", in.GatewayID)
	actorID := ""
	if in.Actor.Kind != "" {
		actorID = in.Actor.ID.String()
	}
	ctx = context.WithoutCancel(ctx)
	go func() {
		details, err := connections.PAMConnectionDetails(ctx, gatewayservice.PAMTarget{
			GatewayID: in.GatewayID.String(), SessionID: in.SessionID.String(), AccountType: in.AccountType,
			Host: "0.0.0.0", Port: 0, ClientSupportsDirect: true,
			Actor: gatewayservice.PAMActor{Type: string(in.Actor.Kind), ID: actorID, Name: in.ActorEmail},
		})
		if err != nil || details == nil {
			logger.ErrorContext(ctx, "Failed to get gateway connection details for PAM session termination", "error", err)
			return
		}
		conn, err := tunnels.Dial(ctx, details.Target(), tunnel.Options{Protocol: tunnel.ProtocolPAMSessionCancellation})
		if err != nil {
			logger.ErrorContext(ctx, "PAM session termination signal failed (best-effort)", "error", err)
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(pamCancellationFlushTimeout))
		_, _ = io.Copy(io.Discard, conn)
	}()
}

type pamGatewayConnector struct{ w *Wiring }

func (g pamGatewayConnector) Connect(ctx context.Context, in pamsessionservice.ConnectInput) (*pamsessionservice.GatewayConnection, error) {
	connections := Resolve[*gatewayservice.ConnectionService](g.w, GatewayConnectionServiceName)
	details, err := connections.PAMConnectionDetails(ctx, gatewayservice.PAMTarget{
		GatewayID: in.GatewayID.String(), SessionID: in.SessionID.String(), AccountType: in.AccountType,
		Duration: in.Duration, Host: in.Host, Port: in.Port, ClientSupportsDirect: in.ClientSupportsDirect,
		Actor: gatewayservice.PAMActor{Type: string(in.Actor.Kind), ID: in.Actor.ID.String(), Name: in.ActorName},
	})
	if err != nil {
		return nil, err
	}
	if details == nil {
		return nil, nil
	}
	out := &pamsessionservice.GatewayConnection{
		GatewayID: details.GatewayID, DirectAddress: details.DirectAddress, RelayHost: details.RelayHost,
		GatewayClientCertificate:      details.Gateway.ClientCertificate,
		GatewayClientPrivateKey:       details.Gateway.ClientPrivateKey,
		GatewayServerCertificateChain: details.Gateway.ServerCertificateChain,
	}
	if r := details.Relay; r != nil {
		out.RelayClientCertificate, out.RelayClientPrivateKey, out.RelayServerCertificateChain = r.ClientCertificate, r.ClientPrivateKey, r.ServerCertificateChain
	}
	return out, nil
}

type pamLaunchLimits struct{ w *Wiring }

func (l pamLaunchLimits) PamLaunchLimits(ctx context.Context, orgID uuid.UUID) (pamsessionservice.LaunchLimitValues, error) {
	limits := Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
	return pamsessionservice.LaunchLimitValues{
		CLISessionsPerUser:     limits.Max(licensemodels.ResourcePamCliSessionsPerUser),
		LivePostgresRecordings: limits.Max(licensemodels.ResourcePamActivePostgresRecordingSessionsPerOrg),
		PostgresRecordingGB:    limits.Max(licensemodels.ResourcePamPostgresRecordingStorageGbPerOrg),
	}, nil
}

// TODO(port): user-accounts. Replace with its user and identity reads.
type pamActorProfiles struct{ conn pgtx.Conn }

func (p pamActorProfiles) Describe(ctx context.Context, actor *auth.Identity) (string, string, error) {
	if actor.Actor == auth.ActorTypeIdentity {
		var name string
		err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT name FROM identities WHERE id = $1`, actor.ActorID).Scan(&name)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", "", errutil.DatabaseErr("Failed to load identity").WithErrf("pamActorProfiles.Describe(identity=%s): %w", actor.ActorID, err)
		}
		return "", name, nil
	}
	var email, first, last *string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT email, "firstName", "lastName" FROM users WHERE id = $1`, actor.ActorID).Scan(&email, &first, &last)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", "", errutil.DatabaseErr("Failed to load user").WithErrf("pamActorProfiles.Describe(user=%s): %w", actor.ActorID, err)
	}
	deref := func(s *string) string {
		if s == nil {
			return ""
		}
		return *s
	}
	return deref(email), strings.TrimSpace(deref(first) + " " + deref(last)), nil
}

// TODO(port): user-accounts. Replace with its user reads.
type pamSessionUsers struct{ conn pgtx.Conn }

func (u pamSessionUsers) Email(ctx context.Context, userID uuid.UUID) (string, error) {
	var email *string
	err := u.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, userID).Scan(&email)
	if err != nil && err != pgx.ErrNoRows {
		return "", errutil.DatabaseErr("Failed to load user").WithErrf("pamSessionUsers.Email(user=%s): %w", userID, err)
	}
	if email == nil {
		return "", nil
	}
	return *email, nil
}

type pamWebAccessTickets struct{ w *Wiring }

func (t pamWebAccessTickets) IssueWebAccessTicket(ctx context.Context, userID uuid.UUID, payload string) (string, error) {
	tokens := Resolve[*onetimetokenservice.Service](t.w, OneTimeTokenServiceName)
	return tokens.Issue(ctx, onetimetokenservice.IssueInput{Type: onetimetokenmodels.TokenTypePamWsTicket, UserID: userID.String(), Payload: &payload})
}

func (t pamWebAccessTickets) Consume(ctx context.Context, userID, code string) ([]byte, error) {
	tokens := Resolve[*onetimetokenservice.Service](t.w, OneTimeTokenServiceName)
	token, err := tokens.Consume(ctx, onetimetokenmodels.Key{Type: onetimetokenmodels.TokenTypePamWsTicket, UserID: userID}, code)
	if err != nil || token == nil || token.Record().Payload == nil {
		return nil, err
	}
	return []byte(*token.Record().Payload), nil
}

// pamSessionTelemetry reports the "PAM Session Ended" event under the session project's org.
type pamSessionTelemetry struct {
	w    *Wiring
	conn pgtx.Conn
}

func (t pamSessionTelemetry) SessionEnded(ctx context.Context, session *pamsessionmodels.Session, reason pamsessionservice.EndReason) {
	rec := session.Record()
	var orgID uuid.UUID
	if err := t.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = $1`, rec.ProjectID).Scan(&orgID); err != nil {
		if err != pgx.ErrNoRows {
			t.w.Logger.ErrorContext(ctx, "Failed to report PAM session ended telemetry", "error", err)
		}
		return
	}
	distinctID, err := t.distinctID(ctx, rec)
	if err != nil {
		t.w.Logger.ErrorContext(ctx, "Failed to report PAM session ended telemetry", "error", err)
		return
	}
	properties := map[string]any{
		"accountType":  rec.AccountType,
		"orgId":        orgID.String(),
		"endReason":    string(reason),
		"accessMethod": string(pamsessionmodels.AccessMethodCLI),
	}
	if rec.AccessMethod != nil {
		properties["accessMethod"] = *rec.AccessMethod
	}
	// Unstarted sessions have no meaningful length, so they report none.
	if rec.StartedAt != nil {
		end := time.Now()
		if rec.EndedAt != nil {
			end = *rec.EndedAt
		}
		properties["durationMs"] = max(0, end.Sub(*rec.StartedAt).Milliseconds())
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventPamSessionEnded, DistinctID: distinctID, OrganizationID: orgID.String(), Properties: properties,
	})
}

// distinctID is the launching user's username, else the session's email or identity name.
func (t pamSessionTelemetry) distinctID(ctx context.Context, rec pamsessionmodels.Record) (string, error) {
	if rec.UserID != nil {
		var username *string
		err := t.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT username FROM users WHERE id = $1`, *rec.UserID).Scan(&username)
		if err != nil && err != pgx.ErrNoRows {
			return "", err
		}
		if username != nil && *username != "" {
			return *username, nil
		}
	}
	for _, candidate := range []string{rec.ActorEmail, rec.ActorName} {
		if candidate != "" {
			return candidate, nil
		}
	}
	return "unknown", nil
}
