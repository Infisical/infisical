package models

import (
	"encoding/json"
	"math"
	"time"
)

// EntitledProduct is a product the License Server says the org is entitled to, with or without
// a subscription item (pay-as-you-go and account-based products have none).
type EntitledProduct struct {
	ProductKey   string
	PlanKey      string
	Status       string
	TrialPlanKey string
	// TrialEndsAt is an ISO timestamp.
	TrialEndsAt string
}

// MeteredUsage is this period's rated usage of a metered dimension.
type MeteredUsage struct {
	PeriodStart     *string               `json:"periodStart"`
	PeriodEnd       *string               `json:"periodEnd"`
	AsOf            *string               `json:"asOf"`
	EstimatedAmount *float64              `json:"estimatedAmount"`
	CurrentTier     float64               `json:"currentTier"`
	NextTierAt      *float64              `json:"nextTierAt"`
	EarlierInPeriod []MeteredUsageSegment `json:"earlierInPeriod"`
	Trial           bool                  `json:"trial"`
}

type MeteredUsageSegment struct {
	PeriodStart     *string  `json:"periodStart"`
	PeriodEnd       *string  `json:"periodEnd"`
	Used            float64  `json:"used"`
	EstimatedAmount *float64 `json:"estimatedAmount"`
}

// EntitlementDimension is one dimension of a held product. Rates are dollars; OnDemandAmount is
// the monthly overage cost, max(0, used - committed) * onDemandRate.
type EntitlementDimension struct {
	Key                 string        `json:"key"`
	Label               string        `json:"label"`
	Noun                string        `json:"noun"`
	Unit                string        `json:"unit"`
	Metered             bool          `json:"metered"`
	Cadence             *Cadence      `json:"cadence"`
	Used                float64       `json:"used"`
	Limit               *float64      `json:"limit"`
	Committed           *float64      `json:"committed"`
	CommitAvailable     bool          `json:"commitAvailable"`
	CommittedRate       *float64      `json:"committedRate,omitempty"`
	OnDemandRate        *float64      `json:"onDemandRate,omitempty"`
	Rate                *float64      `json:"rate,omitempty"`
	FreeBand            *float64      `json:"freeBand,omitempty"`
	Usage               *MeteredUsage `json:"usage,omitempty"`
	Bands               *PriceBands   `json:"bands,omitempty"`
	OnDemandAmount      float64       `json:"onDemandAmount"`
	CanDecreaseNow      *bool         `json:"canDecreaseNow,omitempty"`
	RenewalDate         *string       `json:"renewalDate,omitempty"`
	DecreaseAllowedFrom *string       `json:"decreaseAllowedFrom,omitempty"`
}

// EntitlementDeprecation: "product" is terminal (the product is being discontinued); "plan"
// retires with a way forward.
type EntitlementDeprecation struct {
	Kind string `json:"kind"`
	Deprecation
}

// Entitlement is what the org holds of one product. How much of it is known depends on where it
// came from, and the JSON carries only the keys that source knows.
type Entitlement struct {
	source entitlementSource

	PlanTier    string
	Status      string
	IsTrialing  bool
	TrialEndsAt *string
	TrialPlan   string

	// Known only for a subscription item.
	Cadence               *Cadence
	Amount                *float64
	OnDemandAmount        float64
	Dimensions            []EntitlementDimension
	TrialPlanName         string
	TrialPlanEndsAt       *string
	TrialPlanDaysLeft     *int
	TrialPaymentDueAt     *string
	TrialPlanPaymentDueAt *string
	RenewsOn              *string
	Deprecation           *EntitlementDeprecation
	Limit                 *float64
	Used                  float64
	Unit                  *string
}

type entitlementSource int

const (
	fromSubscriptionItem entitlementSource = iota
	fromEntitledProduct
	fromFeature
)

