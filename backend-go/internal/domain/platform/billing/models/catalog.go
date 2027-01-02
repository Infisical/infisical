package models

import (
	"encoding/json"
	"fmt"
	"strconv"
	"time"
)

const (
	priceKindPerUnit = "per_unit"
	priceKindMetered = "metered"
	freeTier         = "free"

	// For when the catalog omits a product's presentation; the client resolves the icon to a generic glyph.
	fallbackIcon  = "box"
	fallbackColor = "#6b7280"
)

// Catalog is what the License Server sells, as it sends it.
type Catalog struct {
	Products []CatalogProduct `json:"products"`
}

// ParseCatalog reads a License Server catalog answer.
func ParseCatalog(raw json.RawMessage) (*Catalog, error) {
	var catalog Catalog
	if err := json.Unmarshal(raw, &catalog); err != nil {
		return nil, fmt.Errorf("parse License Server catalog: %w", err)
	}
	return &catalog, nil
}

// FindProduct is nil when the catalog does not sell the product.
func (c *Catalog) FindProduct(productID string) *CatalogProduct {
	if c == nil {
		return nil
	}
	for i := range c.Products {
		if c.Products[i].ID == productID {
			return &c.Products[i]
		}
	}
	return nil
}

// CatalogProduct is a product the License Server sells, with its plans.
type CatalogProduct struct {
	ID           string             `json:"id"`
	Name         string             `json:"name"`
	Tagline      string             `json:"tagline"`
	Icon         string             `json:"icon"`
	Color        string             `json:"color"`
	Addon        bool               `json:"addon"`
	DisplayOrder *float64           `json:"displayOrder"`
	Dimensions   []CatalogDimension `json:"dimensions"`
	Plans        []CatalogPlan      `json:"plans"`
	Comparison   []catalogCompare   `json:"comparison"`
	Includes     []string           `json:"includes"`
	deprecationRecord
}

// CatalogDimension is one thing a product charges for. BillingType decides how its prices are
// charged ("per_resource" or "metered"); Aggregation is how a metered period total is rated.
type CatalogDimension struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Noun        string `json:"noun"`
	BillingType string `json:"billingType"`
	Aggregation string `json:"aggregation"`
}

type catalogCompare struct {
	Label string `json:"label"`
	Cells []struct {
		Tier  string `json:"tier"`
		Value any    `json:"value"`
	} `json:"cells"`
}

// CatalogPlan is one plan of a product (pro, advanced, ...).
type CatalogPlan struct {
	Tier      string `json:"tier"`
	Name      string `json:"name"`
	SelfServe bool   `json:"selfServe"`
	SalesLed  bool   `json:"salesLed"`
	// Trialable and Upgradeable are about this org, not a static property of the plan.
	Trialable             bool           `json:"trialable"`
	Upgradeable           bool           `json:"upgradeable"`
	TrialDays             float64        `json:"trialDays"`
	DisplayOrder          *float64       `json:"displayOrder"`
	Feature               string         `json:"feature"`
	BasePriceMonthlyCents *float64       `json:"basePriceMonthlyCents"`
	BasePriceAnnualCents  *float64       `json:"basePriceAnnualCents"`
	Prices                []CatalogPrice `json:"prices"`
	deprecationRecord
}

// CatalogPrice is one dimension's price at one cadence.
type CatalogPrice struct {
	DimensionKey     string      `json:"dimensionKey"`
	Cadence          string      `json:"cadence"`
	Kind             string      `json:"kind"`
	UnitAmountCents  float64     `json:"unitAmountCents"`
	IncludedQuantity *int        `json:"includedQuantity"`
	TiersMode        string      `json:"tiersMode"`
	Tiers            []priceTier `json:"tiers"`
}

// priceTier is one band of a metered price. UnitAmountDecimal is cents per unit as a decimal
// string, so sub-cent rates stay exact.
type priceTier struct {
	UpTo              *float64 `json:"upTo"`
	UnitAmountDecimal string   `json:"unitAmountDecimal"`
	FlatAmountCents   float64  `json:"flatAmountCents"`
}

// An unknown kind is never sold, rather than sold as per_unit.
func isKnownPriceKind(kind string) bool {
	return kind == priceKindPerUnit || kind == priceKindMetered
}

// SelfServePlan is the plan a self-serve purchase is for: the named tier when it is self-serve,
// else the paid self-serve plan. Nil when there is none, so the product cannot be bought self-serve.
func (p *CatalogProduct) SelfServePlan(tier string) *CatalogPlan {
	for i := range p.Plans {
		plan := &p.Plans[i]
		if tier != "" && plan.Tier == tier && plan.SelfServe {
			return plan
		}
		if tier == "" && plan.isPaidSelfServe() {
			return plan
		}
	}
	return nil
}

// hasPricing: a known-kind price, a flat base fee, or both. A base-only plan is priced.
func (p *CatalogPlan) hasPricing() bool {
	for _, price := range p.Prices {
		if isKnownPriceKind(price.kindOrDefault()) {
			return true
		}
	}
	return p.BasePriceMonthlyCents != nil || p.BasePriceAnnualCents != nil
}

