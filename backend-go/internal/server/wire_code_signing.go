package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	cshandler "github.com/infisical/api/internal/domain/certificates/codesigning/handler"
	csmodels "github.com/infisical/api/internal/domain/certificates/codesigning/models"
	csservice "github.com/infisical/api/internal/domain/certificates/codesigning/service"
	csstore "github.com/infisical/api/internal/domain/certificates/codesigning/store"
	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	approvalsmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalsstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *cshandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/codesigning",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			conn := pgtx.PoolConn(db)
			svc := csservice.New(ctx, w.Logger, &csservice.Deps{
				Store: csstore.NewPostgres(conn),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) csservice.Stores {
					return csservice.Stores{Signers: csstore.NewPostgres(c)}
				}),
				Approvers: signerApprovers{w: w},
				Approvals: signerApprovals{w: w, policies: approvalsstore.NewPolicyStore(conn)},
				SigningRequests: signerRequests{
					w: w, policies: approvalsstore.NewPolicyStore(conn), requests: approvalsstore.NewRequestStore(conn),
				},
				Keys:  signerCertificateKeys{w: w},
				Cache: w.Infra.KeyStore,
				Permission: signerPermission{
					permission: w.Services.Platform.Permission, grants: accessstore.NewGrantsPostgres(conn), conn: conn,
				},
				Locker: signerLocker{keys: w.Infra.KeyStore, logger: w.Logger},
			})
			Provide(w, "certificates/codesigning", svc)
			handler = cshandler.New(svc, certManagerActiveProject{db}, signerAudit{w.Services.Platform.AuditLog}, signerTelemetry{w: w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/signers", handler.Register)
		},
	})
}

const (
	signerResourceType  = "pki-signer"
	projectAdminRole    = "admin"
	projectNoAccessRole = "no-access"
)

// signerPermission ports project-resource-permission getResourcePermission for signers and the project check
// of the signer list.
// TODO(port): project-resource-permission. Replace with that unit's resolver once it is ported.
type signerPermission struct {
	permission *permission.Service
	grants     accessstore.Grants
	conn       pgtx.Conn
}

func signerHolder(actor *auth.Identity) accessmodels.Actor {
	return accessmodels.Actor{Kind: accessmodels.ActorKind(actor.Actor), ID: actor.ActorID}
}

func (p signerPermission) SignerAccess(ctx context.Context, actor *auth.Identity, projectID string, signerID uuid.UUID) (csmodels.Access, error) {
	now := time.Now()
	holder := signerHolder(actor)
	projectGrants, err := p.grants.FindActorGrants(ctx, holder, accessmodels.ProjectScope(actor.OrgID, projectID))
	if err != nil {
		return csmodels.Access{}, err
	}
	if !projectGrants.HasMembership() {
		orgGrants, err := p.grants.FindActorGrants(ctx, holder, accessmodels.OrgScope(actor.OrgID))
		if err != nil {
			return csmodels.Access{}, err
		}
		if !orgGrants.HasMembership() {
			return csmodels.Access{}, errutil.Forbidden(
				"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
				actor.OrgID, holder.Kind,
			).WithName("PermissionDeniedError")
		}
	}
	access := csmodels.Access{Delegated: actor.AuthMode == auth.AuthModeOAuth}
	for _, grant := range projectGrants.DistinctActiveRoleGrants(nil, now) {
		if grant.IsBuiltIn(projectAdminRole) {
			access.ProjectAdmin = true
		}
	}
	access.ProjectMember = len(projectGrants.DistinctActiveRoleGrants([]string{projectNoAccessRole}, now)) > 0

	signerGrants, err := p.grants.FindActorGrants(ctx, holder,
		accessmodels.ResourceScope(actor.OrgID, projectID, signerResourceType, signerID.String()))
	if err != nil {
		return csmodels.Access{}, err
	}
	access.SignerMember = signerGrants.HasMembership()
	for _, grant := range signerGrants.Active(now) {
		slug, ok := grant.BuiltInSlug()
		access.Grants = append(access.Grants, csmodels.Grant{Slug: slug, Custom: !ok})
	}
	for _, held := range signerGrants.Memberships() {
		membership := csmodels.Membership{ID: held.ID()}
		actorID := held.Actor().ID
		switch held.Actor().Kind {
		case accessmodels.ActorUser:
			membership.UserID = &actorID
		case accessmodels.ActorIdentity:
			membership.IdentityID = &actorID
		case accessmodels.ActorGroup:
			membership.GroupID = &actorID
		}
		for _, role := range held.Roles() {
			rec := role.Record()
			r := csmodels.MembershipRole{Role: rec.Role}
			if rec.CustomRoleSlug != "" {
				slug := rec.CustomRoleSlug
				r.CustomRoleSlug = &slug
			}
			membership.Roles = append(membership.Roles, r)
		}
		access.Memberships = append(access.Memberships, membership)
	}
	return access, nil
}

