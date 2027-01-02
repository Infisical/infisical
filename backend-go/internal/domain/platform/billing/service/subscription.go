package service

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// PaymentActionRequiredCode is the details.code the billing page reads to offer the portal.
const PaymentActionRequiredCode = "payment_action_required"

// ChangeOutcome is how a subscription change ended. Exactly one of the URLs is set when the
// customer still has something to do in Stripe.
type ChangeOutcome struct {
	Outcome        string
	PaymentURL     string
	CheckoutURL    string
	SubscriptionID string
	FromPlanKey    string
	ToPlanKey      string
}

// Purchase is what a buyer asks for. Quantities is the buyer's committed choice; what the org
// uses now is counted here.
type Purchase struct {
	ProductID  string
	Plan       string
	Cadence    string
	Quantities map[string]int
	Email      string
	ReturnPath string
}

// PurchaseOutcome also says which plan and cadence were billed.
type PurchaseOutcome struct {
	ChangeOutcome
	Plan    string
	Cadence models.Cadence
}

// OpenPortal opens the Stripe customer portal, for payment methods and invoices.
func (s *Service) OpenPortal(ctx context.Context, actor *auth.Identity, orgID, returnPath string) (string, error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return "", err
	}
	returnURL, err := models.ReturnURL(s.deps.Config.SiteURL, orgID, returnPath)
	if err != nil {
		return "", err
	}
	body := map[string]any{"returnUrl": returnURL}
	if returnPath != "" {
		body["returnPath"] = returnPath
	}
	var session struct {
		URL string `json:"url"`
	}
	if err := s.call(ctx, http.MethodPost, orgID, "/billing/portal-session", body, &session); err != nil {
		return "", err
	}
	return session.URL, nil
}

func (s *Service) BuyProduct(ctx context.Context, actor *auth.Identity, orgID string, purchase Purchase) (*PurchaseOutcome, error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return nil, err
	}
	cadence := models.CadenceOrMonthly(purchase.Cadence)
	line, err := s.selfServeLine(ctx, orgID, purchase.ProductID, purchase.Plan, cadence, purchase.Quantities)
	if err != nil {
		return nil, err
	}
	returnURL, err := models.ReturnURL(s.deps.Config.SiteURL, orgID, purchase.ReturnPath)
	if err != nil {
		return nil, err
	}
	// Region is insert-only on the License Server, so every call that can create a license sends it.
	body := struct {
		lineItemPayload
		Email     string `json:"email,omitempty"`
		ReturnURL string `json:"returnUrl"`
		Region    string `json:"region,omitempty"`
	}{lineItemPayload: *line, Email: purchase.Email, ReturnURL: returnURL, Region: s.deps.LicenseServer.Region()}
	var result changeResult
	if err := s.call(ctx, http.MethodPost, orgID, "/subscription/products", body, &result); err != nil {
		return nil, err
	}
	outcome, err := s.settleCheckout(ctx, orgID, &result)
	if err != nil {
		return nil, err
	}
	return &PurchaseOutcome{ChangeOutcome: *outcome, Plan: line.Plan, Cadence: cadence}, nil
}

// settleCheckout revalidates the plan for a change that may finish in Stripe Checkout, by
// webhook, or in place.
func (s *Service) settleCheckout(ctx context.Context, orgID string, result *changeResult) (*ChangeOutcome, error) {
	switch result.Outcome {
	case outcomePaymentActionRequired:
		return s.settlePaymentAction(ctx, orgID, result.PaymentURL)
	case outcomeSubscriptionUpdated:
		s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, false)
		return &ChangeOutcome{Outcome: outcomeSubscriptionUpdated, SubscriptionID: result.SubscriptionID}, nil
	default:
		if result.CheckoutURL == "" {
			return nil, errutil.InternalServer("Checkout session did not return a URL")
		}
		s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, true)
		return &ChangeOutcome{Outcome: outcomeCheckoutCreated, CheckoutURL: result.CheckoutURL}, nil
	}
}

// settlePaymentAction handles a charge the bank wants the customer to approve. The change
// applies by webhook after the approval, so the plan is revalidated over the checkout window.
func (s *Service) settlePaymentAction(ctx context.Context, orgID, paymentURL string) (*ChangeOutcome, error) {
	link, ok := models.HTTPSLink(paymentURL)
	if !ok {
		return nil, errutil.BadRequest("Your bank needs you to approve this payment, but we couldn't get the approval link. Open the billing portal to complete it.").
			WithDetails(map[string]string{"code": PaymentActionRequiredCode})
	}
	s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, true)
	return &ChangeOutcome{Outcome: outcomePaymentActionRequired, PaymentURL: link}, nil
}