// The free tier is self-serve too, but carries no pricing.
func (p *CatalogPlan) isPaidSelfServe() bool {
	return p.SelfServe && p.Tier != freeTier && p.hasPricing()
}

// isOffered is what the catalog page lists: every paid self-serve plan and every sales-led one.
func (p *CatalogPlan) isOffered() bool {
	return p.Tier != freeTier && (p.isPaidSelfServe() || p.SalesLed)
}

// SellsAt reports whether the plan has a known-kind price or a base fee for the cadence.
func (p *CatalogPlan) SellsAt(cadence Cadence) bool {
	for _, price := range p.Prices {
		if price.Cadence == string(cadence) && isKnownPriceKind(price.kindOrDefault()) {
			return true
		}
	}
	if cadence == CadenceAnnual {
		return p.BasePriceAnnualCents != nil
	}
	return p.BasePriceMonthlyCents != nil
}

// PerUnitPrices are the prices the buyer sets a quantity for at a cadence. Metered ones are rated
// from usage instead.
func (p *CatalogPlan) PerUnitPrices(cadence Cadence, dimensions []CatalogDimension) []CatalogPrice {
	var prices []CatalogPrice
	for _, price := range p.Prices {
		if price.Cadence == string(cadence) && price.effectiveKind(dimensions) == priceKindPerUnit {
			prices = append(prices, price)
		}
	}
	return prices
}

func (p CatalogPrice) kindOrDefault() string {
	if p.Kind == "" {
		return priceKindPerUnit
	}
	return p.Kind
}

// effectiveKind classifies a price by its dimension's billing type when the License Server sends
// no kind, so a metered dimension's price is not sold as a buyer-set quantity.
func (p CatalogPrice) effectiveKind(dimensions []CatalogDimension) string {
	if kind := p.kindOrDefault(); kind != priceKindPerUnit {
		return kind
	}
	for _, dimension := range dimensions {
		if dimension.Key == p.DimensionKey {
			if dimension.BillingType == priceKindMetered {
				return priceKindMetered
			}
			break
		}
	}
	return priceKindPerUnit
}

// CatalogProductView is a product on the catalog page.
type CatalogProductView struct {
	ID           string            `json:"id"`
	Name         string            `json:"name"`
	Icon         string            `json:"icon"`
	Color        string            `json:"color"`
	Addon        bool              `json:"addon"`
	Tagline      string            `json:"tagline,omitempty"`
	Deprecated   bool              `json:"deprecated"`
	Deprecation  *Deprecation      `json:"deprecation,omitempty"`
	DisplayOrder *float64          `json:"displayOrder,omitempty"`
	Plans        []CatalogPlanView `json:"plans"`
	Includes     []string          `json:"includes"`
	Compare      []CompareRowView  `json:"compare"`
}

// CompareRowView is one comparison row, with a cell per plan tier.
type CompareRowView struct {
	Label string         `json:"label"`
	Cells map[string]any `json:"cells"`
}

// CatalogPlanView is a plan on the catalog page.
type CatalogPlanView struct {
	Tier         string           `json:"tier"`
	Name         string           `json:"name"`
	SelfServe    bool             `json:"selfServe"`
	SalesLed     bool             `json:"salesLed"`
	Trialable    bool             `json:"trialable"`
	Upgradeable  bool             `json:"upgradeable"`
	TrialDays    float64          `json:"trialDays"`
	Deprecated   bool             `json:"deprecated"`
	Deprecation  *Deprecation     `json:"deprecation,omitempty"`
	DisplayOrder *float64         `json:"displayOrder,omitempty"`
	Feature      string           `json:"feature,omitempty"`
	Base         *BasePriceView   `json:"base,omitempty"`
	Dims         []CatalogDimView `json:"dims"`
}

// BasePriceView is a plan's flat fee, in dollars.
type BasePriceView struct {
	Monthly float64 `json:"monthly"`
	Annual  float64 `json:"annual"`
}

// CatalogDimView is a priced dimension of a plan, in dollars. MeteredMonthly/MeteredAnnual say the
// matching cadence's price is a usage overage rate, not a buyer-set quantity.
type CatalogDimView struct {
	Key            string      `json:"key"`
	Label          string      `json:"label"`
	Noun           string      `json:"noun"`
	Monthly        float64     `json:"monthly"`
	Annual         float64     `json:"annual"`
	Included       int         `json:"included"`
	MeteredMonthly bool        `json:"meteredMonthly"`
	MeteredAnnual  bool        `json:"meteredAnnual"`
	Aggregation    string      `json:"aggregation,omitempty"`
	Bands          *PriceBands `json:"bands,omitempty"`
}

// PriceBands are a metered price's bands, in dollars.
type PriceBands struct {
	Mode  string      `json:"mode"`
	Tiers []PriceBand `json:"tiers"`
}

