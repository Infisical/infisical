// Package handler declares the PKI sync routes, mounted at /api/v1/cert-manager/syncs and at the deprecated
// /api/v1/pki/syncs, which registers the same routes without operation IDs. Each destination adds its own routes
// under /<destination>.
package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditList             AuditEventType = "get-pki-syncs"
	AuditGet              AuditEventType = "get-pki-sync"
	AuditListCertificates AuditEventType = "get-pki-sync-certificates"
	AuditDelete           AuditEventType = "delete-pki-sync"
)

type AuditEvent struct {
	Type            AuditEventType
	ProjectID       string
	SyncID          string
	Name            string
	Destination     string
	CertificateIDs  []string
	ApplicationID   *uuid.UUID
	ApplicationName *string
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc      *service.Service
	projects ActiveProject
	audit    AuditLog
	fips     bool
}

func New(svc *service.Service, projects ActiveProject, audit AuditLog, fips bool) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit, fips: fips}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

// activeProject runs on every route because the TS plugin resolves the Certificate Manager project, and
// rejects an invalid one, before any handler runs.
func (h *Handler) activeProject(ctx context.Context, explicit *string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	projectID, err := h.projects.Resolve(ctx, actor, named, fromCookie)
	return actor, projectID, err
}

var (
	tags        = []string{"PKI Syncs"}
	allModes    = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	noOAuthMode = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	userModes   = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
)

// RegisterCertManager mounts under /api/v1/cert-manager/syncs.
func (h *Handler) RegisterCertManager(r *route.Router) { h.register(r, true) }

// RegisterDeprecated mounts under /api/v1/pki/syncs.
func (h *Handler) RegisterDeprecated(r *route.Router) { h.register(r, false) }

type operationIDs bool

func (o operationIDs) id(name string) string {
	if !o {
		return ""
	}
	return name
}

func parseSyncID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.NotFound("Could not find PKI Sync with ID %q", raw)
	}
	return id, nil
}

type optionsRes struct {
	PkiSyncOptions []option `json:"pkiSyncOptions"`
}

type listReq struct {
	ProjectID     *string `query:"projectId" hidden:"true"`
	CertificateID *string `query:"certificateId" validate:"omitempty,uuid"`
	ApplicationID *string `query:"applicationId" validate:"omitempty,uuid"`
}

type destinationListReq struct {
	ProjectID *string `query:"projectId" hidden:"true"`
}

type listRes struct {
	PkiSyncs []pkiSync `json:"pkiSyncs"`
}

type syncIDReq struct {
	PkiSyncID string `path:"pkiSyncId"`
}

type certificatesReq struct {
	PkiSyncID string `path:"pkiSyncId" validate:"uuid"`
	Offset    int    `query:"offset" default:"0" validate:"min=0"`
	Limit     int    `query:"limit" default:"20" validate:"min=1,max=100"`
}

type certificatesRes struct {
	Certificates []certificate `json:"certificates"`
	TotalCount   int           `json:"totalCount"`
}

func notImplemented(what string) error {
	return errutil.NotImplemented("%s is not available yet.", what)
}

