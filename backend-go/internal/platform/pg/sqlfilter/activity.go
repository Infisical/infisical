package sqlfilter

import (
	"fmt"
	"time"
)

// ActivityWindow is the time range of an activity chart and its bucket size.
type ActivityWindow struct {
	Start    time.Time
	End      time.Time
	UseDaily bool
}

// NewActivityWindow covers the last daysBack days up to now, from midnight in now's location.
// Up to 30 days are bucketed per day; longer windows start on the first of the month and are
// bucketed per month.
func NewActivityWindow(now time.Time, daysBack int) ActivityWindow {
	start := time.Date(now.Year(), now.Month(), now.Day()-daysBack, 0, 0, 0, 0, now.Location())
	useDaily := daysBack <= 30
	if !useDaily {
		start = time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, now.Location())
	}
	return ActivityWindow{Start: start, End: now, UseDaily: useDaily}
}

// SelectPeriod is the select expression that buckets a timestamp column into the window's periods,
// aliased "period": YYYY-MM-DD per day, YYYY-MM per month.
func (w ActivityWindow) SelectPeriod(table, column string) string {
	unit, format := "month", "YYYY-MM"
	if w.UseDaily {
		unit, format = "day", "YYYY-MM-DD"
	}
	return fmt.Sprintf(`to_char(date_trunc('%s', %s), '%s') as period`, unit, Column(table+"."+column), format)
}

// Periods lists every period label of the window in order, including the ones with no activity,
// so a chart has a point for each.
func (w ActivityWindow) Periods() []string {
	var periods []string
	for cursor := w.Start; !cursor.After(w.End); {
		if w.UseDaily {
			periods = append(periods, cursor.Format("2006-01-02"))
			cursor = cursor.AddDate(0, 0, 1)
		} else {
			periods = append(periods, cursor.Format("2006-01"))
			cursor = cursor.AddDate(0, 1, 0)
		}
	}
	return periods
}
