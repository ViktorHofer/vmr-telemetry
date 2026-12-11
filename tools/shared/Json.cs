using System.Collections;
using System.Globalization;
using System.Numerics;
using System.Text;
using System.Text.Json;

// A JSON object that keeps its key order, like the ordered hashtables the collector has always used.
// Values are JsonMap, List<object?>, string, long, double, bool or null (BigInteger for integers beyond
// 64 bits). Key presence and a null value are different: a job without "repoTimeline" has not been
// extracted yet, while a null repoTimeline records that extraction was attempted.
sealed class JsonMap : OrderedDictionary<string, object?>
{
    public JsonMap() : base(StringComparer.Ordinal)
    {
    }

    public object? Get(string key) => TryGetValue(key, out var value) ? value : null;

    public JsonMap? GetMap(string key) => Get(key) as JsonMap;

    public string? GetString(string key) => Get(key) as string;
}

static class Json
{
    static readonly JsonReaderOptions ReaderOptions = new()
    {
        AllowTrailingCommas = true,
        CommentHandling = JsonCommentHandling.Skip,
        MaxDepth = 1024,
    };

    static readonly UTF8Encoding Utf8NoBom = new(false);

    public static object? Parse(string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        var reader = new Utf8JsonReader(bytes, ReaderOptions);
        if (!reader.Read())
        {
            return null;
        }

        var value = ReadValue(ref reader);
        if (reader.Read())
        {
            throw new JsonException($"Unexpected {reader.TokenType} after the JSON value.");
        }

        return value;
    }

    public static object? ReadFile(string path) => Parse(File.ReadAllText(path, Utf8NoBom));

    static object? ReadValue(ref Utf8JsonReader reader)
    {
        switch (reader.TokenType)
        {
            case JsonTokenType.StartObject:
                var map = new JsonMap();
                while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
                {
                    var name = reader.GetString()!;
                    reader.Read();
                    map[name] = ReadValue(ref reader);
                }
                return map;
            case JsonTokenType.StartArray:
                var list = new List<object?>();
                while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
                {
                    list.Add(ReadValue(ref reader));
                }
                return list;
            case JsonTokenType.String:
                return reader.GetString();
            case JsonTokenType.Number:
                return ParseNumber(Encoding.UTF8.GetString(reader.ValueSpan));
            case JsonTokenType.True:
                return true;
            case JsonTokenType.False:
                return false;
            case JsonTokenType.Null:
                return null;
            default:
                throw new JsonException($"Unexpected JSON token {reader.TokenType}.");
        }
    }

    // Like ConvertFrom-Json: a number with a fraction or exponent is a double, any other an integer.
    static object ParseNumber(string text)
    {
        if (text.IndexOfAny(['.', 'e', 'E']) >= 0)
        {
            return double.Parse(text, NumberStyles.Float, CultureInfo.InvariantCulture);
        }

        if (long.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var integer))
        {
            return integer;
        }