func (h *Handler) register(r *route.Router, withIDs operationIDs) {
	route.Register(r, route.Route[route.Empty, optionsRes]{
		Method: http.MethodGet, Path: "/options", OperationID: withIDs.id("listPkiSyncOptions"), Tags: tags,
		Description: "List the available PKI Sync Options.", RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, _ *route.Empty) (*optionsRes, error) {
			if _, _, err := h.activeProject(ctx, nil); err != nil {
				return nil, err
			}
			options := models.Options(h.fips)
			out := make([]option, 0, len(options))
			for _, o := range options {
				out = append(out, toOption(o))
			}
			return &optionsRes{PkiSyncOptions: out}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: withIDs.id("listPkiSyncs"), Tags: tags,
		Description: "List all the PKI Syncs.", RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			var applicationID *uuid.UUID
			if req.ApplicationID != nil {
				id := uuid.MustParse(*req.ApplicationID)
				applicationID = &id
			}
			return h.list(ctx, req.ProjectID, applicationID, nil)
		},
	})

	route.Register(r, route.Route[syncIDReq, pkiSync]{
		Method: http.MethodGet, Path: "/{pkiSyncId}", OperationID: withIDs.id("getPkiSync"), Tags: tags,
		Description: "Get a PKI Sync by ID.", RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *syncIDReq) (*pkiSync, error) { return h.get(ctx, req.PkiSyncID, nil) },
	})

	route.Register(r, route.Route[certificatesReq, certificatesRes]{
		Method: http.MethodGet, Path: "/{pkiSyncId}/certificates", OperationID: withIDs.id("listPkiSyncCertificates"), Tags: tags,
		Description: "List all certificates associated with a PKI Sync.", RateLimit: route.ReadLimit, Auth: allModes,
		Handler: h.listCertificates,
	})

	route.Register(r, route.Route[previewReq, previewRes]{
		Method: http.MethodPost, Path: "/certificates/search", OperationID: withIDs.id("searchPkiSyncFilterCertificates"), Tags: tags,
		Description: "List the certificates a set of filters matches, for an existing PKI Sync or an Application.",
		RateLimit:   route.ReadLimit, Auth: allModes,
		Validate: func(_ context.Context, req *previewReq) error {
			return validateScope(req.Body.PkiSyncID, req.Body.ApplicationID)
		},
		Handler: h.previewFilters,
	})
	route.Register(r, route.Route[orderSearchReq, orderSearchRes]{
		Method: http.MethodPost, Path: "/certificate-orders/search", OperationID: withIDs.id("searchPkiSyncCertificateOrders"), Tags: tags,
		Description: "Resolve certificate orders to the certificate each one currently holds.",
		RateLimit:   route.ReadLimit, Auth: allModes,
		Validate: func(_ context.Context, req *orderSearchReq) error {
			return validateScope(req.Body.PkiSyncID, req.Body.ApplicationID)
		},
		Handler: h.searchCertificateOrders,
	})
	route.Register(r, route.Route[certificateIDsReq, addCertificatesRes]{
		Method: http.MethodPost, Path: "/{pkiSyncId}/certificates", OperationID: withIDs.id("addCertificatesToPkiSync"), Tags: tags,
		Description: "Add certificates to a PKI Sync.", RateLimit: route.WriteLimit, Auth: allModes,
		Validate: validateCertificateIDs, Handler: h.addCertificates,
	})
	route.Register(r, route.Route[certificateIDsReq, removeCertificatesRes]{
		Method: http.MethodDelete, Path: "/{pkiSyncId}/certificates", OperationID: withIDs.id("removeCertificatesFromPkiSync"), Tags: tags,
		Description: "Remove certificates from a PKI Sync.", RateLimit: route.WriteLimit, Auth: allModes,
		Validate: validateCertificateIDs, Handler: h.removeCertificates,
	})

	for _, o := range models.Options(false) {
		r.Route("/"+string(o.Destination), func(r *route.Router) { h.registerDestination(r, o, withIDs) })
	}
}

