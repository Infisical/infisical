// Package handler exposes billing over HTTP, under /api/v1/organizations.
// Spec: backend/src/domains/platform/billing/ee/router/{billing-router,org-plan-router}.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	"github.com/infisical/api/internal/domain/platform/billing/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Product analytics events recorded once a billing command is accepted.
const (
	EventCheckoutSessionCreated = "Billing Checkout Session Created"
	EventProductActivated       = "Billing Product Activated"
	EventPlanUpgraded           = "Billing Plan Upgraded"
	EventTrialStarted           = "Trial Started"
	EventTrialCardRequired      = "Trial Card Required"
)

// Telemetry records a product analytics event for the request's actor.
type Telemetry interface {
	Record(ctx context.Context, event, organizationID string, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	telemetry Telemetry
}

func New(svc *service.Service, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, telemetry: telemetry}
}

type (
	orgReq struct {
		OrganizationID string `path:"organizationId"`
	}
	planReq struct {
		OrganizationID string `path:"organizationId"`
		RefreshCache   string `query:"refreshCache" default:"false" validate:"oneof=true false" enum:"true,false"`
	}
	planRes struct {
		Plan map[string]any `json:"plan"`
	}
	plansReq struct {
		OrganizationID string  `path:"organizationId"`
		WorkspaceID    *string `query:"workspaceId"`
	}
	// planFeatures is the bare plan, the whole body of /plans.
	planFeatures map[string]any

	overviewRes struct {
		Overview *service.Overview `json:"overview"`
	}
	organizationsReq struct {
		OrganizationID string  `path:"organizationId" validate:"uuid"`
		Search         *string `query:"search" doc:"Match root organizations whose name or slug contains this."`
		Limit          int     `query:"limit" default:"100" validate:"min=1,max=1000" doc:"Maximum organizations to return."`
		Offset         int     `query:"offset" default:"0" validate:"min=0" doc:"Number of organizations to skip."`
	}
	billableOrganization struct {
		ID   string `json:"id" doc:"ID of the root organization."`
		Name string `json:"name" doc:"Display name of the root organization."`
		Slug string `json:"slug" doc:"Slug of the root organization."`
	}
	organizationsRes struct {
		Organizations []billableOrganization `json:"organizations"`
		TotalCount    int                    `json:"totalCount" doc:"Root organizations matching the search, across every page."`
	}
	breakdownReq struct {
		OrganizationID string `path:"organizationId" validate:"uuid"`
		DimensionKey   string `path:"dimensionKey" validate:"oneof=identities user_identities secret_identities pam_identities internal_cas active_certs wildcard_certs" enum:"identities,user_identities,secret_identities,pam_identities,internal_cas,active_certs,wildcard_certs" doc:"The metered dimension to break down."`
		Scope          string `query:"scope" default:"organization" validate:"oneof=instance organization" enum:"instance,organization" doc:"'instance' explains usage across the entire self-hosted licence; 'organization' explains one root organization's share of it."`
	}
	breakdownRes struct {
		Breakdown *models.UsageBreakdown `json:"breakdown"`
	}
	catalogRes struct {
		Products []models.CatalogProductView `json:"products"`
	}
	successRes struct {
		Success bool `json:"success"`
	}

	returnPathReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			ReturnPath *string `json:"returnPath"`
		}
	}
	urlRes struct {
		URL string `json:"url"`
	}

	commitmentChange struct {
		DimensionKey string `json:"dimensionKey" validate:"required"`
		Quantity     int    `json:"quantity" validate:"min=0"`
	}
	previewReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			AddProductID      *string            `json:"addProductId"`
			Plan              *string            `json:"plan"`
			Cadence           *string            `json:"cadence" validate:"omitempty,oneof=monthly annual" enum:"monthly,annual"`
			Quantities        map[string]int     `json:"quantities" validate:"dive,min=0"`
			RemoveProductID   *string            `json:"removeProductId"`
			CommitmentChanges []commitmentChange `json:"commitmentChanges" validate:"dive"`
			UpgradeProductID  *string            `json:"upgradeProductId" validate:"omitempty,min=1,max=64"`
			UpgradePlan       *string            `json:"upgradePlan" validate:"omitempty,min=1,max=64"`
		}
	}
	previewLine struct {
		Description string  `json:"description"`
		Amount      float64 `json:"amount"`
		Proration   bool    `json:"proration"`
	}
	previewRes struct {
		Preview struct {
			Currency           string        `json:"currency"`
			ProrationAmount    float64       `json:"prorationAmount"`
			AdditionalCharges  float64       `json:"additionalCharges"`
			TotalDueNow        float64       `json:"totalDueNow"`
			NextInvoiceTotal   float64       `json:"nextInvoiceTotal"`
			NextRecurringTotal float64       `json:"nextRecurringTotal"`
			ProrationDate      *int64        `json:"prorationDate"`
			ToPlanVersionID    *string       `json:"toPlanVersionId"`
			Lines              []previewLine `json:"lines"`
		} `json:"preview"`
	}

	buyReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			ProductID  string         `json:"productId" validate:"required"`
			Plan       *string        `json:"plan"`
			Cadence    *string        `json:"cadence" validate:"omitempty,oneof=monthly annual" enum:"monthly,annual"`
			Quantities map[string]int `json:"quantities" validate:"dive,min=0"`
			ReturnPath *string        `json:"returnPath"`
		}
	}
	// changeRes carries only the keys the outcome has.
	changeRes struct {
		Outcome        string `json:"outcome"`
		CheckoutURL    string `json:"checkoutUrl,omitempty"`
		PaymentURL     string `json:"paymentUrl,omitempty"`
		SubscriptionID string `json:"subscriptionId,omitempty"`
		FromPlanKey    string `json:"fromPlanKey,omitempty"`
		ToPlanKey      string `json:"toPlanKey,omitempty"`
	}

	upgradeReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			ProductID             string `json:"productId" validate:"required,min=1,max=64"`
			Plan                  string `json:"plan" validate:"required,min=1,max=64"`
			ExpectedPlanVersionID string `json:"expectedPlanVersionId" validate:"required,uuid"`
			ProrationDate         *int64 `json:"prorationDate" validate:"omitempty,gt=0"`
		}
	}
	removeReq struct {
		OrganizationID string `path:"organizationId"`
		ProductID      string `path:"productId"`
	}
	removeRes struct {
		SubscriptionID string `json:"subscriptionId,omitempty"`
	}
	commitmentsReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			Changes   []commitmentChange `json:"changes" validate:"required,min=1,max=20,dive"`
			ProductID string             `json:"productId" validate:"required"`
		}
	}

	startTrialReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			ProductID  string  `json:"productId" validate:"required,min=1,max=255"`
			Plan       string  `json:"plan" validate:"required,min=1,max=255"`
			ReturnPath *string `json:"returnPath"`
		}
	}
	startTrialRes struct {
		Outcome      string `json:"outcome"`
		CardSetupURL string `json:"cardSetupUrl,omitempty"`
	}
	cancelTrialReq struct {
		OrganizationID string `path:"organizationId"`
		Body           struct {
			ProductID string `json:"productId" validate:"required"`
		}
	}
	outcomeRes struct {
		Outcome string `json:"outcome"`
	}
	confirmTrialReq struct {
		OrganizationID string `path:"organizationId" validate:"uuid"`
		Body           struct {
			ReturnPath *string `json:"returnPath"`
		}
	}
	confirmTrialRes struct {
		Outcome     string `json:"outcome"`
		RedirectURL string `json:"redirectUrl,omitempty"`
	}
)

