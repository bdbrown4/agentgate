//! Unicode matcher for the gateway's bounded pattern subset. Each step consumes
//! a set of possible start positions and computes all reachable end positions.
//! No backtracking or expansion of counted repetitions is needed.
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

type Parsed<T> = Result<T, ()>;
const BEYOND: usize = 4097;

#[derive(Deserialize)]
struct PropertySets {
    aliases: HashMap<String, usize>,
    ranges: Vec<Vec<u32>>,
}
static PROPERTIES: LazyLock<PropertySets> = LazyLock::new(|| {
    serde_json::from_slice(include_bytes!("unicode-17.json"))
        .expect("bundled Unicode property table")
});

fn word(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}
fn space(ch: char) -> bool {
    matches!(ch as u32, 9..=13|32|160|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}

enum Atom {
    Value(u32),
    Range(u32, u32),
    Predefined(char),
    Property(&'static [u32], bool),
    Class(Vec<Atom>, bool),
}
impl Atom {
    fn accepts(&self, c: char) -> bool {
        let cp = c as u32;
        match self {
            Self::Value(n) => *n == cp,
            Self::Range(low, high) => (*low..=*high).contains(&cp),
            Self::Predefined(symbol) => match symbol {
                '.' => !matches!(cp, 10 | 13 | 0x2028 | 0x2029),
                's' | 'S' => space(c) == (*symbol == 's'),
                'd' | 'D' => c.is_ascii_digit() == (*symbol == 'd'),
                _ => word(c) == (*symbol == 'w'),
            },
            Self::Property(edges, positive) => {
                (edges.partition_point(|bound| *bound <= cp) % 2 == 1) == *positive
            }
            Self::Class(alternatives, negated) => {
                alternatives.iter().any(|test| test.accepts(c)) != *negated
            }
        }
    }
}
enum Step {
    Anchor(char),
    Repeat(Atom, usize, usize),
    Group(Pattern),
}
impl Step {
    fn apply(&self, chars: &[char], starts: &[bool]) -> Vec<bool> {
        let mut ends = vec![false; starts.len()];
        match self {
            Self::Anchor('^') => ends[0] = starts[0],
            Self::Anchor('$') => ends[chars.len()] = starts[chars.len()],
            Self::Anchor(symbol) => {
                let mut before = false;
                for (i, start) in starts.iter().enumerate() {
                    let after = chars.get(i).is_some_and(|c| word(*c));
                    ends[i] = *start && ((before != after) == (*symbol == 'b'));
                    before = after;
                }
            }
            Self::Repeat(test, min, max) => {
                let mut begin = 0;
                let mut latest = None;
                for (i, end) in ends.iter_mut().enumerate() {
                    if i > 0 && !test.accepts(chars[i - 1]) {
                        begin = i;
                    }
                    if i >= *min && starts[i - *min] {
                        latest = Some(i - *min);
                    }
                    *end = latest.is_some_and(|j| j >= begin && j + max >= i);
                }
            }
            Self::Group(group) => return group.run(chars, starts),
        }
        ends
    }
}

pub(super) struct Pattern(Vec<Vec<Step>>);
impl Pattern {
    pub(super) fn compile(source: &str) -> Parsed<Self> {
        if source.encode_utf16().count() > 512 {
            return Err(());
        }
        Parser {
            input: source.chars().collect(),
            pos: 0,
        }
        .parse(0)
    }
    fn run(&self, chars: &[char], starts: &[bool]) -> Vec<bool> {
        let mut ends = vec![false; starts.len()];
        for steps in &self.0 {
            let mut active = starts.to_vec();
            for step in steps {
                active = step.apply(chars, &active);
                if !active.contains(&true) {
                    break;
                }
            }
            for (end, on) in ends.iter_mut().zip(active) {
                *end |= on;
            }
        }
        ends
    }
    pub(super) fn is_match(&self, text: &str) -> bool {
        let chars: Vec<_> = text.chars().collect();
        self.run(&chars, &vec![true; chars.len() + 1])
            .contains(&true)
    }
}

struct Parser {
    input: Vec<char>,
    pos: usize,
}
impl Parser {
    fn peek(&self, offset: usize) -> Option<char> {
        self.input.get(self.pos + offset).copied()
    }
    fn next(&mut self) -> Parsed<char> {
        let c = self.peek(0).ok_or(())?;
        self.pos += 1;
        Ok(c)
    }
    fn eat(&mut self, token: char) -> bool {
        if self.peek(0) != Some(token) {
            return false;
        }
        self.pos += 1;
        true
    }
    fn count(&mut self, base: u32, width: usize) -> Parsed<u64> {
        let start = self.pos;
        let mut n = 0;
        while width == 0 || self.pos - start < width {
            let Some(d) = self.peek(0).and_then(|c| c.to_digit(base)) else {
                break;
            };
            self.pos += 1;
            n = n * u64::from(base) + u64::from(d);
            if n > 9_007_199_254_740_991 {
                return Err(());
            }
        }
        if self.pos == start || width != 0 && self.pos - start != width {
            return Err(());
        }
        Ok(n)
    }
    fn unicode(&mut self) -> Parsed<u32> {
        if self.eat('{') {
            let cp = self.count(16, 0)?;
            if cp > 0x10ffff || !self.eat('}') {
                return Err(());
            }
            return Ok(cp as u32);
        }
        let high = self.count(16, 4)? as u32;
        if (0xd800..=0xdbff).contains(&high)
            && self.peek(0) == Some('\\')
            && self.peek(1) == Some('u')
            && self.peek(2) != Some('{')
        {
            let checkpoint = self.pos;
            self.pos += 2;
            let low = self.count(16, 4)? as u32;
            if (0xdc00..=0xdfff).contains(&low) {
                return Ok(0x10000 + ((high - 0xd800) << 10) + low - 0xdc00);
            }
            self.pos = checkpoint;
        }
        Ok(high)
    }
    fn character(&mut self, bracket: bool) -> Parsed<Atom> {
        let c = self.next()?;
        if c != '\\' {
            if !bracket && "*+?{}]".contains(c) {
                return Err(());
            }
            return Ok(Atom::Value(c as u32));
        }
        let token = self.next()?;
        let n = match token {
            's' | 'S' | 'd' | 'D' | 'w' | 'W' => return Ok(Atom::Predefined(token)),
            'p' | 'P' if self.eat('{') => {
                let mut label = String::new();
                while !self.eat('}') {
                    label.push(self.next()?);
                }
                let id = PROPERTIES.aliases.get(&label).ok_or(())?;
                return Ok(Atom::Property(&PROPERTIES.ranges[*id], token == 'p'));
            }
            '-' if bracket => 45,
            'b' if bracket => 8,
            'n' => 10,
            'r' => 13,
            't' => 9,
            'f' => 12,
            'v' => 11,
            '0' => 0,
            'c' => {
                let code = self.next()?;
                if !code.is_ascii_alphabetic() {
                    return Err(());
                }
                code as u32 % 32
            }
            'x' => self.count(16, 2)? as u32,
            'u' => self.unicode()?,
            _ if "^$\\.*+?()[]{}|/".contains(token) => token as u32,
            _ => return Err(()),
        };
        Ok(Atom::Value(n))
    }
    fn atom(&mut self) -> Parsed<Atom> {
        if self.eat('.') {
            return Ok(Atom::Predefined('.'));
        }
        if !self.eat('[') {
            return self.character(false);
        }
        let negate = self.eat('^');
        let mut alternatives = Vec::new();
        while !self.eat(']') {
            let a = self.character(true)?;
            if self.peek(1) != Some(']') && self.eat('-') {
                match (a, self.character(true)?) {
                    (Atom::Value(lo), Atom::Value(hi)) if lo <= hi => {
                        alternatives.push(Atom::Range(lo, hi))
                    }
                    _ => return Err(()),
                }
            } else {
                alternatives.push(a)
            }
        }
        Ok(Atom::Class(alternatives, negate))
    }
    fn repeat(&mut self) -> Parsed<Step> {
        let test = self.atom()?;
        let (lo, hi) = if self.eat('{') {
            let low = self.count(10, 0)?;
            let high = if !self.eat(',') {
                low
            } else if self.peek(0) == Some('}') {
                u64::MAX
            } else {
                self.count(10, 0)?
            };
            if low > high || !self.eat('}') {
                return Err(());
            }
            (
                low.min(BEYOND as u64) as usize,
                high.min(BEYOND as u64) as usize,
            )
        } else if self.eat('+') {
            (1, BEYOND)
        } else if self.eat('*') {
            (0, BEYOND)
        } else if self.eat('?') {
            (0, 1)
        } else {
            return Ok(Step::Repeat(test, 1, 1));
        };
        self.eat('?');
        Ok(Step::Repeat(test, lo, hi))
    }
    fn parse(&mut self, depth: usize) -> Parsed<Pattern> {
        if depth > 64 {
            return Err(());
        }
        let mut choices = vec![Vec::new()];
        while let Some(c) = self.peek(0) {
            let step = match c {
                ')' => break,
                '|' => {
                    self.pos += 1;
                    choices.push(Vec::new());
                    continue;
                }
                '(' => {
                    self.pos += 1;
                    if self.eat('?') && !self.eat(':') {
                        return Err(());
                    }
                    Step::Group(self.parse(depth + 1)?)
                }
                '^' | '$' => Step::Anchor(self.next()?),
                '\\' if matches!(self.peek(1), Some('b' | 'B')) => {
                    self.pos += 1;
                    Step::Anchor(self.next()?)
                }
                _ => self.repeat()?,
            };
            choices.last_mut().ok_or(())?.push(step);
        }
        if depth > 0 {
            if !self.eat(')') || matches!(self.peek(0), Some('+' | '*' | '{')) {
                return Err(());
            }
            if self.eat('?') {
                choices.push(Vec::new());
                self.eat('?');
            }
        } else if self.peek(0).is_some() {
            return Err(());
        }
        Ok(Pattern(choices))
    }
}
