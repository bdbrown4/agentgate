using System.Text;
using System.Text.Json;

namespace AgentGate.Connect;

// A step computes reachable offsets, so overlapping repetitions never require
// backtracking. Braced counts are bounds on indices, not expanded regex text.
internal sealed class SchemaPattern
{
    private delegate bool[] Step(int[] chars, bool[] starts);
    private delegate bool Test(int c);
    private sealed record PropertySets(Dictionary<string, int> Aliases, int[][] Ranges);

    private static readonly Lazy<PropertySets> Properties = new(() =>
    {
        using var input = typeof(SchemaPattern).Assembly.GetManifestResourceStream("AgentGate.Unicode.17.json")!;
        return JsonSerializer.Deserialize<PropertySets>(input, JsonSerializerOptions.Web) ?? throw Invalid();
    });

    private static InvalidDataException Invalid() => new("invalid or unsupported pattern");
    private static bool Word(int c) => c is >= 'a' and <= 'z' or >= 'A' and <= 'Z' or >= '0' and <= '9' or '_';
    private static bool Space(int c) => c is 9 or 10 or 11 or 12 or 13 or 32 or 160 or 0x1680 or
        >= 0x2000 and <= 0x200a or 0x2028 or 0x2029 or 0x202f or 0x205f or 0x3000 or 0xfeff;
    private static int[] Scalars(string s) => s.EnumerateRunes().Select(r => r.Value).ToArray();

    private static Step Anchor(int token) => (chars, starts) =>
    {
        var ends = new bool[starts.Length];
        if (token == '^') ends[0] = starts[0];
        else if (token == '$') ends[^1] = starts[^1];
        else
        {
            var before = false;
            for (int i = 0; i < starts.Length; i++)
            {
                bool after = i < chars.Length && Word(chars[i]);
                ends[i] = starts[i] && (before != after) == (token == 'b');
                before = after;
            }
        }
        return ends;
    };

    private static Step Repeat(Test test, int min, int max) => (chars, starts) =>
    {
        var ends = new bool[starts.Length];
        int begin = 0, latest = -1;
        for (int i = 0; i < starts.Length; i++)
        {
            if (i > 0 && !test(chars[i - 1])) begin = i;
            if (i >= min && starts[i - min]) latest = i - min;
            ends[i] = latest >= begin && latest >= i - max;
        }
        return ends;
    };

    private readonly int[] source;
    private int cursor;
    private readonly Step run;

    internal SchemaPattern(string pattern)
    {
        if (pattern.Length > 512) throw Invalid();
        source = Scalars(pattern);
        run = Parse(0);
    }

    internal bool IsMatch(string value)
    {
        var chars = Scalars(value);
        var starts = new bool[chars.Length + 1];
        Array.Fill(starts, true);
        return run(chars, starts).Contains(true);
    }

    private int Peek(int offset = 0) => cursor + offset < source.Length ? source[cursor + offset] : -1;
    private int Take() => cursor < source.Length ? source[cursor++] : throw Invalid();
    private bool Eat(int token)
    {
        if (Peek() != token) return false;
        cursor++;
        return true;
    }

    private long Number(int radix = 10, int width = 0)
    {
        int start = cursor;
        long n = 0;
        while (width == 0 || cursor - start < width)
        {
            int c = Peek();
            int d = c switch
            {
                >= '0' and <= '9' => c - '0',
                >= 'A' and <= 'F' => c - 'A' + 10,
                >= 'a' and <= 'f' => c - 'a' + 10,
                _ => radix
            };
            if (d >= radix) break;
            cursor++;
            n = n * radix + d;
            if (n > 9007199254740991L) throw Invalid();
        }
        if (cursor == start || width != 0 && cursor - start != width) throw Invalid();
        return n;
    }

    private int UnicodeEscape()
    {
        if (Eat('{'))
        {
            long code = Number(16);
            if (!Eat('}') || code > 0x10ffff) throw Invalid();
            return (int)code;
        }
        int high = (int)Number(16, 4);
        if (high is >= 0xd800 and <= 0xdbff && Peek() == '\\' && Peek(1) == 'u' && Peek(2) != '{')
        {
            int start = cursor;
            cursor += 2;
            int low = (int)Number(16, 4);
            if (low is >= 0xdc00 and <= 0xdfff) return char.ConvertToUtf32((char)high, (char)low);
            cursor = start;
        }
        return high;
    }