        return BigInteger.Parse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);
    }

    // Serializes like PowerShell's ConvertTo-Json (Newtonsoft.Json): doubles round-trip with a ".0" for
    // integral values, and only control characters, quotes, backslashes and a few line separators are
    // escaped. The indented form uses two spaces and the given newline.
    public static string Serialize(object? value, bool indented = false, string newLine = "\n")
    {
        var builder = new StringBuilder();
        Write(builder, value, indented, newLine, 0);
        return builder.ToString();
    }

    static void Write(StringBuilder builder, object? value, bool indented, string newLine, int depth)
    {
        switch (value)
        {
            case null:
                builder.Append("null");
                break;
            case string text:
                WriteString(builder, text);
                break;
            case bool flag:
                builder.Append(flag ? "true" : "false");
                break;
            case double number:
                builder.Append(FormatDouble(number));
                break;
            case float number:
                builder.Append(FormatDouble(number));
                break;
            case decimal number:
                var decimalText = number.ToString(CultureInfo.InvariantCulture);
                builder.Append(decimalText.Contains('.') ? decimalText : decimalText + ".0");
                break;
            case long or int or short or byte or sbyte or ulong or uint or ushort or BigInteger:
                builder.Append(((IFormattable)value).ToString(null, CultureInfo.InvariantCulture));
                break;
            case JsonMap map:
                WriteObject(builder, map, indented, newLine, depth);
                break;
            case IEnumerable items:
                WriteArray(builder, items, indented, newLine, depth);
                break;
            default:
                throw new NotSupportedException($"Cannot serialize {value.GetType()} to JSON.");
        }
    }

    static void WriteObject(StringBuilder builder, JsonMap map, bool indented, string newLine, int depth)
    {
        if (map.Count == 0)
        {
            builder.Append("{}");
            return;
        }

        builder.Append('{');
        var first = true;
        foreach (var (key, item) in map)
        {
            if (!first)
            {
                builder.Append(',');
            }
            first = false;
            if (indented)
            {
                builder.Append(newLine).Append(' ', (depth + 1) * 2);
            }
            WriteString(builder, key);
            builder.Append(indented ? ": " : ":");
            Write(builder, item, indented, newLine, depth + 1);
        }
        if (indented)
        {
            builder.Append(newLine).Append(' ', depth * 2);
        }
        builder.Append('}');
    }

    static void WriteArray(StringBuilder builder, IEnumerable items, bool indented, string newLine, int depth)
    {
        var start = builder.Length;
        builder.Append('[');
        var first = true;
        foreach (var item in items)
        {
            if (!first)
            {
                builder.Append(',');
            }
            first = false;
            if (indented)
            {
                builder.Append(newLine).Append(' ', (depth + 1) * 2);
            }
            Write(builder, item, indented, newLine, depth + 1);
        }
        if (first)
        {
            builder.Length = start;
            builder.Append("[]");
            return;
        }
        if (indented)
        {
            builder.Append(newLine).Append(' ', depth * 2);
        }
        builder.Append(']');
    }

    public static string FormatDouble(double value)
    {
        if (double.IsNaN(value) || double.IsInfinity(value))
        {
            return "\"" + value.ToString(CultureInfo.InvariantCulture) + "\"";
        }

        var text = value.ToString("R", CultureInfo.InvariantCulture);
        return text.IndexOfAny(['.', 'e', 'E']) >= 0 ? text : text + ".0";
    }

    static void WriteString(StringBuilder builder, string text)
    {
        builder.Append('"');
        foreach (var character in text)
        {
            switch (character)
            {
                case '"': builder.Append("\\\""); break;
                case '\\': builder.Append("\\\\"); break;
                case '\n': builder.Append("\\n"); break;
                case '\r': builder.Append("\\r"); break;
                case '\t': builder.Append("\\t"); break;
                case '\f': builder.Append("\\f"); break;
                case '\b': builder.Append("\\b"); break;
                case '\u0085' or '\u2028' or '\u2029':
                    builder.Append("\\u").Append(((int)character).ToString("x4", CultureInfo.InvariantCulture));
                    break;
                default:
                    if (character < ' ')
                    {
                        builder.Append("\\u").Append(((int)character).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        builder.Append(character);
                    }
                    break;
            }
        }
        builder.Append('"');
    }
}

// PowerShell semantics the collector's output depends on.
static class Ps
{
    // Sort-Object compares strings with the current culture, ignoring case.
    public static int CompareStrings(string? left, string? right) =>
        CultureInfo.CurrentCulture.CompareInfo.Compare(left, right, CompareOptions.IgnoreCase);

    // Sort-Object sorts with List<T>.Sort, which is not stable; using the same algorithm on the same
    // input order keeps the order of equal items identical.
    public static List<T> Sort<T>(IEnumerable<T> items, Comparison<T> comparison)
    {
        var list = new List<T>(items);
        list.Sort(comparison);
        return list;
    }

    public static List<T> SortUnique<T>(IEnumerable<T> items, Comparison<T> comparison)
    {
        var sorted = Sort(items, comparison);
        var unique = new List<T>();
        foreach (var item in sorted)
        {
            if (unique.Count == 0 || comparison(unique[^1], item) != 0)
            {
                unique.Add(item);
            }
        }
        return unique;
    }