func (e *Entitlement) MarshalJSON() ([]byte, error) {
	view := map[string]any{"entitled": true}
	if e.source == fromFeature {
		return json.Marshal(view)
	}
	if e.PlanTier != "" || e.source == fromSubscriptionItem {
		view["planTier"] = e.PlanTier
	}
	if e.Status != "" {
		view["status"] = e.Status
	}
	if e.TrialPlan != "" {
		view["trialPlan"] = e.TrialPlan
	}
	view["isTrialing"] = e.IsTrialing
	view["trialEndsAt"] = e.TrialEndsAt
	if e.source == fromEntitledProduct {
		return json.Marshal(view)
	}

	view["cadence"] = e.Cadence
	if e.Amount != nil {
		view["amount"] = *e.Amount
	}
	view["onDemandAmount"] = e.OnDemandAmount
	if len(e.Dimensions) > 0 {
		view["dimensions"] = e.Dimensions
	}
	if e.TrialPlanName != "" {
		view["trialPlanName"] = e.TrialPlanName
		view["trialPlanEndsAt"] = e.TrialPlanEndsAt
		view["trialPlanDaysLeft"] = e.TrialPlanDaysLeft
		view["trialPlanPaymentDueAt"] = e.TrialPlanPaymentDueAt
	}
	view["trialPaymentDueAt"] = e.TrialPaymentDueAt
	view["renewsOn"] = e.RenewsOn
	if e.Deprecation != nil {
		view["deprecation"] = e.Deprecation
	}
	view["used"] = e.Used
	view["limit"] = e.Limit
	view["unit"] = e.Unit
	return json.Marshal(view)
}

// EntitlementSet is what the org holds, per product id: its subscription items, products
// entitled without a subscription, and products only a feature points at.
type EntitlementSet map[string]*Entitlement

// NewEntitlementSet lets a subscription item win over the entitled products list, since the item
// carries the dimensions and amount; the list only fills in what the item left out. The catalog
// supplies labels, nouns and deprecations and is nil when it could not be read.
func NewEntitlementSet(subscription *Subscription, catalog *Catalog, entitled []EntitledProduct, featureProducts []string, now time.Time) EntitlementSet {
	set := EntitlementSet{}
	if subscription != nil {
		var lines []SubscriptionLine
		if subscription.Billing != nil {
			lines = subscription.Billing.Lines
		}
		for i := range subscription.Items {
			item := &subscription.Items[i]
			var product *CatalogProduct
			if catalog != nil {
				product = catalog.FindProduct(item.ProductID)
			}
			set[item.ProductID] = entitlementFromItem(item, lines, product, now)
		}
	}
	for _, product := range entitled {
		if existing := set[product.ProductKey]; existing != nil {
			if existing.Status == "" {
				existing.Status = product.Status
			}
			if existing.TrialPlan == "" {
				existing.TrialPlan = product.TrialPlanKey
			}
			continue
		}
		set[product.ProductKey] = &Entitlement{
			source: fromEntitledProduct, PlanTier: product.PlanKey, Status: product.Status,
			TrialPlan: product.TrialPlanKey, IsTrialing: product.Status == "trialing",
			TrialEndsAt: LongDateFromISO(product.TrialEndsAt),
		}
	}
	for _, productID := range featureProducts {
		if productID != "" && set[productID] == nil {
			set[productID] = &Entitlement{source: fromFeature}
		}
	}
	return set
}

// OnDemandAmount is the org-wide monthly on-demand overage, in dollars.
func (s EntitlementSet) OnDemandAmount() float64 {
	var total float64
	for _, entitlement := range s {
		total += entitlement.OnDemandAmount
	}
	return total
}

func (s EntitlementSet) ActiveProductCount() int {
	count := 0
	for _, entitlement := range s {
		if entitlement.Status != "churned" {
			count++
		}
	}
	return count
}