func text(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func toChanges(wire []commitmentChange) []models.CommitmentChange {
	changes := make([]models.CommitmentChange, 0, len(wire))
	for _, change := range wire {
		changes = append(changes, models.CommitmentChange(change))
	}
	return changes
}

func toChangeRes(outcome *service.ChangeOutcome) *changeRes {
	return &changeRes{
		Outcome: outcome.Outcome, CheckoutURL: outcome.CheckoutURL, PaymentURL: outcome.PaymentURL,
		SubscriptionID: outcome.SubscriptionID, FromPlanKey: outcome.FromPlanKey, ToPlanKey: outcome.ToPlanKey,
	}
}

// Register mounts the billing routes; the caller mounts it at /api/v1/organizations.
func (h *Handler) Register(r *route.Router) {
	h.registerPlanRoutes(r)
	h.registerSubscriptionRoutes(r)
	h.registerTrialRoutes(r)
}

// TODO(port): auth — the TS plan, plans and catalog routes also accept AuthMode.OAUTH, which
// the Go auth layer does not have yet.
func (h *Handler) registerPlanRoutes(r *route.Router) {
	route.Register(r, route.Route[planReq, planRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/plan",
		OperationID: "getOrganizationPlan",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *planReq) (*planRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			plan, err := h.svc.OrgPlan(ctx, actor, req.OrganizationID, req.RefreshCache == "true")
			if err != nil {
				return nil, err
			}
			return &planRes{Plan: plan.Features()}, nil
		},
	})

	route.Register(r, route.Route[plansReq, planFeatures]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/plans",
		OperationID: "listOrganizationPlans",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *plansReq) (*planFeatures, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			plan, err := h.svc.OrgPlan(ctx, actor, req.OrganizationID, false)
			if err != nil {
				return nil, err
			}
			features := planFeatures(plan.Features())
			return &features, nil
		},
	})

	route.Register(r, route.Route[orgReq, overviewRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/billing/v2/overview",
		OperationID: "getBillingOverview",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *orgReq) (*overviewRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			overview, err := h.svc.Overview(ctx, actor, req.OrganizationID)
			if err != nil {
				return nil, err
			}
			return &overviewRes{Overview: overview}, nil
		},
	})

	route.Register(r, route.Route[organizationsReq, organizationsRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/billing/v2/organizations",
		OperationID: "listBillableOrganizations",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Validate: func(_ context.Context, req *organizationsReq) error {
			if req.Search == nil {
				return nil
			}
			trimmed := strings.TrimSpace(*req.Search)
			if utf8.RuneCountInString(trimmed) > 255 {
				return errutil.Invalid("String must contain at most 255 character(s)", "search")
			}
			req.Search = &trimmed
			return nil
		},
		Handler: func(ctx context.Context, req *organizationsReq) (*organizationsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			var search string
			if req.Search != nil {
				search = *req.Search
			}
			orgs, totalCount, err := h.svc.BillableOrganizations(ctx, actor, req.OrganizationID, search, req.Limit, req.Offset)
			if err != nil {
				return nil, err
			}
			res := &organizationsRes{Organizations: make([]billableOrganization, 0, len(orgs)), TotalCount: totalCount}
			for _, org := range orgs {
				res.Organizations = append(res.Organizations, billableOrganization{ID: org.ID, Name: org.Name, Slug: org.Slug})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[breakdownReq, breakdownRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/billing/v2/breakdowns/{dimensionKey}",
		OperationID: "getBillingUsageBreakdown",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *breakdownReq) (*breakdownRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			breakdown, err := h.svc.UsageBreakdown(ctx, actor, req.OrganizationID, req.DimensionKey, req.Scope == "instance")
			if err != nil {
				return nil, err
			}
			return &breakdownRes{Breakdown: breakdown}, nil
		},
	})

	route.Register(r, route.Route[orgReq, successRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/overview/refresh",
		OperationID: "refreshBillingOverview",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *orgReq) (*successRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.RefreshEntitlements(ctx, actor, req.OrganizationID); err != nil {
				return nil, err
			}
			return &successRes{Success: true}, nil
		},
	})

	route.Register(r, route.Route[orgReq, catalogRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/billing/v2/catalog",
		OperationID: "getBillingCatalog",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *orgReq) (*catalogRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			products, err := h.svc.Catalog(ctx, actor, req.OrganizationID)
			if err != nil {
				return nil, err
			}
			return &catalogRes{Products: products}, nil
		},
	})
}

