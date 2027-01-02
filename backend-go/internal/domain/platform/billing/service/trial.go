package service

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// TrialStart is a plan-scoped self-serve trial to start.
type TrialStart struct {
	ProductID  string
	Plan       string
	Email      string
	ReturnPath string
}

// StartTrial grants the trial at once to a customer with a card on file. Anyone else first
// completes a card-setup checkout (outcome "awaiting_card", with cardSetupURL) and the trial is
// granted by webhook after it, so the plan is then revalidated over the checkout window.
func (s *Service) StartTrial(ctx context.Context, actor *auth.Identity, orgID string, trial TrialStart) (outcome, cardSetupURL string, err error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return "", "", err
	}
	// The License Server creates the Stripe customer from the org's name.
	org, err := s.deps.Orgs.FindOrg(ctx, orgID)
	if err != nil {
		return "", "", err
	}
	var orgName string
	if org != nil {
		orgName = org.Name
	}
	// Seeded with present usage, as checkout is. A trial converts to a monthly usage-based line,
	// so it is counted at the monthly cadence, and left out when the product or plan cannot be
	// resolved (the License Server floors it).
	catalog, err := s.catalog(ctx, orgID)
	if err != nil {
		return "", "", err
	}
	var declaredUsage map[string]int
	if product := catalog.FindProduct(trial.ProductID); product != nil {
		item, ok, err := s.lineItem(ctx, orgID, product, trial.Plan, models.CadenceMonthly, nil)
		if err != nil {
			return "", "", err
		}
		if ok {
			declaredUsage = item.DeclaredUsage
		}
	}
	returnURL, err := models.ReturnURL(s.deps.Config.SiteURL, orgID, trial.ReturnPath)
	if err != nil {
		return "", "", err
	}
	body := struct {
		ProductKey    string         `json:"product_key"`
		PlanKey       string         `json:"plan_key"`
		Email         string         `json:"email,omitempty"`
		Name          string         `json:"name,omitempty"`
		DeclaredUsage map[string]int `json:"declaredUsage,omitempty"`
		ReturnURL     string         `json:"returnUrl"`
		Region        string         `json:"region,omitempty"`
	}{trial.ProductID, trial.Plan, trial.Email, orgName, declaredUsage, returnURL, s.deps.LicenseServer.Region()}
	var result struct {
		Outcome      string `json:"outcome"`
		CardSetupURL string `json:"card_setup_url"`
	}
	// 402 is the "awaiting_card" answer, not a failure.
	if err := s.call(ctx, http.MethodPost, orgID, "/billing/trial", body, &result, http.StatusPaymentRequired); err != nil {
		return "", "", err
	}
	s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, result.Outcome == outcomeAwaitingCard)
	return result.Outcome, result.CardSetupURL, nil
}

func (s *Service) CancelTrial(ctx context.Context, actor *auth.Identity, orgID, productID string) (outcome string, err error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return "", err
	}
	var result changeResult
	if err := s.call(ctx, http.MethodPost, orgID, "/billing/trial/cancel", map[string]string{"product_key": productID}, &result); err != nil {
		return "", err
	}
	s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, false)
	return result.Outcome, nil
}

// ConfirmTrialPayment converts a trial whose card needs confirming. redirectURL is empty when
// the trial converted in place; otherwise the customer finishes there and the trial converts by
// webhook, so the checkout window is held open.
func (s *Service) ConfirmTrialPayment(ctx context.Context, actor *auth.Identity, orgID, returnPath string) (outcome, redirectURL string, err error) {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingManage); err != nil {
		return "", "", err
	}
	returnURL, err := models.ReturnURL(s.deps.Config.SiteURL, orgID, returnPath)
	if err != nil {
		return "", "", err
	}
	var result changeResult
	if err := s.call(ctx, http.MethodPost, orgID, "/subscription/trials/confirm-payment", map[string]string{"returnUrl": returnURL}, &result); err != nil {
		return "", "", err
	}
	switch result.Outcome {
	case outcomePaymentActionRequired:
		settled, err := s.settlePaymentAction(ctx, orgID, result.PaymentURL)
		if err != nil {
			return "", "", err
		}
		return result.Outcome, settled.PaymentURL, nil
	case outcomeUpgraded:
		s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, false)
		return result.Outcome, "", nil
	default:
		checkoutURL, ok := models.HTTPSLink(result.CheckoutURL)
		if !ok {
			return "", "", errutil.BadRequest("We couldn't get a secure checkout link. Please try again or contact support.")
		}
		s.deps.Plans.RefreshPlanAfterBillingChange(ctx, orgID, true)
		return result.Outcome, checkoutURL, nil
	}
}
