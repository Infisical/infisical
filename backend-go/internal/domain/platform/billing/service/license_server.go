package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
)

// changeResult is the License Server's answer to a subscription change.
type changeResult struct {
	Outcome        string `json:"outcome"`
	CheckoutURL    string `json:"checkoutUrl"`
	PaymentURL     string `json:"paymentUrl"`
	SubscriptionID string `json:"subscriptionId"`
	FromPlanKey    string `json:"fromPlanKey"`
	ToPlanKey      string `json:"toPlanKey"`
}

const (
	outcomePaymentActionRequired = "payment_action_required"
	outcomeSubscriptionUpdated   = "subscription_updated"
	outcomeCheckoutCreated       = "checkout_created"
	outcomeUpgraded              = "upgraded"
	outcomeAwaitingCard          = "awaiting_card"
)

// lineItemPayload is one product line of a purchase or preview.
type lineItemPayload struct {
	ProductID     string         `json:"productId"`
	Plan          string         `json:"plan"`
	Cadence       models.Cadence `json:"cadence"`
	Quantities    map[string]int `json:"quantities,omitempty"`
	DeclaredUsage map[string]int `json:"declaredUsage"`
}

// call sends a billing request and decodes the answer into out.
func (s *Service) call(ctx context.Context, method, orgID, suffix string, body, out any, acceptStatus ...int) error {
	raw, _, err := s.deps.LicenseServer.Billing(ctx, licenseserver.BillingRequest{
		Method: method, OrgID: orgID, Suffix: suffix, Body: body, AcceptStatus: acceptStatus,
	})
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("decode License Server %s %s answer: %w", method, suffix, err)
	}
	return nil
}

// read is a billing GET where a 404 means the org has no license yet: found is false then, and
// when the License Server is not configured.
func (s *Service) read(ctx context.Context, orgID, suffix string, out any) (found bool, err error) {
	if !s.deps.LicenseServer.IsEnabled() {
		return false, nil
	}
	raw, status, err := s.deps.LicenseServer.Billing(ctx, licenseserver.BillingRequest{
		Method: http.MethodGet, OrgID: orgID, Suffix: suffix, AcceptStatus: []int{http.StatusNotFound},
	})
	if err != nil {
		return false, err
	}
	if status == http.StatusNotFound {
		return false, nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return false, fmt.Errorf("decode License Server GET %s answer: %w", suffix, err)
	}
	return true, nil
}

// catalog is nil when the License Server is not configured.
func (s *Service) catalog(ctx context.Context, orgID string) (*models.Catalog, error) {
	raw, err := s.deps.LicenseServer.Catalog(ctx, orgID)
	if err != nil || raw == nil {
		return nil, err
	}
	return models.ParseCatalog(raw)
}

func productSuffix(productID string) string {
	return "/subscription/products/" + url.PathEscape(productID)
}
