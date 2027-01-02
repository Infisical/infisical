package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// PaymentMethod is the card on the org's Stripe customer.
type PaymentMethod struct {
	Brand    string  `json:"brand"`
	Last4    string  `json:"last4"`
	ExpMonth float64 `json:"expMonth"`
	ExpYear  float64 `json:"expYear"`
}

// BillingDetails is the billing identity on the org's Stripe customer.
type BillingDetails struct {
	Name    string `json:"name"`
	Email   string `json:"email"`
	Address *struct {
		Line1      *string `json:"line1,omitempty"`
		Line2      *string `json:"line2,omitempty"`
		City       *string `json:"city,omitempty"`
		State      *string `json:"state,omitempty"`
		PostalCode *string `json:"postalCode,omitempty"`
		Country    *string `json:"country,omitempty"`
	} `json:"address"`
	TaxIDs []TaxID `json:"taxIds"`
}

type TaxID struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

// Invoice is a past invoice; Date is formatted for display and Amount is dollars.
type Invoice struct {
	ID     string  `json:"id"`
	Number string  `json:"number"`
	Date   string  `json:"date"`
	Amount float64 `json:"amount"`
	Paid   bool    `json:"paid"`
	PDFURL string  `json:"pdfUrl"`
}

// Overview is what the org holds and pays. Self-hosted is a read-only, managed view: the page
// hides payment, invoices and details.
type Overview struct {
	IsCloud            bool                    `json:"isCloud"`
	Mode               string                  `json:"mode"`
	SubState           string                  `json:"subState"`
	PlanName           string                  `json:"planName"`
	Billing            models.BillingSummary   `json:"billing"`
	Payment            *PaymentMethod          `json:"payment"`
	BillingDetails     *BillingDetails         `json:"billingDetails"`
	Invoices           []Invoice               `json:"invoices"`
	Entitlements       models.EntitlementSet   `json:"entitlements"`
	TrialedProductKeys []string                `json:"trialedProductKeys"`
	Trials             models.TrialHistory     `json:"trials"`
	OnDemandAmount     float64                 `json:"onDemandAmount"`
	TrialPaymentDue    *models.TrialPaymentDue `json:"trialPaymentDue"`
	PaymentAlert       *models.PaymentAlert    `json:"paymentAlert"`
	CheckoutFrozen     bool                    `json:"checkoutFrozen"`
	SelfServe          bool                    `json:"selfServe"`
}

