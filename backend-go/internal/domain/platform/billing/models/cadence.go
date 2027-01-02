package models

// Cadence is how often a line bills.
type Cadence string

const (
	CadenceMonthly Cadence = "monthly"
	CadenceAnnual  Cadence = "annual"
)

// CadenceOrMonthly reads anything but "annual" as monthly, the License Server's default.
func CadenceOrMonthly(cadence string) Cadence {
	if cadence == string(CadenceAnnual) {
		return CadenceAnnual
	}
	return CadenceMonthly
}

// CadenceOrNil is a subscription dimension's cadence; "" or anything unknown is nil.
func CadenceOrNil(cadence string) *Cadence {
	switch Cadence(cadence) {
	case CadenceAnnual, CadenceMonthly:
		known := Cadence(cadence)
		return &known
	default:
		return nil
	}
}
