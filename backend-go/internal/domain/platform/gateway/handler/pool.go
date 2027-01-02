package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// PoolHandler serves /api/v1/gateway-pools (gateway-pool-router.ts).
type PoolHandler struct {
	svc   *service.PoolService
	audit AuditLog
}

func NewPoolHandler(svc *service.PoolService, auditLog AuditLog) *PoolHandler {
	return &PoolHandler{svc: svc, audit: auditLog}
}

type poolRes struct {
	ID        string    `json:"id"`
	OrgID     string    `json:"orgId"`
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func toPoolRes(pool *models.Pool) poolRes {
	rec := pool.Record()
	return poolRes{ID: rec.ID, OrgID: rec.OrgID, Name: rec.Name, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt}
}

type poolListItemRes struct {
	poolRes
	MemberCount             int      `json:"memberCount"`
	HealthyMemberCount      int      `json:"healthyMemberCount"`
	MemberGatewayIDs        []string `json:"memberGatewayIds"`
	ConnectedResourcesCount int      `json:"connectedResourcesCount"`
}

type poolMemberRes struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	RelayID         *string    `json:"relayId"`
	Heartbeat       *time.Time `json:"heartbeat"`
	HeartbeatTTL    *int       `json:"heartbeatTTL"`
	DirectAddress   *string    `json:"directAddress"`
	DirectHeartbeat *time.Time `json:"directHeartbeat"`
}

type poolWithMembersRes struct {
	poolRes
	Gateways []poolMemberRes `json:"gateways"`
}

type poolMembershipRes struct {
	ID            string    `json:"id"`
	GatewayPoolID string    `json:"gatewayPoolId"`
	GatewayID     string    `json:"gatewayId"`
	CreatedAt     time.Time `json:"createdAt"`
}

func toPoolMembershipRes(m *models.PoolMembership) *poolMembershipRes {
	return &poolMembershipRes{ID: m.ID, GatewayPoolID: m.GatewayPoolID, GatewayID: m.GatewayID, CreatedAt: m.CreatedAt}
}

type connectedKubernetesAuthRes struct {
	ID           string  `json:"id"`
	IdentityID   string  `json:"identityId"`
	IdentityName *string `json:"identityName"`
}

type connectedPkiDiscoveryConfigRes struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	ProjectID   string  `json:"projectId"`
	ProjectName *string `json:"projectName"`
}

type connectedAppConnectionRes struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	App         string  `json:"app"`
	ProjectID   *string `json:"projectId"`
	ProjectName *string `json:"projectName"`
}

type poolDynamicSecretRes struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Type            string `json:"type"`
	FolderID        string `json:"folderId"`
	ProjectID       string `json:"projectId"`
	ProjectName     string `json:"projectName"`
	EnvironmentSlug string `json:"environmentSlug"`
}

type connectedIacProjectRes struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type poolConnectedResourcesRes struct {
	KubernetesAuths     []connectedKubernetesAuthRes     `json:"kubernetesAuths"`
	PkiDiscoveryConfigs []connectedPkiDiscoveryConfigRes `json:"pkiDiscoveryConfigs"`
	AppConnections      []connectedAppConnectionRes      `json:"appConnections"`
	DynamicSecrets      []poolDynamicSecretRes           `json:"dynamicSecrets"`
	IacProjects         []connectedIacProjectRes         `json:"iacProjects"`
}

func toPoolConnectedResourcesRes(in *models.PoolConnectedResources) *poolConnectedResourcesRes {
	res := &poolConnectedResourcesRes{
		KubernetesAuths:     make([]connectedKubernetesAuthRes, len(in.KubernetesAuths)),
		PkiDiscoveryConfigs: make([]connectedPkiDiscoveryConfigRes, len(in.PkiDiscoveryConfigs)),
		AppConnections:      make([]connectedAppConnectionRes, len(in.AppConnections)),
		DynamicSecrets:      make([]poolDynamicSecretRes, len(in.DynamicSecrets)),
		IacProjects:         make([]connectedIacProjectRes, len(in.IacProjects)),
	}
	for i, item := range in.KubernetesAuths {
		res.KubernetesAuths[i] = connectedKubernetesAuthRes(item)
	}
	for i, item := range in.PkiDiscoveryConfigs {
		res.PkiDiscoveryConfigs[i] = connectedPkiDiscoveryConfigRes(item)
	}
	for i, item := range in.AppConnections {
		res.AppConnections[i] = connectedAppConnectionRes(item)
	}
	for i, item := range in.DynamicSecrets {
		res.DynamicSecrets[i] = poolDynamicSecretRes(item)
	}
	for i, item := range in.IacProjects {
		res.IacProjects[i] = connectedIacProjectRes(item)
	}
	return res
}