func (p signerPermission) ProjectSigners(ctx context.Context, actor *auth.Identity, projectID string) ([]uuid.UUID, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	if err := result.Permission.Rules.Assert("read", "code-signers", nil); err != nil {
		return nil, err
	}
	if result.HasRole(projectAdminRole) {
		return nil, nil
	}
	actorColumn, groupTable, groupColumn := `"actorUserId"`, "user_group_membership", `"userId"`
	if actor.Actor == auth.ActorTypeIdentity {
		actorColumn, groupTable, groupColumn = `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	}
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT DISTINCT m."scopeResourceId" FROM memberships m
		WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = @resourceType
			AND m."scopeResourceId" IS NOT NULL
			AND (m.`+actorColumn+` = @actorId OR m."actorGroupId" IN (SELECT "groupId" FROM `+groupTable+` WHERE `+groupColumn+` = @actorId))`,
		pgx.NamedArgs{"projectId": projectID, "resourceType": signerResourceType, "actorId": actor.ActorID})
	if err != nil {
		return nil, errutil.DatabaseErr("Find resource memberships for actor").WithErrf("signerPermission.ProjectSigners(%s): %w", projectID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Find resource memberships for actor").WithErrf("signerPermission.ProjectSigners(%s): %w", projectID, err)
	}
	if ids == nil {
		ids = []uuid.UUID{}
	}
	return ids, nil
}

// signerLocker holds a signer's certificate lock for ten minutes without retrying, as signer-certificate-lock.ts.
type signerLocker struct {
	keys   keystore.KeyStore
	logger *slog.Logger
}

func (l signerLocker) LockSigner(ctx context.Context, signerID uuid.UUID) (func(context.Context), bool, error) {
	lock, err := l.keys.AcquireLock(ctx, []string{keystore.PrefixSignerCertificateLock(signerID.String())},
		10*time.Minute, &keystore.LockSettings{RetryCount: 0})
	if errors.Is(err, keystore.ErrResourceLocked) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, errutil.InternalServer("Failed to lock the signer").WithErrf("signerLocker.LockSigner(%s): %w", signerID, err)
	}
	return func(ctx context.Context) {
		if err := lock.Release(ctx); err != nil {
			l.logger.WarnContext(ctx, "failed to release the signer certificate lock; it expires on its own",
				slog.String("signerId", signerID.String()), slog.Any("error", err))
		}
	}, true, nil
}

type signerAudit struct{ audit *auditlog.Service }

