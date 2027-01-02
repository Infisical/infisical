package models

// Dollars converts the License Server's cents to the dollars every billing page shows.
func Dollars(cents float64) float64 { return cents / 100 }

// DollarsOrNil keeps "not priced" (nil) apart from "free" (0).
func DollarsOrNil(cents *float64) *float64 {
	if cents == nil {
		return nil
	}
	dollars := Dollars(*cents)
	return &dollars
}