func (h *Handler) registerSubscriptionRoutes(r *route.Router) {
	openPortal := func(ctx context.Context, req *returnPathReq) (*urlRes, error) {
		actor, err := auth.IdentityFromContext(ctx)
		if err != nil {
			return nil, err
		}
		returnPath, err := normalizeReturnPath(req.Body.ReturnPath)
		if err != nil {
			return nil, err
		}
		portalURL, err := h.svc.OpenPortal(ctx, actor, req.OrganizationID, returnPath)
		if err != nil {
			return nil, err
		}
		return &urlRes{URL: portalURL}, nil
	}
	route.Register(r, route.Route[returnPathReq, urlRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/portal-session",
		OperationID: "createBillingPortalSession",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler:     openPortal,
	})
	route.Register(r, route.Route[returnPathReq, urlRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/payment-method",
		OperationID: "createBillingPaymentMethodSession",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler:     openPortal,
	})

	route.Register(r, route.Route[previewReq, previewRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/subscription/preview",
		OperationID: "previewBillingSubscriptionChange",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Validate: func(_ context.Context, req *previewReq) error {
			body := &req.Body
			if text(body.AddProductID) == "" && text(body.RemoveProductID) == "" && text(body.UpgradeProductID) == "" && len(body.CommitmentChanges) == 0 {
				return errutil.Invalid("provide a product to add, remove or upgrade, or a commitment change")
			}
			if text(body.UpgradeProductID) != "" && text(body.UpgradePlan) == "" {
				return errutil.Invalid("upgradePlan is required when upgradeProductId is set")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *previewReq) (*previewRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := &req.Body
			preview, err := h.svc.PreviewChange(ctx, actor, req.OrganizationID, service.ChangeToPreview{
				AddProductID: text(body.AddProductID), Plan: text(body.Plan), Cadence: text(body.Cadence),
				Quantities: body.Quantities, RemoveProductID: text(body.RemoveProductID),
				CommitmentChanges: toChanges(body.CommitmentChanges),
				UpgradeProductID:  text(body.UpgradeProductID), UpgradePlan: text(body.UpgradePlan),
			})
			if err != nil {
				return nil, err
			}
			res := &previewRes{}
			res.Preview.Currency = preview.Currency
			res.Preview.ProrationAmount = preview.ProrationAmount
			res.Preview.AdditionalCharges = preview.AdditionalCharges
			res.Preview.TotalDueNow = preview.TotalDueNow
			res.Preview.NextInvoiceTotal = preview.NextInvoiceTotal
			res.Preview.NextRecurringTotal = preview.NextRecurringTotal
			res.Preview.ProrationDate = preview.ProrationDate
			res.Preview.ToPlanVersionID = preview.ToPlanVersionID
			res.Preview.Lines = make([]previewLine, 0, len(preview.Lines))
			for _, line := range preview.Lines {
				res.Preview.Lines = append(res.Preview.Lines, previewLine(line))
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[buyReq, changeRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/subscription/products",
		OperationID: "buyBillingProduct",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *buyReq) (*changeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			returnPath, err := normalizeReturnPath(req.Body.ReturnPath)
			if err != nil {
				return nil, err
			}
			// A first-touch org has no Stripe customer yet, so the License Server needs an email:
			// the authenticated user's, never a client-supplied one.
			result, err := h.svc.BuyProduct(ctx, actor, req.OrganizationID, service.Purchase{
				ProductID: req.Body.ProductID, Plan: text(req.Body.Plan), Cadence: text(req.Body.Cadence),
				Quantities: req.Body.Quantities, Email: actor.Email, ReturnPath: returnPath,
			})
			if err != nil {
				return nil, err
			}
			// Nothing is bought until the bank approves the charge.
			if result.PaymentURL != "" {
				return toChangeRes(&result.ChangeOutcome), nil
			}
			event := EventProductActivated
			properties := map[string]any{"productId": req.Body.ProductID, "plan": result.Plan, "cadence": string(result.Cadence)}
			if result.CheckoutURL != "" {
				event = EventCheckoutSessionCreated
			} else if result.SubscriptionID != "" {
				properties["subscriptionId"] = result.SubscriptionID
			}
			h.telemetry.Record(ctx, event, req.OrganizationID, properties)
			return toChangeRes(&result.ChangeOutcome), nil
		},
	})

	route.Register(r, route.Route[upgradeReq, changeRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/subscription/upgrade",
		OperationID: "upgradeBillingProduct",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *upgradeReq) (*changeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpgradeProduct(ctx, actor, req.OrganizationID, service.Upgrade{
				ProductID: req.Body.ProductID, Plan: req.Body.Plan,
				ExpectedPlanVersionID: req.Body.ExpectedPlanVersionID, ProrationDate: req.Body.ProrationDate,
			})
			if err != nil {
				return nil, err
			}
			// Nothing is upgraded until the bank approves the charge.
			if result.PaymentURL == "" {
				toPlan := result.ToPlanKey
				if toPlan == "" {
					toPlan = req.Body.Plan
				}
				properties := map[string]any{"productId": req.Body.ProductID, "toPlan": toPlan}
				if result.FromPlanKey != "" {
					properties["fromPlan"] = result.FromPlanKey
				}
				if result.SubscriptionID != "" {
					properties["subscriptionId"] = result.SubscriptionID
				}
				h.telemetry.Record(ctx, EventPlanUpgraded, req.OrganizationID, properties)
			}
			return toChangeRes(result), nil
		},
	})

	route.Register(r, route.Route[removeReq, removeRes]{
		Method:      http.MethodDelete,
		Path:        "/{organizationId}/billing/v2/subscription/products/{productId}",
		OperationID: "removeBillingProduct",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *removeReq) (*removeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			subscriptionID, err := h.svc.RemoveProduct(ctx, actor, req.OrganizationID, req.ProductID)
			if err != nil {
				return nil, err
			}
			return &removeRes{SubscriptionID: subscriptionID}, nil
		},
	})

	// Starts or changes annual commitments across dimensions in one atomic call.
	route.Register(r, route.Route[commitmentsReq, changeRes]{
		Method:      http.MethodPut,
		Path:        "/{organizationId}/billing/v2/subscription/commitments",
		OperationID: "changeBillingCommitments",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *commitmentsReq) (*changeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.ChangeCommitments(ctx, actor, req.OrganizationID, req.Body.ProductID, toChanges(req.Body.Changes))
			if err != nil {
				return nil, err
			}
			return toChangeRes(result), nil
		},
	})
}