// selfServeLine is the line a self-serve purchase sends, seeded with what the org has
// provisioned now so the preview and the charge match it.
func (s *Service) selfServeLine(ctx context.Context, orgID, productID, planTier string, cadence models.Cadence, committed map[string]int) (*lineItemPayload, error) {
	catalog, err := s.catalog(ctx, orgID)
	if err != nil {
		return nil, err
	}
	product := catalog.FindProduct(productID)
	if product == nil {
		return nil, errutil.NotFound("Product with ID '%s' not found", productID)
	}
	item, ok, err := s.lineItem(ctx, orgID, product, planTier, cadence, committed)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errutil.BadRequest("This product is not available for self-serve checkout")
	}
	return &lineItemPayload{
		ProductID: productID, Plan: item.PlanTier, Cadence: cadence,
		Quantities: item.Quantities, DeclaredUsage: item.DeclaredUsage,
	}, nil
}

// lineItem is not ok when the product has no self-serve plan priced at the cadence.
func (s *Service) lineItem(ctx context.Context, orgID string, product *models.CatalogProduct, planTier string, cadence models.Cadence, committed map[string]int) (models.LineItem, bool, error) {
	plan := product.SelfServePlan(planTier)
	if plan == nil || !plan.SellsAt(cadence) {
		return models.LineItem{}, false, nil
	}
	prices := plan.PerUnitPrices(cadence, product.Dimensions)
	counted := make([]models.CountedDimension, 0, len(prices))
	for _, price := range prices {
		dimension := models.CountedDimension{DimensionKey: price.DimensionKey}
		if price.IncludedQuantity != nil {
			dimension.Included = *price.IncludedQuantity
		}
		if meter, known := licensemodels.MeterFromKey(price.DimensionKey); known {
			value, isCounted, err := s.deps.Usage.CountUsage(ctx, orgID, meter)
			if err != nil {
				return models.LineItem{}, false, err
			}
			if isCounted {
				dimension.Present = &value
			}
		}
		counted = append(counted, dimension)
	}
	return models.LineItemFromUsage(plan.Tier, cadence, counted, committed), true, nil
}

// ChangeToPreview is a subscription change to price before it is made.
type ChangeToPreview struct {
	AddProductID      string
	Plan              string
	Cadence           string
	Quantities        map[string]int
	RemoveProductID   string
	CommitmentChanges []models.CommitmentChange
	UpgradeProductID  string
	UpgradePlan       string
}

// Preview is what a change would cost, in dollars.
type Preview struct {
	Currency           string
	ProrationAmount    float64
	AdditionalCharges  float64
	TotalDueNow        float64
	NextInvoiceTotal   float64
	NextRecurringTotal float64
	ProrationDate      *int64
	ToPlanVersionID    *string
	Lines              []PreviewLine
}

type PreviewLine struct {
	Description string
	Amount      float64
	Proration   bool
}

type commitmentPayload struct {
	DimensionKey string `json:"dimensionKey"`
	Quantity     int    `json:"quantity"`
}

func commitmentPayloads(changes []models.CommitmentChange) []commitmentPayload {
	payloads := make([]commitmentPayload, 0, len(changes))
	for _, change := range changes {
		payloads = append(payloads, commitmentPayload(change))
	}
	return payloads
}

func (s *Service) PreviewChange(ctx context.Context, actor *auth.Identity, orgID string, change ChangeToPreview) (*Preview, error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return nil, err
	}
	request, err := models.NewChangePreview(change.AddProductID, change.RemoveProductID, change.CommitmentChanges, change.UpgradeProductID, change.UpgradePlan)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Upgrade *struct {
			ProductID string `json:"productId"`
			Plan      string `json:"plan"`
		} `json:"upgrade,omitempty"`
		Add               []lineItemPayload   `json:"add,omitempty"`
		Remove            []string            `json:"remove,omitempty"`
		CommitmentChanges []commitmentPayload `json:"commitmentChanges,omitempty"`
	}
	if request.Upgrade != nil {
		payload.Upgrade = &struct {
			ProductID string `json:"productId"`
			Plan      string `json:"plan"`
		}{request.Upgrade.ProductID, request.Upgrade.Plan}
	}
	if request.AddProductID != "" {
		line, err := s.selfServeLine(ctx, orgID, request.AddProductID, change.Plan, models.CadenceOrMonthly(change.Cadence), change.Quantities)
		if err != nil {
			return nil, err
		}
		payload.Add = []lineItemPayload{*line}
	}
	if request.RemoveProductID != "" {
		payload.Remove = []string{request.RemoveProductID}
	}
	payload.CommitmentChanges = commitmentPayloads(request.CommitmentChanges)

	var quote struct {
		Currency           string   `json:"currency"`
		ProrationAmount    float64  `json:"prorationAmount"`
		AdditionalCharges  float64  `json:"additionalCharges"`
		TotalDueNow        *float64 `json:"totalDueNow"`
		NextInvoiceTotal   float64  `json:"nextInvoiceTotal"`
		NextRecurringTotal float64  `json:"nextRecurringTotal"`
		ProrationDate      *int64   `json:"prorationDate"`
		ToPlanVersionID    *string  `json:"toPlanVersionId"`
		Lines              []struct {
			Description string  `json:"description"`
			Amount      float64 `json:"amount"`
			Proration   bool    `json:"proration"`
		} `json:"lines"`
	}
	if err := s.call(ctx, http.MethodPost, orgID, "/subscription/preview", payload, &quote); err != nil {
		return nil, err
	}
	totalDueNow := quote.ProrationAmount + quote.AdditionalCharges
	if quote.TotalDueNow != nil {
		totalDueNow = *quote.TotalDueNow
	}
	preview := &Preview{
		Currency:           quote.Currency,
		ProrationAmount:    models.Dollars(quote.ProrationAmount),
		AdditionalCharges:  models.Dollars(quote.AdditionalCharges),
		TotalDueNow:        models.Dollars(totalDueNow),
		NextInvoiceTotal:   models.Dollars(quote.NextInvoiceTotal),
		NextRecurringTotal: models.Dollars(quote.NextRecurringTotal),
		ProrationDate:      quote.ProrationDate,
		ToPlanVersionID:    quote.ToPlanVersionID,
		Lines:              make([]PreviewLine, 0, len(quote.Lines)),
	}
	for _, line := range quote.Lines {
		preview.Lines = append(preview.Lines, PreviewLine{Description: line.Description, Amount: models.Dollars(line.Amount), Proration: line.Proration})
	}
	return preview, nil
}

