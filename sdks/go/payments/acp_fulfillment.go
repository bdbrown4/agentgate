package payments

import (
	"context"
	"slices"
)

// ACPFulfillmentSelection identifies an advertised option chosen at checkout.
// ItemIDs is empty when the buyer selected an option for the whole cart.
type ACPFulfillmentSelection struct {
	OptionID string
	Type     string
	ItemIDs  []string
}

func fulfillmentSelections(raw []any, offered []object, items []ACPItem) ([]ACPFulfillmentSelection, error) {
	selected := make([]ACPFulfillmentSelection, 0, len(raw))
	known := map[string]bool{}
	for _, item := range items {
		known[item.ID] = true
	}
	used := map[string]bool{}
	assigned := map[string]bool{}
	for _, choice := range raw {
		id, legacy := choice.(string)
		var kind string
		var part object
		if !legacy {
			v := asObject(choice)
			kind = asString(v["type"])
			part = asObject(v[kind])
			if kind == "" || part == nil {
				return nil, errPrice
			}
			id = asString(part["option_id"])
		}
		if id == "" || used[id] {
			return nil, errPrice
		}
		used[id] = true
		var option object
		for _, o := range offered {
			if o["id"] == id {
				if option != nil {
					return nil, errPrice
				}
				option = o
			}
		}
		if option == nil || !legacy && option["type"] != kind {
			return nil, errPrice
		}
		selection := ACPFulfillmentSelection{OptionID: id, Type: asString(option["type"])}
		if list, has := part["item_ids"]; has {
			ids, ok := list.([]any)
			if !ok || len(ids) == 0 {
				return nil, errPrice
			}
			for _, rawID := range ids {
				itemID := asString(rawID)
				if !known[itemID] || assigned[itemID] {
					return nil, errPrice
				}
				assigned[itemID] = true
				selection.ItemIDs = append(selection.ItemIDs, itemID)
			}
		}
		selected = append(selected, selection)
	}
	return selected, nil
}

func (m *ACPMerchantHost) calculate(ctx context.Context, lines []ACPPricedItem, selected []ACPFulfillmentSelection, offered []object) (ACPTotals, error) {
	if m.TotalsWithFulfillment != nil {
		return m.TotalsWithFulfillment(ctx, slices.Clone(lines), selected)
	}
	// A legacy totals callback cannot distinguish two differently priced
	// options. Only a single fixed default can safely use that callback.
	if len(selected) != 0 && len(offered) != 1 {
		return ACPTotals{}, errPrice
	}
	return m.Totals(ctx, slices.Clone(lines))
}
