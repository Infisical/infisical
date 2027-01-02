// Package models holds what Access Control knows about who holds what: memberships with their role
// assignments, additional privileges, and the attributes permission templates read.
//
// Access Control does not decide what a role means. A built-in role slug ("admin", "member") means
// whatever the owner of the scope says it means; only custom roles and privileges carry their own
// rules. So the central read model is ActorGrants: everything one actor holds at one scope, from which
// the scope owner (organizations, projects, a product) builds a permission.
package models
