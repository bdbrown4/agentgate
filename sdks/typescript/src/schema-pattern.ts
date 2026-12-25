// A step maps possible start offsets to all reachable end offsets. Each step
// makes a bounded pass over Unicode code points, even for overlapping ranges.
// Native RegExp only classifies a single character against one parsed atom.
type Step = (chars: string[], starts: Uint8Array) => Uint8Array;

function repeat(atom: RegExp, min: number, max: number): Step {
  return (chars, starts) => {
    const ends = new Uint8Array(starts.length);
    let run = 0;
    let latest = -1;
    for (let i = 0; i < starts.length; i++) {
      if (i && !atom.test(chars[i - 1])) run = i;
      // Find a reachable start in [i-max, i-min] within the current
      // run of matching characters. Only the latest candidate matters.
      if (i >= min && starts[i - min]) latest = i - min;
      if (latest >= run && latest >= i - max) ends[i] = 1;
    }
    return ends;
  };
}

function assertion(token: string): Step {
  return (chars, starts) => {
    const ends = new Uint8Array(starts.length);
    if (token === '^') ends[0] = starts[0];
    else if (token === '$') ends[chars.length] = starts[chars.length];
    else {
      for (let i = 0; i < starts.length; i++) {
        const boundary = /\w/.test(chars[i - 1] ?? '') !== /\w/.test(chars[i] ?? '');
        if (boundary === (token === '\\b')) ends[i] = starts[i];
      }
    }
    return ends;
  };
}

// One bracket class, escape or literal. A class ends at its first unescaped
// closing bracket. An escaped surrogate pair, like a literal pair, is one atom.
const atomToken = /\[(?:\\[\s\S]|[^\]\\])*\]|\\(?:[pPu]\{[a-zA-Z0-9_=]+\}|u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[a-zA-Z]|[\s\S])|[^\\[()|*+?{}]/uy;

export function compilePattern(source: string): (value: string) => boolean {
  let i = 0;
  function parse(depth: number): Step {
    if (depth > 64) throw new SyntaxError('pattern nesting exceeds the depth limit');
    const branches: Step[][] = [[]];
    while (i < source.length && source[i] !== ')') {
      const steps = branches[branches.length - 1];
      if (source[i] === '|') {
        branches.push([]);
        i++;
        continue;
      }
      if (source[i] === '(') {
        i++;
        if (source.startsWith('?:', i)) i += 2;
        else if (source[i] === '?') throw new SyntaxError('unsupported pattern construct');
        steps.push(parse(depth + 1));
        continue;
      }
      atomToken.lastIndex = i;
      const token = atomToken.exec(source)?.[0];
      if (!token) throw new SyntaxError('invalid pattern');
      i += token.length;
      if (['^', '$', '\\b', '\\B'].includes(token)) {
        steps.push(assertion(token));
        continue;
      }
      if (/^\\(?:[1-9]|k)/.test(token)) throw new SyntaxError('unsupported pattern construct');
      let min = 1;
      let max = 1;
      if (source[i] === '{') {
        const range = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i));
        if (!range) throw new SyntaxError('invalid pattern');
        min = Number(range[1]);
        max = range[2] === undefined ? min : range[2] === '' ? Infinity : Number(range[2]);
        if (!Number.isSafeInteger(min) || min > max || (max !== Infinity && !Number.isSafeInteger(max))) {
          throw new SyntaxError('invalid pattern range');
        }
        i += range[0].length;
        if (source[i] === '?') i++; // Greediness cannot change whether a match exists.
      } else if (['*', '+', '?'].includes(source[i])) {
        const op = source[i++];
        min = op === '+' ? 1 : 0;
        max = op === '?' ? 1 : Infinity;
        if (source[i] === '?') i++;
      }
      let atom: RegExp;
      try {
        atom = new RegExp(token, 'u');
      } catch {
        throw new SyntaxError('invalid pattern');
      }
      steps.push(repeat(atom, min, max));
    }
    if (depth) {
      if (source[i++] !== ')') throw new SyntaxError('invalid pattern');
      if (['*', '+', '{'].includes(source[i])) throw new SyntaxError('unsupported pattern construct (quantified group)');
      if (source[i] === '?') {
        branches.push([]);
        i++;
        if (source[i] === '?') i++;
      }
    } else if (i !== source.length) throw new SyntaxError('invalid pattern');
    return (chars, starts) => {
      const ends = new Uint8Array(starts.length);
      for (const steps of branches) {
        let active = starts;
        for (const step of steps) active = step(chars, active);
        for (let j = 0; j < starts.length; j++) ends[j] |= active[j];
      }
      return ends;
    };
  }
  const run = parse(0);
  return value => {
    const chars = Array.from(value);
    return run(chars, new Uint8Array(chars.length + 1).fill(1)).includes(1);
  };
}