func entitlementFromItem(item *SubscriptionItem, lines []SubscriptionLine, product *CatalogProduct, now time.Time) *Entitlement {
	catalogDimension := func(key string) *CatalogDimension {
		if product == nil {
			return nil
		}
		for i := range product.Dimensions {
			if product.Dimensions[i].Key == key {
				return &product.Dimensions[i]
			}
		}
		return nil
	}
	catalogPlan := func(tier string) *CatalogPlan {
		if product == nil {
			return nil
		}
		for i := range product.Plans {
			if product.Plans[i].Tier == tier {
				return &product.Plans[i]
			}
		}
		return nil
	}

	entitlement := &Entitlement{
		source: fromSubscriptionItem, PlanTier: item.Plan, Status: item.Status, IsTrialing: item.IsTrialing,
		TrialEndsAt: LongDate(item.TrialEndsAt), Amount: DollarsOrNil(item.Amount),
		TrialPaymentDueAt: LongDate(item.TrialPaymentDueAt),
		Dimensions:        make([]EntitlementDimension, 0, len(item.Dimensions)),
	}
	for i := range item.Dimensions {
		dimension := entitlementDimension(&item.Dimensions[i], catalogDimension(item.Dimensions[i].Key))
		entitlement.OnDemandAmount += dimension.OnDemandAmount
		entitlement.Dimensions = append(entitlement.Dimensions, dimension)
	}

	// Annual when any dimension is committed annually; monthly when it has dimensions at all.
	if len(entitlement.Dimensions) > 0 {
		cadence := CadenceMonthly
		for i := range entitlement.Dimensions {
			if c := entitlement.Dimensions[i].Cadence; c != nil && *c == CadenceAnnual {
				cadence = CadenceAnnual
			}
		}
		entitlement.Cadence = &cadence
	}

	// An upgrade trial on another plan of the product. Its days left are not counted while its
	// payment is due.
	if item.TrialPlan != "" {
		entitlement.TrialPlan = item.TrialPlan
		entitlement.TrialPlanName = item.TrialPlan
		if plan := catalogPlan(item.TrialPlan); plan != nil && plan.Name != "" {
			entitlement.TrialPlanName = plan.Name
		}
		entitlement.TrialPlanEndsAt = LongDate(item.TrialPlanEndsAt)
		entitlement.TrialPlanPaymentDueAt = LongDate(item.TrialPlanPaymentDueAt)
		if entitlement.TrialPlanPaymentDueAt == nil {
			entitlement.TrialPlanDaysLeft = DaysUntil(item.TrialPlanEndsAt, now)
		}
	}

	// A product can have several lines, each on its own cycle; it renews on the soonest to close.
	var renewsAt *float64
	for i := range lines {
		end := lines[i].CurrentPeriodEnd
		if lines[i].ProductKey == item.ProductID && end != nil && (renewsAt == nil || *end < *renewsAt) {
			renewsAt = end
		}
	}
	entitlement.RenewsOn = LongDate(renewsAt)

	// A deprecated product wins over a deprecated plan. The sunset date lives only on the catalog;
	// the item's own reason and next steps win over the catalog's.
	if product != nil {
		kind, record := "plan", deprecationRecord{}
		if product.Deprecated {
			kind, record = "product", product.deprecationRecord
		} else if plan := catalogPlan(item.Plan); plan != nil {
			record = plan.deprecationRecord
		}
		var reason, nextSteps string
		if item.Deprecation != nil {
			reason, nextSteps = item.Deprecation.Reason, item.Deprecation.NextSteps
		}
		if deprecation := record.deprecation(now, reason, nextSteps); deprecation != nil {
			entitlement.Deprecation = &EntitlementDeprecation{Kind: kind, Deprecation: *deprecation}
		}
	}

	key, used, limit := mostConstrainingLimit(item, entitlement.Dimensions)
	entitlement.Used, entitlement.Limit = used, limit
	if dimension := catalogDimension(key); key != "" && dimension != nil {
		entitlement.Unit = &dimension.Noun
	}
	return entitlement
}