// Overview fails when the subscription cannot be read, rather than showing the org as free.
// The billing profile, catalog, entitlements and trials are shown empty when they cannot be read.
func (s *Service) Overview(ctx context.Context, actor *auth.Identity, orgID string) (*Overview, error) {
	if err := s.assertBillingRead(ctx, actor, orgID); err != nil {
		return nil, err
	}
	org, err := s.deps.Orgs.FindOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}

	rawSubscription, err := s.deps.LicenseServer.Subscription(ctx, orgID)
	if err != nil {
		s.logger.ErrorContext(ctx, "billing-v2: failed to read subscription", slog.String("orgId", orgID), slog.Any("error", err))
		return nil, err
	}
	subscription, err := models.ParseSubscription(rawSubscription)
	if err != nil {
		s.logger.ErrorContext(ctx, "billing-v2: failed to read subscription", slog.String("orgId", orgID), slog.Any("error", err))
		return nil, errutil.InternalServer("Failed to read subscription").WithErr(err)
	}

	isCloud := s.deps.Config.IsCloud
	now := time.Now()
	overview := &Overview{
		IsCloud: isCloud, Mode: "managed", SubState: subscription.State(), PlanName: subscription.PlanName(),
		Invoices: []Invoice{}, Trials: models.TrialHistory{},
		TrialPaymentDue: subscription.TrialPaymentDue(), PaymentAlert: subscription.PaymentAlert(),
		CheckoutFrozen: subscription.IsCheckoutFrozen(), SelfServe: subscription.IsSelfServe(),
	}
	if isCloud {
		overview.Mode = "self-serve"
		s.fillBillingProfile(ctx, orgID, overview)
	}

	// The catalog only labels the subscription's dimensions; without it they show their keys.
	var catalog *models.Catalog
	if subscription.HasItems() {
		if catalog, err = s.catalog(ctx, orgID); err != nil {
			s.logger.ErrorContext(ctx, "billing-v2: failed to read catalog for entitlement units", slog.String("orgId", orgID), slog.Any("error", err))
			catalog = nil
		}
	}
	var entitled []models.EntitledProduct
	var featureProducts []string
	if s.deps.LicenseServer.IsEnabled() {
		entitlements := s.deps.LicenseServer.GetEntitlements(ctx, licenseserver.EntitlementOrg{ID: orgID, Name: org.Name, Slug: org.Slug})
		if entitlements != nil {
			for _, product := range entitlements.Products {
				entitled = append(entitled, models.EntitledProduct{
					ProductKey: product.ProductKey, PlanKey: text(product.PlanKey), Status: text(product.Status),
					TrialPlanKey: text(product.TrialPlanKey), TrialEndsAt: text(product.TrialEndsAt),
				})
			}
			for _, feature := range entitlements.Features {
				featureProducts = append(featureProducts, feature.FromProduct)
			}
		}
	}
	overview.Entitlements = models.NewEntitlementSet(subscription, catalog, entitled, featureProducts, now)
	overview.OnDemandAmount = overview.Entitlements.OnDemandAmount()
	overview.Billing = subscription.BillingSummary(overview.Entitlements.ActiveProductCount())

	if isCloud {
		overview.Trials = s.trialHistory(ctx, orgID, now)
	}
	overview.TrialedProductKeys = overview.Trials.ProductKeys()
	return overview, nil
}

// fillBillingProfile reads the payment method, billing identity and invoices from the org's
// Stripe customer.
func (s *Service) fillBillingProfile(ctx context.Context, orgID string, overview *Overview) {
	var profile struct {
		Payment        *PaymentMethod  `json:"payment"`
		BillingDetails *BillingDetails `json:"billingDetails"`
		Invoices       []struct {
			ID     string   `json:"id"`
			Number string   `json:"number"`
			Date   *float64 `json:"date"`
			Amount float64  `json:"amount"`
			Paid   bool     `json:"paid"`
			PDFURL *string  `json:"pdfUrl"`
		} `json:"invoices"`
	}
	found, err := s.read(ctx, orgID, "/billing/profile", &profile)
	if err != nil {
		s.logger.ErrorContext(ctx, "billing-v2: failed to read billing profile", slog.String("orgId", orgID), slog.Any("error", err))
		return
	}
	if !found {
		return
	}
	overview.Payment = profile.Payment
	overview.BillingDetails = profile.BillingDetails
	if details := overview.BillingDetails; details != nil && details.TaxIDs == nil {
		details.TaxIDs = []TaxID{}
	}
	for _, invoice := range profile.Invoices {
		view := Invoice{ID: invoice.ID, Number: invoice.Number, Amount: models.Dollars(invoice.Amount), Paid: invoice.Paid, PDFURL: text(invoice.PDFURL)}
		if date := models.LongDate(invoice.Date); date != nil {
			view.Date = *date
		}
		overview.Invoices = append(overview.Invoices, view)
	}
}

func (s *Service) trialHistory(ctx context.Context, orgID string, now time.Time) models.TrialHistory {
	var raw json.RawMessage
	found, err := s.read(ctx, orgID, "/billing/trials", &raw)
	if err == nil && !found {
		return models.TrialHistory{}
	}
	var history models.TrialHistory
	if err == nil {
		history, err = models.ParseTrialHistory(raw, now)
	}
	if err != nil {
		s.logger.ErrorContext(ctx, "billing-v2: failed to read trial history", slog.String("orgId", orgID), slog.Any("error", err))
		return models.TrialHistory{}
	}
	return history
}

func text(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
