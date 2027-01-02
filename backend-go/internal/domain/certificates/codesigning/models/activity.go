package models

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
)

// MaxActivitySigners is how many signers an activity chart draws, and how many signer IDs a caller may request.
const MaxActivitySigners = 7

// ActivityRange is how far back signing activity is counted.
type ActivityRange string

const (
	ActivityRangeSevenDays  ActivityRange = "7d"
	ActivityRangeThirtyDays ActivityRange = "30d"
	ActivityRangeSixMonths  ActivityRange = "6m"
)

func (r ActivityRange) daysBack() int {
	switch r {
	case ActivityRangeSevenDays:
		return 7
	case ActivityRangeSixMonths:
		return 180
	default:
		return 30
	}
}

// ActivityOrderBy is what signers are ranked by in a by-signer activity report.
type ActivityOrderBy string

const (
	ActivityOrderByTotal  ActivityOrderBy = "total"
	ActivityOrderByFailed ActivityOrderBy = "failed"
)

// ActivityWindow is the span activity is counted over: daily buckets from midnight daysBack ago, or monthly
// buckets from the first of that month for ranges past 30 days.
type ActivityWindow struct {
	Start time.Time
	End   time.Time
	Daily bool
}

func NewActivityWindow(r ActivityRange, now time.Time) ActivityWindow {
	now = now.UTC()
	days := r.daysBack()
	start := time.Date(now.Year(), now.Month(), now.Day()-days, 0, 0, 0, 0, time.UTC)
	daily := days <= 30
	if !daily {
		start = time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, time.UTC)
	}
	return ActivityWindow{Start: start, End: now, Daily: daily}
}

// TruncUnit and PeriodFormat are the Postgres date_trunc unit and to_char format of the window's buckets.
func (w ActivityWindow) TruncUnit() string {
	if w.Daily {
		return "day"
	}
	return "month"
}

func (w ActivityWindow) PeriodFormat() string {
	if w.Daily {
		return "YYYY-MM-DD"
	}
	return "YYYY-MM"
}

// Periods lists every bucket label of the window, oldest first.
func (w ActivityWindow) Periods() []string {
	var out []string
	for cursor := w.Start; !cursor.After(w.End); {
		month := fmt.Sprintf("%04d-%02d", cursor.Year(), int(cursor.Month()))
		if w.Daily {
			out = append(out, fmt.Sprintf("%s-%02d", month, cursor.Day()))
			cursor = cursor.AddDate(0, 0, 1)
		} else {
			out = append(out, month)
			cursor = cursor.AddDate(0, 1, 0)
		}
	}
	return out
}

// ActivityCount is how many signing operations succeeded, and how many failed or were denied.
type ActivityCount struct {
	Success int
	Failed  int
}

func (c ActivityCount) Total() int { return c.Success + c.Failed }

// PeriodActivity is the activity in one bucket.
type PeriodActivity struct {
	Period string
	ActivityCount
}

// SignerPeriodActivity is one signer's activity in one bucket.
type SignerPeriodActivity struct {
	SignerID uuid.UUID
	Period   string
	ActivityCount
}

// SignerName names a signer in an activity report.
type SignerName struct {
	ID   uuid.UUID
	Name string
}

// ActivityTrend fills every bucket of the window from the per-period counts, zero where nothing was signed.
func ActivityTrend(w ActivityWindow, counts map[string]ActivityCount) []PeriodActivity {
	periods := w.Periods()
	out := make([]PeriodActivity, len(periods))
	for i, period := range periods {
		out[i] = PeriodActivity{Period: period, ActivityCount: counts[period]}
	}
	return out
}

// SignerTotal is a signer's activity over the whole window.
type SignerTotal struct {
	SignerID   uuid.UUID
	SignerName string
	ActivityCount
}

// ChartedPeriod is one bucket of the by-signer chart: a count per charted signer and one for every other signer.
type ChartedPeriod struct {
	Period       string
	SignerCounts map[uuid.UUID]int
	OtherCount   int
}

// SignerActivity is the by-signer activity report.
type SignerActivity struct {
	SignerTotals []SignerTotal
	Periods      []ChartedPeriod
}

// NewSignerActivity ranks the signers by orderBy, then by total, then by name, and charts every requested signer,
// or the first MaxActivitySigners-1 with the rest summed as other when more than MaxActivitySigners are readable.
func NewSignerActivity(w ActivityWindow, signers []SignerName, rows []SignerPeriodActivity, requested bool, orderBy ActivityOrderBy, descending bool) SignerActivity {
	totals := make([]SignerTotal, len(signers))
	for i, s := range signers {
		totals[i] = SignerTotal{SignerID: s.ID, SignerName: s.Name}
		for _, row := range rows {
			if row.SignerID == s.ID {
				totals[i].Success += row.Success
				totals[i].Failed += row.Failed
			}
		}
	}
	sortValue := func(c ActivityCount) int {
		if orderBy == ActivityOrderByFailed {
			return c.Failed
		}
		return c.Total()
	}
	direction := 1
	if descending {
		direction = -1
	}
	sort.SliceStable(totals, func(i, j int) bool {
		a, b := totals[i], totals[j]
		if d := direction * (sortValue(a.ActivityCount) - sortValue(b.ActivityCount)); d != 0 {
			return d < 0
		}
		if d := direction * (a.Total() - b.Total()); d != 0 {
			return d < 0
		}
		return compareNames(a.SignerName, b.SignerName) < 0
	})

	charted := len(totals)
	if !requested && charted > MaxActivitySigners {
		charted = MaxActivitySigners - 1
	}
	chartedIDs := make(map[uuid.UUID]bool, charted)
	for _, t := range totals[:charted] {
		chartedIDs[t.SignerID] = true
	}

	periods := w.Periods()
	out := SignerActivity{SignerTotals: totals, Periods: make([]ChartedPeriod, len(periods))}
	for i, period := range periods {
		p := ChartedPeriod{Period: period, SignerCounts: make(map[uuid.UUID]int, charted)}
		for id := range chartedIDs {
			p.SignerCounts[id] = 0
		}
		for _, row := range rows {
			if row.Period != period {
				continue
			}
			if chartedIDs[row.SignerID] {
				p.SignerCounts[row.SignerID] += row.Total()
			} else {
				p.OtherCount += row.Total()
			}
		}
		out.Periods[i] = p
	}
	return out
}

// compareNames approximates String.prototype.localeCompare: case-insensitive first, then case-sensitive.
func compareNames(a, b string) int {
	if c := strings.Compare(strings.ToLower(a), strings.ToLower(b)); c != 0 {
		return c
	}
	return strings.Compare(a, b)
}
