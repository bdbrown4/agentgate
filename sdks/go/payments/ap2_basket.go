package payments

type basketEdge struct {
	to, reverse int
	quantity    int64
}

type basketGraph [][]basketEdge

func (g basketGraph) edge(from, to int, quantity int64) {
	forward := basketEdge{to, len(g[to]), quantity}
	back := basketEdge{from, len(g[from]), 0}
	g[from] = append(g[from], forward)
	g[to] = append(g[to], back)
}

// Match exact quantities with a capacitated bipartite flow. A requirement
// that accepts tea or bread may need to leave all tea for a second, more
// specific requirement. Neither the order of lines nor the order of choices
// changes the answer. Quantities never expand into individual units.
func matchesBasket(actual, permitted any) bool {
	items, _ := actual.([]any)
	needs, _ := permitted.([]any)
	if len(items) == 0 || len(needs) == 0 {
		return false
	}
	quantity := func(line object) int64 {
		if raw, has := line["quantity"]; has {
			n, _ := ap2Int(raw)
			return n
		}
		return 1
	}
	var count, required int64
	pool := map[string]int64{}
	for _, v := range items {
		l := asObject(v)
		id, n := asString(l["id"]), quantity(l)
		if id == "" || n <= 0 || count > MaxMinor-n {
			return false
		}
		pool[id] += n
		count += n
	}
	source, sink := 0, len(needs)+len(pool)+1
	graph := make(basketGraph, sink+1)
	nodes := map[string]int{}
	for id, n := range pool {
		i := len(needs) + len(nodes) + 1
		nodes[id] = i
		graph.edge(i, sink, n)
	}
	for i, v := range needs {
		l := asObject(v)
		n := quantity(l)
		if n <= 0 || required > MaxMinor-n {
			return false
		}
		required += n
		graph.edge(source, i+1, n)
		choices, _ := l["acceptable_items"].([]any)
		for _, raw := range choices {
			id := asString(asObject(raw)["id"])
			if id == "" {
				return false
			}
			if node, ok := nodes[id]; ok {
				graph.edge(i+1, node, n)
			}
		}
	}
	return required == count && graph.satisfies(source, sink, count)
}

func (g basketGraph) satisfies(source, sink int, left int64) bool {
	level, next := make([]int, len(g)), make([]int, len(g))
	var send func(int, int64) int64
	send = func(node int, quantity int64) int64 {
		if node == sink {
			return quantity
		}
		for next[node] < len(g[node]) {
			e := &g[node][next[node]]
			if e.quantity > 0 && level[e.to] == level[node]+1 {
				if used := send(e.to, min(quantity, e.quantity)); used > 0 {
					e.quantity -= used
					g[e.to][e.reverse].quantity += used
					return used
				}
			}
			next[node]++
		}
		return 0
	}
	queue := make([]int, 0, len(g))
	for left > 0 {
		clear(level)
		clear(next)
		level[source] = 1
		queue = append(queue[:0], source)
		for i := 0; i < len(queue); i++ {
			node := queue[i]
			for _, e := range g[node] {
				if e.quantity > 0 && level[e.to] == 0 {
					level[e.to] = level[node] + 1
					queue = append(queue, e.to)
				}
			}
		}
		if level[sink] == 0 {
			return false
		}
		for left > 0 {
			sent := send(source, left)
			if sent == 0 {
				break
			}
			left -= sent
		}
	}
	return true
}