func toPoolMemberRes(members []store.PoolMember) []poolMemberRes {
	res := make([]poolMemberRes, len(members))
	for i, member := range members {
		res[i] = poolMemberRes(member)
	}
	return res
}

type poolIDReq struct {
	PoolID string `path:"poolId" validate:"uuid"`
}

type createPoolReq struct {
	Body struct {
		Name *string `json:"name" doc:"Name for the gateway pool"`
	}
}

type updatePoolReq struct {
	PoolID string `path:"poolId" validate:"uuid"`
	Body   struct {
		Name *string `json:"name" doc:"New name for the pool"`
	}
}

type addPoolMemberReq struct {
	PoolID string `path:"poolId" validate:"uuid"`
	Body   struct {
		GatewayID string `json:"gatewayId" validate:"required,uuid" doc:"ID of the gateway to add to the pool"`
	}
}

type removePoolMemberReq struct {
	PoolID    string `path:"poolId" validate:"uuid"`
	GatewayID string `path:"gatewayId" validate:"uuid"`
}

var (
	poolWriteAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	poolReadAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

func (h *PoolHandler) Register(r *route.Router) {
	route.Register(r, route.Route[createPoolReq, poolRes]{
		Method:      http.MethodPost,
		Path:        "/",
		OperationID: "createGatewayPool",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        poolWriteAuth,
		Handler:     h.create,
	})
	route.Register(r, route.Route[route.Empty, []poolListItemRes]{
		Method:      http.MethodGet,
		Path:        "/",
		OperationID: "listGatewayPools",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        poolReadAuth,
		Handler:     h.list,
	})
	route.Register(r, route.Route[poolIDReq, poolWithMembersRes]{
		Method:      http.MethodGet,
		Path:        "/{poolId}",
		OperationID: "getGatewayPoolById",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        poolReadAuth,
		Handler:     h.get,
	})
	route.Register(r, route.Route[updatePoolReq, poolRes]{
		Method:      http.MethodPatch,
		Path:        "/{poolId}",
		OperationID: "updateGatewayPool",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        poolWriteAuth,
		Handler:     h.update,
	})
	route.Register(r, route.Route[poolIDReq, poolRes]{
		Method:      http.MethodDelete,
		Path:        "/{poolId}",
		OperationID: "deleteGatewayPool",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        poolWriteAuth,
		Handler:     h.delete,
	})
	route.Register(r, route.Route[addPoolMemberReq, poolMembershipRes]{
		Method:      http.MethodPost,
		Path:        "/{poolId}/memberships",
		OperationID: "addGatewayToPool",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        poolWriteAuth,
		Handler:     h.addMember,
	})
	route.Register(r, route.Route[removePoolMemberReq, poolMembershipRes]{
		Method:      http.MethodDelete,
		Path:        "/{poolId}/memberships/{gatewayId}",
		OperationID: "removeGatewayFromPool",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        poolWriteAuth,
		Handler:     h.removeMember,
	})
	route.Register(r, route.Route[poolIDReq, poolConnectedResourcesRes]{
		Method:      http.MethodGet,
		Path:        "/{poolId}/resources",
		OperationID: "getGatewayPoolConnectedResources",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        poolReadAuth,
		Handler:     h.connectedResources,
	})
}

func (h *PoolHandler) record(ctx context.Context, actor *auth.Identity, eventType audit.EventType, metadata any) {
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: eventType, Metadata: metadata}})
}

