package auditlog

import "slices"

// EventClass groups event types so an organization can switch whole groups on or off.
type EventClass string

const (
	EventClassManagement     EventClass = "management"
	EventClassAuthentication EventClass = "authentication"
	EventClassAuthorization  EventClass = "authorization"
	EventClassDataAccess     EventClass = "data-access"
)

// EventClasses lists every class in the order settings show them.
var EventClasses = []EventClass{
	EventClassManagement, EventClassDataAccess, EventClassAuthentication, EventClassAuthorization,
}

// ConfigurableEventClasses are the classes an organization or project can switch.
var ConfigurableEventClasses = []EventClass{EventClassAuthentication, EventClassAuthorization}

// IsKnown reports whether c is one of the four classes.
func (c EventClass) IsKnown() bool { return slices.Contains(EventClasses, c) }

// IsAlwaysRecorded reports whether the class cannot be switched off.
func (c EventClass) IsAlwaysRecorded() bool {
	return c == EventClassManagement || c == EventClassDataAccess
}

// EnabledByDefault is whether the class is recorded when no setting says otherwise.
func (c EventClass) EnabledByDefault() bool { return c != EventClassAuthorization }

var eventTypeToClass = func() map[EventType]EventClass {
	classes := make(map[EventType]EventClass)
	for _, t := range explicitManagementEventTypes {
		classes[t] = EventClassManagement
	}
	for _, t := range authenticationEventTypes {
		classes[t] = EventClassAuthentication
	}
	for _, t := range authorizationEventTypes {
		classes[t] = EventClassAuthorization
	}
	for _, t := range dataAccessEventTypes {
		classes[t] = EventClassDataAccess
	}
	return classes
}()

// ClassOf is the class an event type belongs to. Anything not listed elsewhere, including a type
// this build does not know, is a management event.
func ClassOf(eventType EventType) EventClass {
	if class, ok := eventTypeToClass[eventType]; ok {
		return class
	}
	return EventClassManagement
}

// EventTypesOf lists the catalog's event types in the given classes.
func EventTypesOf(classes []EventClass) []EventType {
	var types []EventType
	for _, class := range classes {
		for _, t := range AllEventTypes {
			if ClassOf(t) == class {
				types = append(types, t)
			}
		}
	}
	return types
}

// EventClassFilter narrows a query to some classes: either the types to include or the types to exclude.
type EventClassFilter struct {
	EventTypes        []EventType
	ExcludeEventTypes []EventType
}

// ResolveEventClassFilter turns a class selection, and an optional type selection within it, into a
// type filter. It returns nil when nothing can match. Selections that include management exclude
// the other classes' types instead, so event types this build does not know still match.
func ResolveEventClassFilter(classes []EventClass, eventTypes []EventType) *EventClassFilter {
	if len(eventTypes) > 0 {
		var matching []EventType
		for _, t := range eventTypes {
			if slices.Contains(classes, ClassOf(t)) {
				matching = append(matching, t)
			}
		}
		if len(matching) == 0 {
			return nil
		}
		return &EventClassFilter{EventTypes: matching}
	}
	if slices.Contains(classes, EventClassManagement) {
		var excluded []EventClass
		for _, class := range EventClasses {
			if !slices.Contains(classes, class) {
				excluded = append(excluded, class)
			}
		}
		return &EventClassFilter{ExcludeEventTypes: EventTypesOf(excluded)}
	}
	return &EventClassFilter{EventTypes: EventTypesOf(classes)}
}

var knownEventTypes = func() map[EventType]struct{} {
	known := make(map[EventType]struct{}, len(AllEventTypes))
	for _, eventType := range AllEventTypes {
		known[eventType] = struct{}{}
	}
	return known
}()

// IsKnown reports whether this build's catalog has the event type.
func (t EventType) IsKnown() bool {
	_, ok := knownEventTypes[t]
	return ok
}
