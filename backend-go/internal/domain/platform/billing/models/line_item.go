package models

// CountedDimension is the org's present count for one per-unit price of a plan. Present is nil
// when nothing meters the dimension.
type CountedDimension struct {
	DimensionKey string
	Present      *int
	Included     int
}

// LineItem is what one product line asks the License Server to charge for, so a preview and the
// charge match what the org has.
type LineItem struct {
	PlanTier string
	// Quantities are committed units, annual only; nil on monthly, where the License Server ignores them.
	Quantities map[string]int
	// DeclaredUsage is what the org uses now, for the dimensions that are metered. It never takes
	// a commitment; the License Server floors the rest.
	DeclaredUsage map[string]int
}

// LineItemFromUsage seeds a line with live usage. An annual commitment takes the buyer's entered
// commitment, else the present count, else the included floor, so an annual line still prices.
func LineItemFromUsage(planTier string, cadence Cadence, counted []CountedDimension, committed map[string]int) LineItem {
	item := LineItem{PlanTier: planTier, DeclaredUsage: map[string]int{}}
	if cadence == CadenceAnnual {
		item.Quantities = map[string]int{}
	}
	for _, dimension := range counted {
		if dimension.Present != nil {
			item.DeclaredUsage[dimension.DimensionKey] = *dimension.Present
		}
		if cadence != CadenceAnnual {
			continue
		}
		quantity := dimension.Included
		if dimension.Present != nil {
			quantity = *dimension.Present
		}
		if entered, ok := committed[dimension.DimensionKey]; ok {
			quantity = entered
		}
		item.Quantities[dimension.DimensionKey] = quantity
	}
	return item
}
