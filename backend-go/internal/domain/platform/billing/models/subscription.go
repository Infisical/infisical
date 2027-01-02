package models

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// Subscription is the org's Stripe subscription as the License Server reports it. A nil
// *Subscription is an org with no subscription, and every method answers for it.
type Subscription struct {
	Status       string `json:"status"`
	Capabilities *struct {
		CheckoutFrozen bool  `json:"checkoutFrozen"`
		SelfServe      *bool `json:"selfServe"`
	} `json:"capabilities"`
	Billing *SubscriptionBilling `json:"billing"`
	Payment *struct {
		State     string `json:"state"`
		ActionURL string `json:"actionUrl"`
	} `json:"payment"`
	Items []SubscriptionItem `json:"items"`
}

// SubscriptionBilling is what the subscription charges, one line per price.
type SubscriptionBilling struct {
	MonthlyRecurringCents float64            `json:"monthlyRecurringCents"`
	AnnualRecurringCents  float64            `json:"annualRecurringCents"`
	NextChargeAt          *float64           `json:"nextChargeAt"`
	Lines                 []SubscriptionLine `json:"lines"`
}

type SubscriptionLine struct {
	ProductKey           string   `json:"productKey"`
	Cadence              string   `json:"cadence"`
	AmountCents          float64  `json:"amountCents"`
	UsageBased           bool     `json:"usageBased"`
	CurrentPeriodEnd     *float64 `json:"currentPeriodEnd"`
	EstimatedAmountCents *float64 `json:"estimatedAmountCents"`
}

// SubscriptionItem is one product the org subscribes to. Instants are unix seconds.
type SubscriptionItem struct {
	ProductID  string             `json:"productId"`
	Plan       string             `json:"plan"`
	Quantities map[string]float64 `json:"quantities"`
	// Limits keeps the License Server's key order: the first of equally constrained limits is shown.
	Limits                orderedLimits `json:"limits"`
	Amount                *float64      `json:"amount"`
	Status                string        `json:"status"`
	IsTrialing            bool          `json:"isTrialing"`
	TrialEndsAt           *float64      `json:"trialEndsAt"`
	TrialPlan             string        `json:"trialPlan"`
	TrialPlanEndsAt       *float64      `json:"trialPlanEndsAt"`
	TrialPaymentDueAt     *float64      `json:"trialPaymentDueAt"`
	TrialPlanPaymentDueAt *float64      `json:"trialPlanPaymentDueAt"`
	Deprecation           *struct {
		Reason    string `json:"reason"`
		NextSteps string `json:"nextSteps"`
	} `json:"deprecation"`
	Dimensions []SubscriptionDimension `json:"dimensions"`
}

// SubscriptionDimension is one thing an item is charged for, with the License Server's usage figure.
type SubscriptionDimension struct {
	Key                 string   `json:"key"`
	Unit                string   `json:"unit"`
	Metered             bool     `json:"metered"`
	Cadence             string   `json:"cadence"`
	Used                float64  `json:"used"`
	Limit               *float64 `json:"limit"`
	Committed           *float64 `json:"committed"`
	CommittedRateCents  *float64 `json:"committedRateCents"`
	OnDemandRateCents   *float64 `json:"onDemandRateCents"`
	FreeBand            *float64 `json:"freeBand"`
	RateCents           *float64 `json:"rateCents"`
	CommitAvailable     bool     `json:"commitAvailable"`
	RenewalDate         *float64 `json:"renewalDate"`
	CanDecreaseNow      *bool    `json:"canDecreaseNow"`
	DecreaseAllowedFrom *float64 `json:"decreaseAllowedFrom"`
	// Usage and Pricing are read leniently: a malformed one is dropped, not the whole subscription.
	Usage   json.RawMessage `json:"usage"`
	Pricing json.RawMessage `json:"pricing"`
}

type meteredUsageRecord struct {
	PeriodStart          *float64 `json:"periodStart"`
	PeriodEnd            *float64 `json:"periodEnd"`
	AsOf                 *float64 `json:"asOf"`
	EstimatedAmountCents *float64 `json:"estimatedAmountCents"`
	CurrentTier          float64  `json:"currentTier"`
	NextTierAt           *float64 `json:"nextTierAt"`
	EarlierInPeriod      []struct {
		PeriodStart          *float64 `json:"periodStart"`
		PeriodEnd            *float64 `json:"periodEnd"`
		Used                 *float64 `json:"used"`
		EstimatedAmountCents *float64 `json:"estimatedAmountCents"`
	} `json:"earlierInPeriod"`
	Trial bool `json:"trial"`
}