// opName turns "azure-key-vault" into "AzureKeyVault", as the TS operation IDs do.
func opName(d models.Destination) string {
	parts := strings.Split(string(d), "-")
	for i, p := range parts {
		if p != "" {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	return strings.Join(parts, "")
}

func (h *Handler) registerDestination(r *route.Router, o models.Option, withIDs operationIDs) {
	name := opName(o.Destination)
	dest := o.Destination
	route.Register(r, route.Route[destinationListReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: withIDs.id("list" + name + "PkiSyncs"), Tags: tags,
		Description: "List the " + o.Name + " PKI Syncs for the specified project.", RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *destinationListReq) (*listRes, error) {
			return h.list(ctx, req.ProjectID, nil, &dest)
		},
	})
	route.Register(r, route.Route[syncIDReq, pkiSync]{
		Method: http.MethodGet, Path: "/{pkiSyncId}", OperationID: withIDs.id("get" + name + "PkiSync"), Tags: tags,
		Description: "Get the specified " + o.Name + " PKI Sync by ID.", RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *syncIDReq) (*pkiSync, error) { return h.get(ctx, req.PkiSyncID, &dest) },
	})
	h.unavailable(r, http.MethodPost, "/", withIDs.id("create"+name+"PkiSync"), route.WriteLimit, allModes, "Creating a "+o.Name+" PKI sync")
	h.unavailable(r, http.MethodPatch, "/{pkiSyncId}", withIDs.id("update"+name+"PkiSync"), route.WriteLimit, allModes, "Updating a "+o.Name+" PKI sync")
	route.Register(r, route.Route[syncIDReq, pkiSync]{
		Method: http.MethodDelete, Path: "/{pkiSyncId}", OperationID: withIDs.id("delete" + name + "PkiSync"), Tags: tags,
		Description: "Delete the specified " + o.Name + " PKI Sync.", RateLimit: route.WriteLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *syncIDReq) (*pkiSync, error) { return h.delete(ctx, req.PkiSyncID) },
	})
	if o.CanRunHealthCheckCommand {
		h.unavailable(r, http.MethodPost, "/test-health-check", withIDs.id("test"+name+"PkiSyncHealthCheck"), route.WriteLimit, noOAuthMode, "Testing a "+o.Name+" health check")
		h.unavailable(r, http.MethodPost, "/{pkiSyncId}/run-health-check", withIDs.id("run"+name+"PkiSyncHealthCheck"), route.WriteLimit, noOAuthMode, "Running a "+o.Name+" health check")
	}
	h.unavailable(r, http.MethodPost, "/{pkiSyncId}/sync", withIDs.id("sync"+name+"PkiSync"), route.WriteLimit, allModes, "Syncing certificates to "+o.Name)
	if o.CanImportCertificates {
		h.unavailable(r, http.MethodPost, "/{pkiSyncId}/import", withIDs.id("import"+name+"PkiSyncCertificates"), route.WriteLimit, allModes, "Importing certificates from "+o.Name)
	}
	if o.CanRemoveCertificates {
		h.unavailable(r, http.MethodPost, "/{pkiSyncId}/remove-certificates", withIDs.id("remove"+name+"PkiSyncCertificates"), route.WriteLimit, allModes, "Removing certificates from "+o.Name)
	}
	h.registerDestinationLookups(r, dest, withIDs)
}

// registerDestinationLookups declares the routes one provider adds on top of the common ones: browsing the
// destination's resources through its app connection, and the ELB default-certificate switch.
func (h *Handler) registerDestinationLookups(r *route.Router, dest models.Destination, withIDs operationIDs) {
	switch dest {
	case models.DestAwsElasticLoadBalancer:
		h.unavailable(r, http.MethodGet, "/load-balancers", withIDs.id("listAwsElasticLoadBalancers"), route.ReadLimit, userModes, "Listing AWS load balancers")
		h.unavailable(r, http.MethodGet, "/listeners", withIDs.id("listAwsElasticLoadBalancerListeners"), route.ReadLimit, userModes, "Listing AWS load balancer listeners")
		h.unavailable(r, http.MethodPost, "/{pkiSyncId}/certificates/default", withIDs.id("setAwsElbCertificateAsDefault"), route.WriteLimit, allModes, "Setting the default AWS load balancer certificate")
		h.unavailable(r, http.MethodDelete, "/{pkiSyncId}/certificates/default", withIDs.id("clearAwsElbDefaultCertificate"), route.WriteLimit, allModes, "Clearing the default AWS load balancer certificate")
	case models.DestImperva:
		h.unavailable(r, http.MethodGet, "/sites", withIDs.id("listImpervaSites"), route.ReadLimit, userModes, "Listing Imperva sites")
	case models.DestKempLoadMaster:
		h.unavailable(r, http.MethodGet, "/virtual-services", withIDs.id("listKempLoadMasterVirtualServices"), route.ReadLimit, userModes, "Listing Kemp LoadMaster virtual services")
	default:
	}
}