    // The values of @($value): a list's items, and otherwise the value itself (a single null included).
    public static List<object?> Items(object? value) => value switch
    {
        List<object?> list => list,
        JsonMap or string or null => [value],
        IEnumerable items => items.Cast<object?>().ToList(),
        _ => [value],
    };

    // The maps in a value that foreach would visit; $null visits nothing.
    public static IEnumerable<JsonMap> Maps(object? value) => value is null ? [] : Items(value).OfType<JsonMap>();

    public static string Str(object? value) => value switch
    {
        null => "",
        string text => text,
        bool flag => flag ? "True" : "False",
        IFormattable formattable => formattable.ToString(null, CultureInfo.InvariantCulture),
        _ => value.ToString() ?? "",
    };

    public static double Double(object? value) => value switch
    {
        null => 0,
        double number => number,
        long number => number,
        int number => number,
        decimal number => (double)number,
        BigInteger number => (double)number,
        bool flag => flag ? 1 : 0,
        string text when string.IsNullOrWhiteSpace(text) => 0,
        string text => double.Parse(text, NumberStyles.Float, CultureInfo.InvariantCulture),
        _ => Convert.ToDouble(value, CultureInfo.InvariantCulture),
    };

    static readonly double[] Power10 = [1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

    // [Math]::Round(value, digits) as .NET 10 and earlier compute it: scale, round half to even, and scale
    // back. .NET 11 rounds the exact binary value instead (95.3115 becomes 95.311, not 95.312), which
    // would change stored values that PowerShell computed.
    public static double Round(double value, int digits)
    {
        if (Math.Abs(value) < 1e16)
        {
            var power10 = Power10[digits];
            value = Math.Round(value * power10, MidpointRounding.ToEven) / power10;
        }
        return value;
    }

    // [int] rounds doubles half to even.
    public static int Int(object? value) => value switch
    {
        null => 0,
        int number => number,
        long number => checked((int)number),
        string text when string.IsNullOrWhiteSpace(text) => 0,
        _ => checked((int)Math.Round(Double(value), MidpointRounding.ToEven)),
    };

    public static long Long(object? value) => value switch
    {
        null => 0,
        long number => number,
        int number => number,
        string text when string.IsNullOrWhiteSpace(text) => 0,
        _ => checked((long)Math.Round(Double(value), MidpointRounding.ToEven)),
    };

    public static bool Truthy(object? value) => value switch
    {
        null => false,
        string text => text.Length > 0,
        bool flag => flag,
        long number => number != 0,
        int number => number != 0,
        double number => number != 0,
        List<object?> list => list.Count switch { 0 => false, 1 => Truthy(list[0]), _ => true },
        _ => true,
    };

    public static bool IsNumber(object? value) => value is long or int or double or decimal or BigInteger;

    // The -eq operator: strings compare ignoring case, numbers by value, and $null only equals $null.
    public static bool Eq(object? left, object? right)
    {
        if (left is null || right is null)
        {
            return left is null && right is null;
        }

        if (left is string text)
        {
            return string.Equals(text, Str(right), StringComparison.OrdinalIgnoreCase);
        }

        if (IsNumber(left))
        {
            if (left is long leftLong && right is long rightLong)
            {
                return leftLong == rightLong;
            }

            if (IsNumber(right))
            {
                return Double(left) == Double(right);
            }

            return right is string number &&
                double.TryParse(number, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) &&
                Double(left) == parsed;
        }

        if (left is bool flag)
        {
            return flag == Truthy(right);
        }

        return Equals(left, right);
    }

    public static double Median(IEnumerable<double> values)
    {
        var sorted = values.Order().ToArray();
        if (sorted.Length == 0)
        {
            return 0;
        }

        var middle = sorted.Length / 2;
        return sorted.Length % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    }

    // Measure-Object -Sum adds doubles in order.
    public static double Sum(IEnumerable<double> values)
    {
        double sum = 0;
        foreach (var value in values)
        {
            sum += value;
        }
        return sum;
    }

    public static DateTimeOffset ParseTime(object? value) =>
        DateTimeOffset.Parse(Str(value), CultureInfo.InvariantCulture);

    public static string? IsoTime(object? value) =>
        value is null || string.IsNullOrWhiteSpace(Str(value))
            ? null
            : ParseTime(value).ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
}