type pricingRecord struct {
	TiersMode *string     `json:"tiersMode"`
	Tiers     []priceTier `json:"tiers"`
}

func (d *SubscriptionDimension) usage() *meteredUsageRecord {
	var usage *meteredUsageRecord
	if json.Unmarshal(d.Usage, &usage) != nil || usage == nil || usage.PeriodStart == nil || usage.PeriodEnd == nil {
		return nil
	}
	for _, segment := range usage.EarlierInPeriod {
		if segment.PeriodStart == nil || segment.PeriodEnd == nil || segment.Used == nil {
			return nil
		}
	}
	return usage
}

func (d *SubscriptionDimension) pricing() *pricingRecord {
	var pricing *pricingRecord
	if json.Unmarshal(d.Pricing, &pricing) != nil || pricing == nil || pricing.TiersMode == nil {
		return nil
	}
	return pricing
}

type orderedLimits []namedLimit

type namedLimit struct {
	Key   string
	Limit float64
}

func (l *orderedLimits) UnmarshalJSON(raw []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	opening, err := decoder.Token()
	if err != nil {
		return err
	}
	if opening == nil {
		return nil
	}
	if opening != json.Delim('{') {
		return fmt.Errorf("limits must be an object")
	}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return err
		}
		var limit float64
		if err := decoder.Decode(&limit); err != nil {
			return err
		}
		*l = append(*l, namedLimit{Key: key.(string), Limit: limit})
	}
	return nil
}

// ParseSubscription reads the License Server's record; a nil or null record is no subscription.
func ParseSubscription(raw json.RawMessage) (*Subscription, error) {
	if len(raw) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		return nil, nil
	}
	var subscription *Subscription
	if err := json.Unmarshal(raw, &subscription); err != nil {
		return nil, fmt.Errorf("models.ParseSubscription: %w", err)
	}
	return subscription, nil
}

const (
	SubStateActive         = "active"
	SubStateTrialing       = "trialing"
	SubStatePastDue        = "past-due"
	SubStateSuspended      = "suspended"
	SubStateNoSubscription = "no-subscription"
)

func (s *Subscription) HasItems() bool { return s != nil && len(s.Items) > 0 }

func (s *Subscription) State() string {
	if s == nil {
		return SubStateNoSubscription
	}
	switch strings.ToLower(s.Status) {
	case "trialing":
		return SubStateTrialing
	case "past_due":
		return SubStatePastDue
	case "unpaid", "incomplete":
		return SubStateSuspended
	case "canceled", "incomplete_expired", "none", "":
		return SubStateNoSubscription
	}
	return SubStateActive
}

// PlanName is named from the first item's tier, so enterprise and trial orgs are not all "Pro".
func (s *Subscription) PlanName() string {
	if s.State() == SubStateNoSubscription {
		return "Free"
	}
	if len(s.Items) == 0 || s.Items[0].Plan == "" {
		return "Pro"
	}
	tier := s.Items[0].Plan
	return strings.ToUpper(tier[:1]) + tier[1:]
}

// NextCharge is the soonest line to close. A usage-based line closes on the same date, so with
// HasUsage the amount is an estimate; EstimatedUsage is nil when nothing metered is rated.
type NextCharge struct {
	Amount         float64  `json:"amount"`
	At             string   `json:"at"`
	ProductKeys    []string `json:"productKeys"`
	Cadence        *Cadence `json:"cadence"`
	HasUsage       bool     `json:"hasUsage"`
	EstimatedUsage *float64 `json:"estimatedUsage"`
}

// BillingSummary: MonthlyRecurring and AnnualCommitted are two independent clocks, never summed.
type BillingSummary struct {
	MonthlyRecurring   float64     `json:"monthlyRecurring"`
	AnnualCommitted    float64     `json:"annualCommitted"`
	ActiveProductCount int         `json:"activeProductCount"`
	NextCharge         *NextCharge `json:"nextCharge"`
}