// PriceBand is one band: UpTo is inclusive and nil on the last band, UnitPrice is dollars per unit
// (fractions of a cent kept), FlatFee is charged once the band is reached.
type PriceBand struct {
	UpTo      *float64 `json:"upTo"`
	UnitPrice float64  `json:"unitPrice"`
	FlatFee   float64  `json:"flatFee"`
}

// priceBands is nil when there are no tiers. Anything but "volume" is graduated.
func priceBands(mode string, tiers []priceTier) *PriceBands {
	if len(tiers) == 0 {
		return nil
	}
	bands := &PriceBands{Mode: "graduated", Tiers: make([]PriceBand, 0, len(tiers))}
	if mode == "volume" {
		bands.Mode = "volume"
	}
	for _, tier := range tiers {
		cents, _ := strconv.ParseFloat(tier.UnitAmountDecimal, 64)
		bands.Tiers = append(bands.Tiers, PriceBand{UpTo: tier.UpTo, UnitPrice: cents / 100, FlatFee: Dollars(tier.FlatAmountCents)})
	}
	return bands
}

// View lists every paid self-serve and sales-led plan in catalog order, and comparison cells
// keyed by tier so the page can render a column per plan.
func (p *CatalogProduct) View(now time.Time) CatalogProductView {
	view := CatalogProductView{
		ID: p.ID, Name: p.Name, Icon: p.Icon, Color: p.Color, Addon: p.Addon, Tagline: p.Tagline,
		Deprecated: p.Deprecated, Deprecation: p.deprecation(now, "", ""), DisplayOrder: p.DisplayOrder,
		Plans: []CatalogPlanView{}, Includes: p.Includes, Compare: make([]CompareRowView, 0, len(p.Comparison)),
	}
	if view.Icon == "" {
		view.Icon = fallbackIcon
	}
	if view.Color == "" {
		view.Color = fallbackColor
	}
	if view.Includes == nil {
		view.Includes = []string{}
	}
	for i := range p.Plans {
		if p.Plans[i].isOffered() {
			view.Plans = append(view.Plans, p.Plans[i].view(p.Dimensions, now))
		}
	}
	for _, row := range p.Comparison {
		cells := make(map[string]any, len(row.Cells))
		for _, cell := range row.Cells {
			cells[cell.Tier] = cell.Value
		}
		view.Compare = append(view.Compare, CompareRowView{Label: row.Label, Cells: cells})
	}
	return view
}

// Metered is tracked per cadence, so a dimension priced per_unit on one cadence and metered on
// the other is not mislabelled on both. Bands come from the monthly price.
func (p *CatalogPlan) view(dimensions []CatalogDimension, now time.Time) CatalogPlanView {
	priced := map[string]*CatalogDimView{}
	bands := map[string]*PriceBands{}
	for _, price := range p.Prices {
		if tiers := priceBands(price.TiersMode, price.Tiers); tiers != nil && price.Cadence == string(CadenceMonthly) {
			bands[price.DimensionKey] = tiers
		}
		kind := price.effectiveKind(dimensions)
		if !isKnownPriceKind(kind) {
			continue
		}
		entry := priced[price.DimensionKey]
		if entry == nil {
			entry = &CatalogDimView{}
			priced[price.DimensionKey] = entry
		}
		if price.Cadence == string(CadenceAnnual) {
			entry.Annual, entry.MeteredAnnual = Dollars(price.UnitAmountCents), kind == priceKindMetered
		} else {
			entry.Monthly, entry.MeteredMonthly = Dollars(price.UnitAmountCents), kind == priceKindMetered
		}
		if price.IncludedQuantity != nil {
			entry.Included = *price.IncludedQuantity
		}
	}

	view := CatalogPlanView{
		Tier: p.Tier, Name: p.Name, SelfServe: p.SelfServe, SalesLed: p.SalesLed, Trialable: p.Trialable,
		Upgradeable: p.Upgradeable, TrialDays: p.TrialDays, Deprecated: p.Deprecated,
		Deprecation: p.deprecation(now, "", ""), DisplayOrder: p.DisplayOrder, Feature: p.Feature,
		Dims: []CatalogDimView{},
	}
	for _, dimension := range dimensions {
		entry := priced[dimension.Key]
		if entry == nil {
			continue
		}
		entry.Key, entry.Label, entry.Noun = dimension.Key, dimension.Label, dimension.Noun
		entry.Aggregation, entry.Bands = dimension.Aggregation, bands[dimension.Key]
		view.Dims = append(view.Dims, *entry)
	}
	if p.BasePriceMonthlyCents != nil || p.BasePriceAnnualCents != nil {
		view.Base = &BasePriceView{}
		if p.BasePriceMonthlyCents != nil {
			view.Base.Monthly = Dollars(*p.BasePriceMonthlyCents)
		}
		if p.BasePriceAnnualCents != nil {
			view.Base.Annual = Dollars(*p.BasePriceAnnualCents)
		}
	}
	return view
}
