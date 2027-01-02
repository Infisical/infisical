// Package models holds the billing rules: what is sold and how it is priced, what a purchase
// declares, and how the License Server's records read on the billing page.
//
// Billing owns no tables. The License Server holds the subscription, catalog and trials; License
// holds the plan and the meters. So there are no stores here, and no Restore constructors that
// read rows: these types are built from License Server answers and from request input.
//
// The catalog and subscription types carry JSON tags, unlike other model packages: they are the
// License Server's records and the billing page's read models, so the wire shape is what they are.
package models