// BillingSummary leaves a trialing product's usage out of the estimate: it is rated but never billed.
func (s *Subscription) BillingSummary(activeProductCount int) BillingSummary {
	summary := BillingSummary{ActiveProductCount: activeProductCount}
	if s == nil || s.Billing == nil {
		return summary
	}
	billing := s.Billing
	summary.MonthlyRecurring = Dollars(billing.MonthlyRecurringCents)
	summary.AnnualCommitted = Dollars(billing.AnnualRecurringCents)
	if billing.NextChargeAt == nil || *billing.NextChargeAt == 0 {
		return summary
	}

	trialing := map[string]bool{}
	for i := range s.Items {
		if s.Items[i].IsTrialing {
			trialing[s.Items[i].ProductID] = true
		}
	}
	charge := NextCharge{ProductKeys: []string{}}
	var amountCents, usageCents float64
	var closing, rated int
	cadences := map[Cadence]bool{}
	for _, line := range billing.Lines {
		if line.CurrentPeriodEnd == nil || *line.CurrentPeriodEnd != *billing.NextChargeAt {
			continue
		}
		closing++
		amountCents += line.AmountCents
		cadences[CadenceOrMonthly(line.Cadence)] = true
		charge.ProductKeys = appendUnique(charge.ProductKeys, line.ProductKey)
		if trialing[line.ProductKey] {
			continue
		}
		charge.HasUsage = charge.HasUsage || line.UsageBased
		if line.EstimatedAmountCents != nil {
			rated++
			usageCents += *line.EstimatedAmountCents
		}
	}
	if closing == 0 {
		return summary
	}
	charge.Amount = Dollars(amountCents)
	if at := ShortDate(billing.NextChargeAt); at != nil {
		charge.At = *at
	}
	if len(cadences) == 1 {
		for cadence := range cadences {
			charge.Cadence = &cadence
		}
	}
	if rated > 0 {
		estimated := Dollars(usageCents)
		charge.EstimatedUsage = &estimated
	}
	summary.NextCharge = &charge
	return summary
}

type TrialPaymentDue struct {
	DueAt       string   `json:"dueAt"`
	ProductKeys []string `json:"productKeys"`
}

// TrialPaymentDue is the earliest trial payment deadline across products.
func (s *Subscription) TrialPaymentDue() *TrialPaymentDue {
	if s == nil {
		return nil
	}
	var earliest *float64
	due := &TrialPaymentDue{ProductKeys: []string{}}
	for i := range s.Items {
		item := &s.Items[i]
		dueAt := item.TrialPaymentDueAt
		if dueAt == nil || *dueAt == 0 {
			dueAt = item.TrialPlanPaymentDueAt
		}
		if dueAt == nil || *dueAt == 0 {
			continue
		}
		if earliest == nil || *dueAt < *earliest {
			earliest = dueAt
		}
		due.ProductKeys = appendUnique(due.ProductKeys, item.ProductID)
	}
	if earliest == nil {
		return nil
	}
	if formatted := LongDate(earliest); formatted != nil {
		due.DueAt = *formatted
	}
	return due
}

// PaymentAlert is a renewal invoice that needs approval or was declined.
type PaymentAlert struct {
	State     string `json:"state"`
	ActionURL string `json:"actionUrl"`
}

// PaymentAlert is nil without a link the customer can act on.
func (s *Subscription) PaymentAlert() *PaymentAlert {
	if s == nil || s.Payment == nil || (s.Payment.State != "needs_action" && s.Payment.State != "failed") {
		return nil
	}
	actionURL, ok := HTTPSLink(s.Payment.ActionURL)
	if !ok {
		return nil
	}
	return &PaymentAlert{State: s.Payment.State, ActionURL: actionURL}
}

func (s *Subscription) IsCheckoutFrozen() bool {
	return s != nil && s.Capabilities != nil && s.Capabilities.CheckoutFrozen
}

// IsSelfServe is false for an enterprise-managed org. Older License Servers omit it.
func (s *Subscription) IsSelfServe() bool {
	if s == nil || s.Capabilities == nil || s.Capabilities.SelfServe == nil {
		return true
	}
	return *s.Capabilities.SelfServe
}

func appendUnique(values []string, value string) []string {
	for _, existing := range values {
		if existing == value {
			return values
		}
	}
	return append(values, value)
}