// Upgrade moves a held product to a higher plan.
type Upgrade struct {
	ProductID             string
	Plan                  string
	ExpectedPlanVersionID string
	// ProrationDate is the quote the buyer confirmed, in unix seconds; nil confirms without one.
	ProrationDate *int64
}

// UpgradeProduct charges only the prorated difference: the License Server carries every line
// forward with its live quantity, and the renewal date does not move.
func (s *Service) UpgradeProduct(ctx context.Context, actor *auth.Identity, orgID string, upgrade Upgrade) (*ChangeOutcome, error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return nil, err
	}
	if err := models.AssertQuoteCurrent(upgrade.ProrationDate, s.deps.Now()); err != nil {
		return nil, err
	}
	body := struct {
		ProductID             string `json:"productId"`
		Plan                  string `json:"plan"`
		ExpectedPlanVersionID string `json:"expectedPlanVersionId"`
		ProrationDate         *int64 `json:"prorationDate,omitempty"`
	}{upgrade.ProductID, upgrade.Plan, upgrade.ExpectedPlanVersionID, upgrade.ProrationDate}
	var result changeResult
	if err := s.call(ctx, http.MethodPost, orgID, "/subscription/upgrade", body, &result); err != nil {
		return nil, err
	}
	if result.Outcome == outcomePaymentActionRequired {
		return s.settlePaymentAction(ctx, orgID, result.PaymentURL)
	}
	s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, false)
	return &ChangeOutcome{
		Outcome: result.Outcome, SubscriptionID: result.SubscriptionID,
		FromPlanKey: result.FromPlanKey, ToPlanKey: result.ToPlanKey,
	}, nil
}

func (s *Service) ChangeCommitments(ctx context.Context, actor *auth.Identity, orgID, productID string, changes []models.CommitmentChange) (*ChangeOutcome, error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return nil, err
	}
	if len(changes) == 0 {
		return nil, errutil.BadRequest("Provide at least one commitment change")
	}
	body := struct {
		ProductID  string              `json:"productId"`
		Dimensions []commitmentPayload `json:"dimensions"`
		Region     string              `json:"region,omitempty"`
	}{productID, commitmentPayloads(changes), s.deps.LicenseServer.Region()}
	var result changeResult
	if err := s.call(ctx, http.MethodPut, orgID, "/subscription/commitments", body, &result); err != nil {
		return nil, err
	}
	switch result.Outcome {
	case outcomePaymentActionRequired, outcomeCheckoutCreated:
		return s.settleCheckout(ctx, orgID, &result)
	default:
		s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, false)
		return &ChangeOutcome{Outcome: outcomeSubscriptionUpdated, SubscriptionID: result.SubscriptionID}, nil
	}
}

// RemoveProduct is the one change the Stripe portal cannot make on a multi-product subscription.
// Removing the last product cancels the subscription; removing one the org does not hold is a no-op.
func (s *Service) RemoveProduct(ctx context.Context, actor *auth.Identity, orgID, productID string) (subscriptionID string, err error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return "", err
	}
	var result changeResult
	if err := s.call(ctx, http.MethodDelete, orgID, productSuffix(productID), nil, &result); err != nil {
		return "", err
	}
	s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, false)
	return result.SubscriptionID, nil
}
