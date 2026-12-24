package gateway

import (
	_ "embed"
	"encoding/json"
	"slices"
	"sort"
	"strconv"
	"sync"
	"unicode/utf16"
)

// Property intervals are scalar ranges from Unicode 17. Load them only if a
// schema uses \p or \P. No remote table, dynamic code or host regex is needed.
//
//go:embed unicode-17.json
var propertyData []byte

type propertySets struct {
	Aliases map[string]int `json:"aliases"`
	Ranges  [][]int        `json:"ranges"`
}

var propertyTable = sync.OnceValue(func() propertySets {
	var result propertySets
	if json.Unmarshal(propertyData, &result) != nil {
		return propertySets{}
	}
	return result
})

func schemaUnits(s string) int {
	n := 0
	for _, ch := range s {
		n += utf16.RuneLen(ch)
	}
	return n
}

type runeTest func(rune) bool
type patternStep func([]rune, []bool) []bool
type schemaPattern struct{ run patternStep }

func (m schemaPattern) matches(s string) bool {
	chars := []rune(s)
	starts := make([]bool, len(chars)+1)
	for i := range starts {
		starts[i] = true
	}
	return slices.Contains(m.run(chars, starts), true)
}

func schemaWord(r rune) bool {
	return r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_'
}
func schemaWhitespace(r rune) bool {
	switch r {
	case 9, 10, 11, 12, 13, 32, 160, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}
func anchorStep(token rune) patternStep {
	return func(chars []rune, starts []bool) []bool {
		ends := make([]bool, len(starts))
		switch token {
		case '^':
			ends[0] = starts[0]
		case '$':
			ends[len(chars)] = starts[len(chars)]
		default:
			before := false
			for i, active := range starts {
				after := i < len(chars) && schemaWord(chars[i])
				ends[i] = active && (before != after) == (token == 'b')
				before = after
			}
		}
		return ends
	}
}

// Track the latest reachable start in the current matching run. A count
// such as {1,100000} never expands into a repeated program.
func repeatStep(test runeTest, lo, hi int) patternStep {
	return func(chars []rune, starts []bool) []bool {
		ends := make([]bool, len(starts))
		begin, latest := 0, -1
		for i := range starts {
			if i > 0 && !test(chars[i-1]) {
				begin = i
			}
			if i >= lo && starts[i-lo] {
				latest = i - lo
			}
			ends[i] = latest >= begin && latest >= i-hi
		}
		return ends
	}
}

type patternParser struct {
	input   []rune
	pos     int
	invalid bool
}

func (p *patternParser) peek(offset int) rune {
	if p.invalid || p.pos+offset >= len(p.input) {
		return -1
	}
	return p.input[p.pos+offset]
}
func (p *patternParser) next() rune {
	ch := p.peek(0)
	if ch < 0 {
		p.invalid = true
	} else {
		p.pos++
	}
	return ch
}
func (p *patternParser) eat(c rune) bool {
	if p.peek(0) != c {
		return false
	}
	p.pos++
	return true
}
func (p *patternParser) number(base, width int) uint64 {
	start := p.pos
	for width == 0 || p.pos-start < width {
		ch := p.peek(0)
		if !(ch >= '0' && ch <= '9' || base == 16 && (ch >= 'a' && ch <= 'f' || ch >= 'A' && ch <= 'F')) {
			break
		}
		p.pos++
	}
	n, err := strconv.ParseUint(string(p.input[start:p.pos]), base, 53)
	if err != nil || width != 0 && p.pos-start != width {
		p.invalid = true
		return 0
	}
	return n
}
func (p *patternParser) character(bracket bool) (rune, runeTest) {
	c := p.next()
	if c != '\\' {
		if !bracket && slices.Contains([]rune("*+?{}]"), c) {
			p.invalid = true
		}
		return c, nil
	}
	c = p.next()
	switch c {
	case '^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/':
		return c, nil
	case '-':
		if bracket {
			return '-', nil
		}
	case 'b':
		if bracket {
			return 8, nil
		}
	case 'n':
		return 10, nil
	case 'r':
		return 13, nil
	case 't':
		return 9, nil
	case 'f':
		return 12, nil
	case 'v':
		return 11, nil
	case '0':
		return 0, nil
	case 'c':
		l := p.next()
		if l >= 'a' && l <= 'z' || l >= 'A' && l <= 'Z' {
			return l % 32, nil
		}
	case 'x':
		return rune(p.number(16, 2)), nil
	case 'u':
		if p.eat('{') {
			value := p.number(16, 0)
			if value > 0x10ffff || !p.eat('}') {
				p.invalid = true
				return 0, nil
			}
			return rune(value), nil
		}
		head := rune(p.number(16, 4))
		if head >= 0xd800 && head <= 0xdbff && p.peek(0) == '\\' && p.peek(1) == 'u' && p.peek(2) != '{' {
			saved := p.pos
			p.pos += 2
			low := rune(p.number(16, 4))
			if low >= 0xdc00 && low <= 0xdfff {
				return utf16.DecodeRune(head, low), nil
			}
			p.pos = saved
		}
		return head, nil
	case 'p', 'P':
		if !p.eat('{') {
			break
		}
		start := p.pos
		for p.peek(0) >= 0 && p.peek(0) != '}' {
			p.pos++
		}
		label := string(p.input[start:p.pos])
		data := propertyTable()
		index, ok := data.Aliases[label]
		if !ok || !p.eat('}') {
			break
		}
		edges := data.Ranges[index]
		return -1, func(value rune) bool {
			i := sort.Search(len(edges), func(i int) bool { return edges[i] > int(value) })
			return (i%2 == 1) == (c == 'p')
		}
	case 'd', 'D', 'w', 'W', 's', 'S':
		test := runeTest(schemaWord)
		if c == 'd' || c == 'D' {
			test = func(ch rune) bool { return ch >= '0' && ch <= '9' }
		}
		if c == 's' || c == 'S' {
			test = schemaWhitespace
		}
		if c >= 'A' && c <= 'Z' {
			return -1, func(v rune) bool { return !test(v) }
		}
		return -1, test
	}
	p.invalid = true
	return 0, nil
}
func asTest(c rune, test runeTest) runeTest {
	if test != nil {
		return test
	}
	return func(v rune) bool { return c == v }
}
func (p *patternParser) atom() runeTest {
	if p.eat('.') {
		return func(c rune) bool { return c != '\n' && c != '\r' && c != 0x2028 && c != 0x2029 }
	}
	if !p.eat('[') {
		return asTest(p.character(false))
	}
	negate := p.eat('^')
	var tests []runeTest
	for !p.invalid && !p.eat(']') {
		low, match := p.character(true)
		if p.peek(1) != ']' && p.eat('-') {
			high, other := p.character(true)
			if match != nil || other != nil || low > high {
				p.invalid = true
				break
			}
			tests = append(tests, func(value rune) bool { return value >= low && value <= high })
		} else {
			tests = append(tests, asTest(low, match))
		}
	}
	return func(c rune) bool {
		for _, test := range tests {
			if test(c) {
				return !negate
			}
		}
		return negate
	}
}

func (p *patternParser) repetition() patternStep {
	match := p.atom()
	const beyond = 4097
	if p.eat('{') {
		lo := p.number(10, 0)
		hi := lo
		if p.eat(',') {
			hi = 1<<53 - 1
			if p.peek(0) != '}' {
				hi = p.number(10, 0)
			}
		}
		if lo > hi || !p.eat('}') {
			p.invalid = true
		}
		p.eat('?')
		return repeatStep(match, int(min(lo, beyond)), int(min(hi, beyond)))
	}
	switch p.peek(0) {
	case '?', '+', '*':
		ch := p.next()
		p.eat('?')
		lo, hi := 0, beyond
		if ch == '+' {
			lo = 1
		}
		if ch == '?' {
			hi = 1
		}
		return repeatStep(match, lo, hi)
	}
	return repeatStep(match, 1, 1)
}
func (p *patternParser) parse(depth int) patternStep {
	if depth > 64 {
		p.invalid = true
		return nil
	}
	choices := [][]patternStep{{}}
	for p.peek(0) >= 0 && p.peek(0) != ')' {
		var step patternStep
		switch {
		case p.eat('|'):
			choices = append(choices, nil)
			continue
		case p.eat('('):
			if p.eat('?') && !p.eat(':') {
				p.invalid = true
				return nil
			}
			step = p.parse(depth + 1)
		case p.peek(0) == '^' || p.peek(0) == '$':
			step = anchorStep(p.next())
		case p.peek(0) == '\\' && (p.peek(1) == 'b' || p.peek(1) == 'B'):
			p.pos++
			step = anchorStep(p.next())
		default:
			step = p.repetition()
		}
		last := len(choices) - 1
		choices[last] = append(choices[last], step)
	}
	if depth > 0 {
		if !p.eat(')') || p.peek(0) == '+' || p.peek(0) == '*' || p.peek(0) == '{' {
			p.invalid = true
			return nil
		}
		if p.eat('?') {
			choices = append(choices, nil)
			p.eat('?')
		}
	} else if p.peek(0) >= 0 {
		p.invalid = true
		return nil
	}
	return func(chars []rune, starts []bool) []bool {
		ends := make([]bool, len(starts))
		for _, chain := range choices {
			current := starts
			for _, step := range chain {
				current = step(chars, current)
				if !slices.Contains(current, true) {
					break
				}
			}
			for i, reachable := range current {
				ends[i] = ends[i] || reachable
			}
		}
		return ends
	}
}

func compileSchemaPattern(raw string) (schemaPattern, error) {
	if schemaUnits(raw) > 512 {
		return schemaPattern{}, errInvalid
	}
	p := patternParser{input: []rune(raw)}
	run := p.parse(0)
	if p.invalid {
		return schemaPattern{}, errInvalid
	}
	return schemaPattern{run}, nil
}