    private Test Property(bool positive)
    {
        if (!Eat('{')) throw Invalid();
        int start = cursor;
        while (Peek() != '}')
            if (Take() > 127) throw Invalid();
        var name = new string(source[start..cursor].Select(c => (char)c).ToArray());
        cursor++;
        var db = Properties.Value;
        if (!db.Aliases.TryGetValue(name, out var index)) throw Invalid();
        var edges = db.Ranges[index];
        return c =>
        {
            int found = Array.BinarySearch(edges, c);
            int offset = found < 0 ? ~found : found + 1;
            return (offset % 2 == 1) == positive;
        };
    }

    // A nullable literal distinguishes a scalar range endpoint from \s, \p, etc.
    private (int? Code, Test? Predicate) Character(bool bracket)
    {
        int token = Take();
        if (token != '\\')
        {
            if (!bracket && token is '*' or '+' or '?' or '{' or '}' or ']') throw Invalid();
            return (token, null);
        }
        token = Take();
        switch (token)
        {
            case 'p': case 'P': return (null, Property(token == 'p'));
            case 'd': return (null, c => c is >= '0' and <= '9');
            case 'D': return (null, c => c is < '0' or > '9');
            case 'w': return (null, Word);
            case 'W': return (null, c => !Word(c));
            case 's': return (null, Space);
            case 'S': return (null, c => !Space(c));
            case 'c':
                int ch = Take();
                if (ch is not (>= 'A' and <= 'Z' or >= 'a' and <= 'z')) throw Invalid();
                return (ch % 32, null);
        }
        return (token switch
        {
            '^' or '$' or '\\' or '.' or '*' or '+' or '?' or '(' or ')' or '[' or ']' or '{' or '}' or '|' or '/' => token,
            '-' when bracket => '-',
            'b' when bracket => 8,
            'n' => 10,
            'r' => 13,
            't' => 9,
            'f' => 12,
            'v' => 11,
            '0' => 0,
            'x' => (int)Number(16, 2),
            'u' => UnicodeEscape(),
            _ => throw Invalid()
        }, null);
    }

    private Test Atom()
    {
        if (Eat('.')) return c => c is not (10 or 13 or 0x2028 or 0x2029);
        if (!Eat('['))
        {
            var (code, predicate) = Character(false);
            return predicate ?? (c => c == code);
        }
        bool negate = Eat('^');
        List<Test> tests = [];
        while (!Eat(']'))
        {
            var (a, test) = Character(true);
            if (Peek(1) != ']' && Eat('-'))
            {
                var (b, _) = Character(true);
                if (a == null || b == null || a > b) throw Invalid();
                tests.Add(c => c >= a && c <= b);
            }
            else tests.Add(test ?? (c => c == a));
        }
        return c =>
        {
            foreach (var test in tests) if (test(c)) return !negate;
            return negate;
        };
    }

    private Step Repetition()
    {
        var atom = Atom();
        const int Beyond = 4097;
        if (Eat('{'))
        {
            long min = Number(), max = min;
            if (Eat(',')) max = Peek() == '}' ? long.MaxValue : Number();
            if (!Eat('}') || min > max) throw Invalid();
            Eat('?');
            return Repeat(atom, (int)Math.Min(min, Beyond), (int)Math.Min(max, Beyond));
        }
        if (Peek() is not ('*' or '+' or '?')) return Repeat(atom, 1, 1);
        int op = Take();
        Eat('?');
        return Repeat(atom, op == '+' ? 1 : 0, op == '?' ? 1 : Beyond);
    }

    private Step Parse(int depth)
    {
        if (depth > 64) throw Invalid();
        List<List<Step>> alternatives = [[]];
        while (Peek() != -1 && Peek() != ')')
        {
            if (Eat('|')) alternatives.Add([]);
            else if (Eat('('))
            {
                if (Eat('?') && !Eat(':')) throw Invalid();
                alternatives[^1].Add(Parse(depth + 1));
            }
            else if (Peek() is '^' or '$') alternatives[^1].Add(Anchor(Take()));
            else if (Peek() == '\\' && Peek(1) is 'b' or 'B')
            {
                cursor++;
                alternatives[^1].Add(Anchor(Take()));
            }
            else alternatives[^1].Add(Repetition());
        }
        if (depth > 0)
        {
            if (!Eat(')') || Peek() is '+' or '*' or '{') throw Invalid();
            if (Eat('?')) { alternatives.Add([]); Eat('?'); }
        }
        else if (Peek() != -1) throw Invalid();
        return (chars, starts) =>
        {
            var ends = new bool[starts.Length];
            foreach (var sequence in alternatives)
            {
                var current = starts;
                foreach (var step in sequence)
                {
                    current = step(chars, current);
                    if (!current.Contains(true)) break;
                }
                for (int i = 0; i < ends.Length; i++) ends[i] |= current[i];
            }
            return ends;
        };
    }
}