func (h *PoolHandler) create(ctx context.Context, req *createPoolReq) (*poolRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := errutil.Issues(slugIssues("name", req.Body.Name, 32)...); err != nil {
		return nil, err
	}
	name := *req.Body.Name
	pool, err := h.svc.Create(ctx, actor, name)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, audit.EventTypeGatewayPoolCreate, audit.GatewayPoolCreateEventMetadata{PoolID: pool.ID(), Name: pool.Name()})
	res := toPoolRes(pool)
	return &res, nil
}

func (h *PoolHandler) list(ctx context.Context, _ *route.Empty) (*[]poolListItemRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	pools, err := h.svc.List(ctx, actor)
	if err != nil {
		return nil, err
	}
	res := make([]poolListItemRes, len(pools))
	for i, pool := range pools {
		memberIDs := pool.MemberGatewayIDs
		if memberIDs == nil {
			memberIDs = []string{}
		}
		res[i] = poolListItemRes{
			poolRes:                 toPoolRes(pool.Pool),
			MemberCount:             pool.MemberCount,
			HealthyMemberCount:      pool.HealthyMemberCount,
			MemberGatewayIDs:        memberIDs,
			ConnectedResourcesCount: pool.ConnectedResourcesCount,
		}
	}
	return &res, nil
}

func (h *PoolHandler) get(ctx context.Context, req *poolIDReq) (*poolWithMembersRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	pool, err := h.svc.Get(ctx, actor, req.PoolID)
	if err != nil {
		return nil, err
	}
	return &poolWithMembersRes{poolRes: toPoolRes(pool.Pool), Gateways: toPoolMemberRes(pool.Gateways)}, nil
}

func (h *PoolHandler) update(ctx context.Context, req *updatePoolReq) (*poolRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var name *string
	if req.Body.Name != nil {
		slug, err := slugName(*req.Body.Name)
		if err != nil {
			return nil, err
		}
		name = &slug
	}
	pool, err := h.svc.Rename(ctx, actor, req.PoolID, name)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, audit.EventTypeGatewayPoolUpdate, audit.GatewayPoolUpdateEventMetadata{PoolID: pool.ID(), Name: pool.Name()})
	res := toPoolRes(pool)
	return &res, nil
}

func (h *PoolHandler) delete(ctx context.Context, req *poolIDReq) (*poolRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	pool, err := h.svc.Delete(ctx, actor, req.PoolID)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, audit.EventTypeGatewayPoolDelete, audit.GatewayPoolDeleteEventMetadata{PoolID: pool.ID(), Name: pool.Name()})
	res := toPoolRes(pool)
	return &res, nil
}

func (h *PoolHandler) addMember(ctx context.Context, req *addPoolMemberReq) (*poolMembershipRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	change, err := h.svc.AddGateway(ctx, actor, req.PoolID, req.Body.GatewayID)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, audit.EventTypeGatewayPoolAddMember, audit.GatewayPoolAddMemberEventMetadata{
		PoolID: req.PoolID, PoolName: change.PoolName, GatewayID: req.Body.GatewayID, GatewayName: change.GatewayName,
	})
	return toPoolMembershipRes(change.Membership), nil
}

func (h *PoolHandler) removeMember(ctx context.Context, req *removePoolMemberReq) (*poolMembershipRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	change, err := h.svc.RemoveGateway(ctx, actor, req.PoolID, req.GatewayID)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, audit.EventTypeGatewayPoolRemoveMember, audit.GatewayPoolRemoveMemberEventMetadata{
		PoolID: req.PoolID, PoolName: change.PoolName, GatewayID: req.GatewayID, GatewayName: change.GatewayName,
	})
	return toPoolMembershipRes(change.Membership), nil
}

func (h *PoolHandler) connectedResources(ctx context.Context, req *poolIDReq) (*poolConnectedResourcesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	resources, err := h.svc.ConnectedResources(ctx, actor, req.PoolID)
	if err != nil {
		return nil, err
	}
	return toPoolConnectedResourcesRes(resources), nil
}