// unavailable declares a route whose behavior is not ported; it answers 501 once the caller is authenticated.
func (h *Handler) unavailable(r *route.Router, method, path, operationID string, limit route.RateLimit, modes route.AuthSpec, what string) {
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: method, Path: path, OperationID: operationID, Tags: tags, RateLimit: limit, Auth: modes,
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) { return nil, notImplemented(what) },
	})
}

func (h *Handler) list(ctx context.Context, explicitProject *string, applicationID *uuid.UUID, dest *models.Destination) (*listRes, error) {
	actor, projectID, err := h.activeProject(ctx, explicitProject)
	if err != nil {
		return nil, err
	}
	syncs, err := h.svc.List(ctx, actor, service.ListInput{ProjectID: projectID, ApplicationID: applicationID, Destination: dest})
	if err != nil {
		return nil, err
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditList, ProjectID: projectID}); err != nil {
		return nil, err
	}
	out := make([]pkiSync, 0, len(syncs))
	for _, s := range syncs {
		out = append(out, toSync(s))
	}
	return &listRes{PkiSyncs: out}, nil
}

// get records the route's destination for destination routes and the sync's own on the generic route.
func (h *Handler) get(ctx context.Context, rawID string, routeDestination *models.Destination) (*pkiSync, error) {
	actor, _, err := h.activeProject(ctx, nil)
	if err != nil {
		return nil, err
	}
	id, err := parseSyncID(rawID)
	if err != nil {
		return nil, err
	}
	sync, err := h.svc.Get(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	destination := string(sync.Destination)
	if routeDestination != nil {
		destination = string(*routeDestination)
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditGet, ProjectID: sync.ProjectID, SyncID: rawID, Destination: destination,
		ApplicationID: sync.ApplicationID, ApplicationName: sync.ApplicationName,
	}); err != nil {
		return nil, err
	}
	out := toSync(sync)
	return &out, nil
}

func (h *Handler) listCertificates(ctx context.Context, req *certificatesReq) (*certificatesRes, error) {
	actor, _, err := h.activeProject(ctx, nil)
	if err != nil {
		return nil, err
	}
	page, err := h.svc.ListCertificates(ctx, actor, uuid.MustParse(req.PkiSyncID), req.Offset, req.Limit)
	if err != nil {
		return nil, err
	}
	out := make([]certificate, 0, len(page.Certificates))
	ids := make([]string, 0, len(page.Certificates))
	for _, c := range page.Certificates {
		out = append(out, toCertificate(c))
		ids = append(ids, c.CertificateID.String())
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditListCertificates, ProjectID: page.Sync.ProjectID, SyncID: req.PkiSyncID, Destination: string(page.Sync.Destination),
		CertificateIDs: ids, ApplicationID: page.Sync.ApplicationID, ApplicationName: page.Sync.ApplicationName,
	}); err != nil {
		return nil, err
	}
	return &certificatesRes{Certificates: out, TotalCount: page.TotalCount}, nil
}

// delete records the sync's own destination: the TS service deletes by id whatever the route's destination.
func (h *Handler) delete(ctx context.Context, rawID string) (*pkiSync, error) {
	actor, _, err := h.activeProject(ctx, nil)
	if err != nil {
		return nil, err
	}
	id, err := parseSyncID(rawID)
	if err != nil {
		return nil, err
	}
	sync, err := h.svc.Delete(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditDelete, ProjectID: sync.ProjectID, SyncID: rawID, Name: sync.Name, Destination: string(sync.Destination),
		ApplicationID: sync.ApplicationID, ApplicationName: sync.ApplicationName,
	}); err != nil {
		return nil, err
	}
	out := toSync(sync)
	return &out, nil
}
