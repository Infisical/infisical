package service

import (
	"bytes"
	"encoding/json"
	"strconv"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
)

// bufferedEvent is one aggregated event as it is stored in a shard.
type bufferedEvent struct {
	DistinctID       string         `json:"distinctId"`
	Event            string         `json:"event"`
	Properties       map[string]any `json:"properties"`
	OrganizationID   string         `json:"organizationId"`
	OrganizationName string         `json:"organizationName,omitempty"`
}

// aggregationGroup is what one published "<event> aggregated" event is built from: every buffered
// event of one actor, org and breakdown value combination.
type aggregationGroup struct {
	key              string
	distinctID       string
	organizationID   string
	organizationName string
	breakdownValues  map[string]string
	count            int
	properties       map[string]any
	// secretsByChannel is kept only for secrets pulled.
	secretsByChannel map[string]float64
}

// groupSet keeps groups in the order they were first seen, so a replayed range publishes in the same order.
type groupSet struct {
	byKey map[string]*aggregationGroup
	order []*aggregationGroup
}

func newGroupSet() *groupSet { return &groupSet{byKey: map[string]*aggregationGroup{}} }

func decodeBufferedEvent(payload string) (bufferedEvent, error) {
	var event bufferedEvent
	decoder := json.NewDecoder(bytes.NewReader([]byte(payload)))
	// Numbers keep their text, so a value used as a histogram key reads as it was written.
	decoder.UseNumber()
	err := decoder.Decode(&event)
	return event, err
}

// propertyText is the text a property value is counted under.
func propertyText(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case bool:
		return strconv.FormatBool(v)
	case nil:
		return "null"
	default:
		encoded, err := json.Marshal(v)
		if err != nil {
			return ""
		}
		return string(encoded)
	}
}

// groupKeyPart length-prefixes a value so two values cannot run together and merge groups.
func groupKeyPart(value any) string {
	if value == nil {
		return "-"
	}
	text := propertyText(value)
	return strconv.Itoa(len([]rune(text))) + ":" + text
}

// fold adds an event that occurred occurrences times.
func (g *groupSet) fold(eventType models.Event, event bufferedEvent, occurrences int) {
	dimensions := eventType.BreakdownDimensions()

	var organizationID any
	if event.OrganizationID != "" {
		organizationID = event.OrganizationID
	}
	key := groupKeyPart(event.DistinctID) + groupKeyPart(organizationID)
	for _, dimension := range dimensions {
		key += groupKeyPart(event.Properties[dimension])
	}

	group := g.byKey[key]
	if group == nil {
		group = &aggregationGroup{
			key: key, distinctID: event.DistinctID,
			organizationID: event.OrganizationID, organizationName: event.OrganizationName,
			breakdownValues: map[string]string{}, properties: map[string]any{},
		}
		for _, dimension := range dimensions {
			if value := event.Properties[dimension]; value != nil {
				group.breakdownValues[dimension] = propertyText(value)
			}
		}
		g.byKey[key] = group
		g.order = append(g.order, group)
	}

	group.count += occurrences
	foldProperties(group.properties, event.Properties, occurrences, dimensions)

	if eventType == models.EventSecretPulled && event.Properties != nil {
		channel, ok := event.Properties["channel"].(string)
		if !ok || channel == "" {
			channel = "unknown"
		}
		if group.secretsByChannel == nil {
			group.secretsByChannel = map[string]float64{}
		}
		group.secretsByChannel[channel] += numberOf(event.Properties["numberOfSecrets"]) * float64(occurrences)
	}
}

func numberOf(value any) float64 {
	switch v := value.(type) {
	case json.Number:
		n, _ := v.Float64()
		return n
	case float64:
		return v
	case int:
		return float64(v)
	case int64:
		return float64(v)
	}
	return 0
}

// foldProperties sums numbers and counts every other value, so the aggregate says how often each
// value was seen: {"environment": {"prod": 12, "dev": 3}}.
func foldProperties(target, properties map[string]any, occurrences int, exclude []string) {
	for key, value := range properties {
		if contains(exclude, key) {
			continue
		}
		switch v := value.(type) {
		case nil:
		case json.Number:
			existing, _ := target[key].(float64)
			n, _ := v.Float64()
			target[key] = existing + n*float64(occurrences)
		case []any:
			counts := countsAt(target, key)
			for _, item := range v {
				counts[propertyText(item)] += occurrences
			}
		case map[string]any:
			counts := countsAt(target, key)
			for _, field := range v {
				counts[propertyText(field)] += occurrences
			}
		default:
			text := propertyText(v)
			switch existing := target[key].(type) {
			case map[string]int:
				existing[text] += occurrences
			case float64:
				if existing == 0 {
					target[key] = map[string]int{text: occurrences}
				} else {
					// A key that held a number and now holds text: the number becomes one sighting.
					target[key] = map[string]int{strconv.FormatFloat(existing, 'f', -1, 64): 1, text: occurrences}
				}
			default:
				target[key] = map[string]int{text: occurrences}
			}
		}
	}
}

func countsAt(target map[string]any, key string) map[string]int {
	counts, ok := target[key].(map[string]int)
	if !ok {
		counts = map[string]int{}
		target[key] = counts
	}
	return counts
}

func contains(list []string, item string) bool {
	for _, candidate := range list {
		if candidate == item {
			return true
		}
	}
	return false
}