func (a signerAudit) Record(ctx context.Context, actor *auth.Identity, event cshandler.AuditEvent) error {
	var ev auditlog.Event
	id := event.SignerID.String()
	switch event.Type {
	case cshandler.AuditListSigners:
		ev.Type = auditlog.EventTypeGetPkiSigners
		ev.Metadata = auditlog.GetPkiSignersEventMetadata{Count: event.Count, Offset: event.Offset, Limit: event.Limit}
	case cshandler.AuditGetSigner:
		ev.Type = auditlog.EventTypeGetPkiSigner
		ev.Metadata = auditlog.GetPkiSignerEventMetadata{SignerID: id, Name: event.Name}
	case cshandler.AuditUpdateSigner:
		ev.Type = auditlog.EventTypeUpdatePkiSigner
		ev.Metadata = auditlog.UpdatePkiSignerEventMetadata{SignerID: id, Name: event.Name}
	case cshandler.AuditEnableSigner:
		ev.Type = auditlog.EventTypeEnablePkiSigner
		ev.Metadata = auditlog.EnablePkiSignerEventMetadata{SignerID: id, Name: event.Name}
	case cshandler.AuditDisableSigner:
		ev.Type = auditlog.EventTypeDisablePkiSigner
		ev.Metadata = auditlog.DisablePkiSignerEventMetadata{SignerID: id, Name: event.Name}
	case cshandler.AuditListOperations:
		ev.Type = auditlog.EventTypeGetPkiSigningOperations
		ev.Metadata = auditlog.GetPkiSigningOperationsEventMetadata{SignerID: id, SignerName: event.Name, Count: event.Count}
	case cshandler.AuditGetOperation:
		ev.Type = auditlog.EventTypeGetPkiSigningOperation
		ev.Metadata = auditlog.GetPkiSigningOperationEventMetadata{SignerID: id, SignerName: event.Name, OperationID: event.OperationID.String()}
	case cshandler.AuditSign:
		ev.Type = auditlog.EventTypePkiSignerSign
		ev.Metadata = auditlog.PkiSignerSignEventMetadata{SignerID: id, Name: event.Name, SigningAlgorithm: event.SigningAlgorithm}
	case cshandler.AuditGetPublicKey:
		ev.Type = auditlog.EventTypeGetPkiSignerPublicKey
		ev.Metadata = auditlog.GetPkiSignerPublicKeyEventMetadata{SignerID: id, Name: event.Name}
	case cshandler.AuditExportCert:
		ev.Type = auditlog.EventTypeExportPkiSignerCertificate
		ev.Metadata = auditlog.ExportPkiSignerCertificateEventMetadata{SignerID: id, Name: event.Name, SerialNumber: event.SerialNumber}
	case cshandler.AuditAddMember:
		ev.Type = auditlog.EventTypeAddPkiSignerMember
		ev.Metadata = addSignerMemberMetadata(id, event.Member)
	case cshandler.AuditUpdateMember:
		ev.Type = auditlog.EventTypeUpdatePkiSignerMember
		ev.Metadata = auditlog.UpdatePkiSignerMemberEventMetadata{
			SignerID: id, Kind: string(event.Member.Kind), MemberID: event.Member.MemberID.String(), Role: event.Member.Role,
		}
	case cshandler.AuditRemoveMember:
		ev.Type = auditlog.EventTypeRemovePkiSignerMember
		ev.Metadata = auditlog.RemovePkiSignerMemberEventMetadata{
			SignerID: id, Kind: string(event.Member.Kind), MemberID: event.Member.MemberID.String(),
		}
	case cshandler.AuditUpdateApprovalPolicy:
		ev.Type = auditlog.EventTypeUpdatePkiSignerApprovalPolicy
		ev.Metadata = auditlog.UpdatePkiSignerApprovalPolicyEventMetadata{SignerID: id, Name: event.Name, StepCount: event.Count}
	case cshandler.AuditRequestToSign:
		requestID := event.ApprovalRequestID.String()
		ev.Type = auditlog.EventTypePkiSignerRequestToSign
		ev.Metadata = auditlog.PkiSignerRequestToSignEventMetadata{SignerID: id, Name: event.Name, ApprovalRequestID: &requestID}
	case cshandler.AuditPreApprove:
		requestID := event.ApprovalRequestID.String()
		ev.Type = auditlog.EventTypePkiSignerPreApproveSigning
		ev.Metadata = auditlog.PkiSignerPreApproveSigningEventMetadata{
			SignerID: id, Name: event.Name, ApprovalRequestID: &requestID,
			GranteeUserID: event.GranteeUserID, GranteeIdentityID: event.GranteeIdentityID,
		}
	case cshandler.AuditRevokeRequest:
		ev.Type = auditlog.EventTypePkiSignerRevokeRequest
		ev.Metadata = auditlog.PkiSignerRevokeRequestEventMetadata{
			SignerID: id, Name: event.Name, ApprovalRequestID: event.ApprovalRequestID.String(),
		}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("signerAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}

func addSignerMemberMetadata(signerID string, member cshandler.MemberAudit) auditlog.AddPkiSignerMemberEventMetadata {
	role := member.Role
	meta := auditlog.AddPkiSignerMemberEventMetadata{SignerID: signerID, Kind: string(member.Kind), Role: &role}
	memberID := member.MemberID.String()
	switch member.Kind {
	case csmodels.MemberUser:
		meta.Added, meta.UserIDs = member.Added, member.UserIDs
	case csmodels.MemberIdentity:
		meta.IdentityID = &memberID
	case csmodels.MemberGroup:
		meta.GroupID = &memberID
	}
	return meta
}

// signerApprovers drops a signer member from the steps of the signer's approval policy, in the membership
// transaction.
type signerApprovers struct{ w *Wiring }

func (a signerApprovers) RemoveSignerApprover(ctx context.Context, tx *pgtx.Tx, projectID string, signerID uuid.UUID, member csmodels.MemberRef) error {
	scopeType, scopeID, memberID := string(approvalsmodels.PolicyScopeSigner), signerID.String(), member.ID.String()
	filter := approvalsstore.ApproverSubjectFilter{ProjectID: projectID, ScopeType: &scopeType, ScopeID: &scopeID}
	if member.Kind == csmodels.MemberGroup {
		filter.GroupID = &memberID
	} else {
		filter.UserID = &memberID
	}
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals").RemoveApprover(ctx, tx, filter)
}

// signerApprovals reads signer approval policies and requests through the approvals stores and withdraws
// requests through the approvals service.
type signerApprovals struct {
	w        *Wiring
	policies approvalsstore.PolicyStore
}

func (a signerApprovals) ChangeSigningPolicy(ctx context.Context, policyID uuid.UUID, steps []csmodels.ApprovalStep, maxSignings *int, maxWindowDuration *string) error {
	policySteps := make([]approvalsmodels.PolicyStep, 0, len(steps))
	for _, step := range steps {
		ps := approvalsmodels.PolicyStep{Name: step.Name, RequiredApprovals: step.RequiredApprovals, NotifyApprovers: step.NotifyApprovers}
		for _, approver := range step.Approvers {
			ps.Approvers = append(ps.Approvers, approvalsmodels.Approver{Type: approvalsmodels.ApproverType(approver.Type), ID: approver.ID})
		}
		policySteps = append(policySteps, ps)
	}
	constraints, err := json.Marshal(map[string]any{"maxSignings": maxSignings, "maxWindowDuration": maxWindowDuration})
	if err != nil {
		return errutil.InternalServer("Failed to change the approval policy").WithErrf("signerApprovals.ChangeSigningPolicy(%s): %w", policyID, err)
	}
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals").ChangePolicy(ctx, policyID.String(), policySteps, constraints)
}

// signerRequests reads signing approval requests through the approvals stores and opens and withdraws them through
// the approvals service.
type signerRequests struct {
	w        *Wiring
	policies approvalsstore.PolicyStore
	requests approvalsstore.RequestStore
}

func (a signerApprovals) FindSigningPolicy(ctx context.Context, policyID uuid.UUID) (*csmodels.ApprovalPolicy, error) {
	policy, err := a.policies.FindByID(ctx, policyID.String())
	if err != nil || policy == nil {
		return nil, err
	}
	out := &csmodels.ApprovalPolicy{ID: policyID}
	for _, step := range policy.Steps() {
		s := csmodels.ApprovalStep{Name: step.Name, RequiredApprovals: step.RequiredApprovals, NotifyApprovers: step.NotifyApprovers}
		for _, approver := range step.Approvers {
			s.Approvers = append(s.Approvers, csmodels.ApprovalApprover{Type: string(approver.Type), ID: approver.ID})
		}
		out.Steps = append(out.Steps, s)
	}
	var limits struct {
		MaxSignings       *int    `json:"maxSignings"`
		MaxWindowDuration *string `json:"maxWindowDuration"`
	}
	if raw := policy.Constraints(); len(raw) > 0 {
		if err := json.Unmarshal(raw, &limits); err != nil {
			return nil, errutil.InternalServer("Failed to read the approval policy").WithErrf("signerApprovals.FindSigningPolicy(%s): %w", policyID, err)
		}
	}
	out.MaxSignings, out.MaxWindowDuration = limits.MaxSignings, limits.MaxWindowDuration
	return out, nil
}

func (a signerRequests) FindRequestScope(ctx context.Context, requestID uuid.UUID) (*uuid.UUID, bool, error) {
	request, err := a.requests.FindByID(ctx, requestID.String())
	if err != nil || request == nil {
		return nil, false, err
	}
	scopeID := request.ScopeID()
	if scopeID == nil {
		return nil, true, nil
	}
	parsed, err := uuid.Parse(*scopeID)
	if err != nil {
		return nil, true, nil //nolint:nilerr // a scope that is not a signer id matches no signer
	}
	return &parsed, true, nil
}

func (a signerRequests) WithdrawSigningRequest(ctx context.Context, actor *auth.Identity, requestID uuid.UUID) error {
	var revokedBy *string
	if actor.Actor == auth.ActorTypeUser {
		id := actor.ActorID.String()
		revokedBy = &id
	}
	_, err := Resolve[*approvalsservice.Service](a.w, "platform/approvals").
		WithdrawRequest(ctx, actor, string(approvalsmodels.PolicyTypeCertCodeSigning), requestID.String(), revokedBy)
	return err
}

// assertSignerRequestWithdrawable is the approvals withdraw check for signing requests.
func assertSignerRequestWithdrawable(request *approvalsmodels.Request, activeGrants []*approvalsmodels.Grant, now time.Time) error {
	expiries := make([]*time.Time, 0, len(activeGrants))
	for _, grant := range activeGrants {
		if grant.Status() == approvalsmodels.GrantStatusActive {
			expiries = append(expiries, grant.ExpiresAt())
		}
	}
	return csmodels.AssertRequestRevocable(request.ID(), string(request.Status()), expiries, now)
}

type signerTelemetry struct{ w *Wiring }

func (t signerTelemetry) Record(ctx context.Context, actor *auth.Identity, event cshandler.TelemetryEvent, properties map[string]any) {
	distinctID := telemetryservice.DistinctID(actor)
	if actor.Actor == auth.ActorTypeUser && actor.Username != "" {
		distinctID = actor.Username
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.Event(event), DistinctID: distinctID,
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}

// signerCertificateKeys decrypts signer certificate keys and bodies with the project's certificate KMS key.
type signerCertificateKeys struct{ w *Wiring }

func (k signerCertificateKeys) DecryptCertificateData(ctx context.Context, projectID string, cipherText []byte) ([]byte, error) {
	keyID, err := Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).ProjectCertificateKmsKeyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys).Decrypt(ctx, keyID, cipherText)
}