func (h *Handler) registerTrialRoutes(r *route.Router) {
	route.Register(r, route.Route[startTrialReq, startTrialRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/trial",
		OperationID: "startBillingTrial",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *startTrialReq) (*startTrialRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			returnPath, err := normalizeReturnPath(req.Body.ReturnPath)
			if err != nil {
				return nil, err
			}
			outcome, cardSetupURL, err := h.svc.StartTrial(ctx, actor, req.OrganizationID, service.TrialStart{
				ProductID: req.Body.ProductID, Plan: req.Body.Plan, Email: actor.Email, ReturnPath: returnPath,
			})
			if err != nil {
				return nil, err
			}
			// Two events, not one with the outcome as a property: "awaiting_card" means the trial
			// was not granted, so counting it as started would overcount trials.
			event := EventTrialCardRequired
			if outcome == "trial_started" {
				event = EventTrialStarted
			}
			h.telemetry.Record(ctx, event, req.OrganizationID, map[string]any{"productId": req.Body.ProductID, "plan": req.Body.Plan})
			return &startTrialRes{Outcome: outcome, CardSetupURL: cardSetupURL}, nil
		},
	})

	route.Register(r, route.Route[cancelTrialReq, outcomeRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/trial/cancel",
		OperationID: "cancelBillingTrial",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *cancelTrialReq) (*outcomeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			outcome, err := h.svc.CancelTrial(ctx, actor, req.OrganizationID, req.Body.ProductID)
			if err != nil {
				return nil, err
			}
			return &outcomeRes{Outcome: outcome}, nil
		},
	})

	route.Register(r, route.Route[confirmTrialReq, confirmTrialRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/billing/v2/trial/confirm-payment",
		OperationID: "confirmBillingTrialPayment",
		Description: "Get the page where the customer approves a trial conversion charge their bank is holding (for example 3D Secure): a Stripe Checkout for a trial on the free tier, or the invoice of the held change for an upgrade trial. The trial converts once it is paid. Returns 'upgraded' with no redirect when the charge went through without needing approval.",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *confirmTrialReq) (*confirmTrialRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			returnPath, err := normalizeReturnPath(req.Body.ReturnPath)
			if err != nil {
				return nil, err
			}
			outcome, redirectURL, err := h.svc.ConfirmTrialPayment(ctx, actor, req.OrganizationID, returnPath)
			if err != nil {
				return nil, err
			}
			return &confirmTrialRes{Outcome: outcome, RedirectURL: redirectURL}, nil
		},
	})
}