// mostConstrainingLimit is the highest utilization, each limit paired with its own quantity, so
// the unit shown matches the count. Older License Servers send no dimensions, only the limits
// and quantities maps. The first maximum wins.
func mostConstrainingLimit(item *SubscriptionItem, dimensions []EntitlementDimension) (key string, used float64, limit *float64) {
	type pair struct {
		key         string
		used, limit float64
	}
	var pairs []pair
	if len(dimensions) > 0 {
		for i := range dimensions {
			if dimensions[i].Limit != nil {
				pairs = append(pairs, pair{dimensions[i].Key, dimensions[i].Used, *dimensions[i].Limit})
			}
		}
	} else {
		for _, named := range item.Limits {
			pairs = append(pairs, pair{named.Key, item.Quantities[named.Key], named.Limit})
		}
	}
	highest := -1.0
	for _, candidate := range pairs {
		// An unlimited (<= 0) cap cannot be hit, so it only constrains once anything is used.
		utilization := 0.0
		switch {
		case candidate.limit > 0:
			utilization = candidate.used / candidate.limit
		case candidate.used > 0:
			utilization = math.Inf(1)
		}
		if key == "" || utilization > highest {
			highest = utilization
			value := candidate.limit
			key, used, limit = candidate.key, candidate.used, &value
		}
	}
	return key, used, limit
}

// entitlementDimension shows the License Server's usage figure for every dimension (metered: the
// period reading; per_resource: the latest snapshot), so it matches what the customer is billed on.
func entitlementDimension(dimension *SubscriptionDimension, catalog *CatalogDimension) EntitlementDimension {
	label, noun, unit := dimension.Key, dimension.Key, dimension.Key
	if dimension.Unit != "" {
		noun, unit = dimension.Unit, dimension.Unit
	}
	if catalog != nil {
		if catalog.Label != "" {
			label = catalog.Label
		}
		if catalog.Noun != "" {
			noun = catalog.Noun
			if dimension.Unit == "" {
				unit = catalog.Noun
			}
		}
	}
	view := EntitlementDimension{
		Key: dimension.Key, Label: label, Noun: noun, Unit: unit, Metered: dimension.Metered,
		Cadence: CadenceOrNil(dimension.Cadence), Used: dimension.Used, Limit: dimension.Limit,
		Committed: dimension.Committed,
		// From the pinned plan version, not the catalog, so a grandfathered customer keeps it.
		CommitAvailable: dimension.CommitAvailable,
		CommittedRate:   DollarsOrNil(dimension.CommittedRateCents),
		OnDemandRate:    DollarsOrNil(dimension.OnDemandRateCents),
		CanDecreaseNow:  dimension.CanDecreaseNow,
		RenewalDate:     LongDate(dimension.RenewalDate), DecreaseAllowedFrom: LongDate(dimension.DecreaseAllowedFrom),
	}
	if view.Committed != nil && view.OnDemandRate != nil {
		view.OnDemandAmount = math.Max(0, view.Used-*view.Committed) * *view.OnDemandRate
	}
	if !dimension.Metered {
		return view
	}

	view.Rate = DollarsOrNil(dimension.RateCents)
	view.FreeBand = dimension.FreeBand
	if pricing := dimension.pricing(); pricing != nil {
		view.Bands = priceBands(*pricing.TiersMode, pricing.Tiers)
	}
	if usage := dimension.usage(); usage != nil {
		// Period ends are exclusive; the page shows the last day inside the period.
		lastDay := func(end *float64) *string {
			inside := *end - 1
			return LongDate(&inside)
		}
		view.Usage = &MeteredUsage{
			PeriodStart: LongDate(usage.PeriodStart), PeriodEnd: lastDay(usage.PeriodEnd),
			EstimatedAmount: DollarsOrNil(usage.EstimatedAmountCents), CurrentTier: usage.CurrentTier,
			NextTierAt: usage.NextTierAt, Trial: usage.Trial,
			EarlierInPeriod: make([]MeteredUsageSegment, 0, len(usage.EarlierInPeriod)),
		}
		if usage.AsOf != nil && *usage.AsOf != 0 {
			asOf := time.UnixMilli(int64(*usage.AsOf * 1000)).UTC().Format("2006-01-02T15:04:05.000Z")
			view.Usage.AsOf = &asOf
		}
		for _, segment := range usage.EarlierInPeriod {
			view.Usage.EarlierInPeriod = append(view.Usage.EarlierInPeriod, MeteredUsageSegment{
				PeriodStart: LongDate(segment.PeriodStart), PeriodEnd: lastDay(segment.PeriodEnd),
				Used: *segment.Used, EstimatedAmount: DollarsOrNil(segment.EstimatedAmountCents),
			})
		}
	}
	return view
}
