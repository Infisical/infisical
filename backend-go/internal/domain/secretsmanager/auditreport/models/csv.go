package models

import (
	"regexp"
	"strconv"
	"strings"
)

// MaxRows caps one CSV; a report with more rows is delivered truncated.
const MaxRows = 100_000

// Table is one generated CSV before serialization. A cell is a string, an int, a *int or nil.
type Table struct {
	Columns   []string
	Rows      []map[string]any
	Truncated bool
}

// CapRows is how many of n rows a table keeps and whether it dropped any.
func CapRows(n int) (int, bool) {
	if n > MaxRows {
		return MaxRows, true
	}
	return n, false
}

var (
	camelBoundary  = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	fileNameBreaks = regexp.MustCompile(`[^a-z0-9]+`)
	headerAcronyms = map[string]string{"id": "ID", "ip": "IP", "url": "URL"}
)

// CSV writes the table with CRLF line breaks and humanized headers. A cell starting with a formula
// trigger is prefixed with a quote so a spreadsheet does not evaluate it.
func (t Table) CSV() []byte {
	lines := make([]string, 0, len(t.Rows)+1)
	headers := make([]string, len(t.Columns))
	for i, c := range t.Columns {
		headers[i] = csvCell(humanizeColumn(c))
	}
	lines = append(lines, strings.Join(headers, ","))
	for _, row := range t.Rows {
		cells := make([]string, len(t.Columns))
		for i, c := range t.Columns {
			cells[i] = csvCell(row[c])
		}
		lines = append(lines, strings.Join(cells, ","))
	}
	return []byte(strings.Join(lines, "\r\n"))
}

func humanizeColumn(column string) string {
	words := strings.Split(camelBoundary.ReplaceAllString(column, "$1 $2"), " ")
	for i, w := range words {
		if acronym, ok := headerAcronyms[strings.ToLower(w)]; ok {
			words[i] = acronym
		} else if w != "" {
			words[i] = strings.ToUpper(w[:1]) + w[1:]
		}
	}
	return strings.Join(words, " ")
}

func csvCell(value any) string {
	var s string
	switch v := value.(type) {
	case nil:
		return ""
	case *int:
		if v == nil {
			return ""
		}
		s = strconv.Itoa(*v)
	case int:
		s = strconv.Itoa(v)
	case string:
		s = v
	default:
		return ""
	}
	if s != "" && strings.ContainsAny(s[:1], "=+-@\t\r") {
		s = "'" + s
	}
	if strings.ContainsAny(s, "\",\r\n") {
		s = `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
	return s
}

// FileName is the attachment name for a report label: "Stale Secrets" is "stale-secrets.csv".
func FileName(label string) string {
	return strings.Trim(fileNameBreaks.ReplaceAllString(strings.ToLower(label), "-"), "-") + ".csv"
}
