#:package MSBuild.StructuredLogger@2.3.71
#:property PublishAot=false

// Extracts VMR repository build intervals and the dependency-constrained critical path
// from root orchestration binlogs (artifacts/log/<Configuration>/Build.binlog).
//
// When an entry also has a "resourcePath" (the job's artifacts/log/<Configuration>/resource-usage.jsonl
// written by the VMR resource monitor), the timeline also gets a "resourceUsage" summary. It has
// machine-wide figures and, for each repository, its CPU time and what the rest of the machine
// was doing during its RepoBuild interval.
//
// Usage: dotnet run tools/RepoTimeline.cs -- <manifest.json> <output.json>
// The manifest is a JSON array of { "key": "...", "path": "...", "resourcePath": "..." } entries
// (resourcePath is optional). The output is a JSON object keyed by manifest key containing either
// a timeline or an error message.

using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Build.Logging.StructuredLogger;

if (args.Length != 2)
{
    Console.Error.WriteLine("Usage: RepoTimeline <manifest.json> <output.json>");
    return 2;
}

var manifest = JsonNode.Parse(File.ReadAllText(args[0]))!.AsArray()
    .Select(entry => (Key: (string)entry!["key"]!, Path: (string)entry["path"]!, ResourcePath: (string?)entry["resourcePath"]))
    .ToList();
var analyzed = new System.Collections.Concurrent.ConcurrentDictionary<string, JsonObject>();
Parallel.ForEach(
    manifest,
    new ParallelOptions { MaxDegreeOfParallelism = Math.Max(1, Environment.ProcessorCount / 2) },
    entry =>
    {
        try
        {
            analyzed[entry.Key] = Analyze(entry.Path, entry.ResourcePath);
        }
        catch (Exception exception)
        {
            analyzed[entry.Key] = new JsonObject { ["error"] = exception.Message };
        }
    });

var results = new JsonObject();
foreach (var entry in manifest)
{
    results[entry.Key] = analyzed[entry.Key];
}

File.WriteAllText(args[1], results.ToJsonString(new JsonSerializerOptions { WriteIndented = false }));
return 0;

static JsonObject Analyze(string binlogPath, string? resourcePath)
{
    var build = BinaryLog.ReadBuild(binlogPath);
    var intervals = new Dictionary<string, (DateTime Start, DateTime End)>(StringComparer.OrdinalIgnoreCase);
    var dependencies = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);

    build.VisitAllChildren<Target>(target =>
    {
        if (target.Name != "RepoBuild" || !IsRepoProject(target.Project?.ProjectFile))
        {
            return;
        }

        var repository = Path.GetFileNameWithoutExtension(target.Project!.ProjectFile);
        if (!intervals.TryGetValue(repository, out var existing) ||
            target.EndTime - target.StartTime > existing.End - existing.Start)
        {
            intervals[repository] = (target.StartTime, target.EndTime);
        }
    });

    build.VisitAllChildren<Item>(item =>
    {
        if (item.Parent is not NamedNode { Name: "RepositoryReference" })
        {
            return;
        }

        TreeNode? owner = item.Parent;
        string? projectFile = null;
        while (owner != null)
        {
            if (owner is ProjectEvaluation evaluation)
            {
                projectFile = evaluation.ProjectFile;
                break;
            }
            if (owner is Project project)
            {
                projectFile = project.ProjectFile;
                break;
            }
            owner = owner.Parent;
        }

        if (!IsRepoProject(projectFile))
        {
            return;
        }

        var repository = Path.GetFileNameWithoutExtension(projectFile!);
        if (!dependencies.TryGetValue(repository, out var set))
        {
            dependencies[repository] = set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        }
        set.Add(item.Text);
    });

    if (intervals.Count == 0)
    {
        throw new InvalidOperationException("No RepoBuild targets found.");
    }

    var origin = intervals.Values.Min(interval => interval.Start);
    var last = intervals.MaxBy(pair => pair.Value.End);

    // Walk backwards from the last repository to finish, following the latest-finishing
    // RepositoryReference each time; that dependency is the one that gated the start.
    var criticalPath = new List<string>();
    var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    var current = last.Key;
    while (current != null && visited.Add(current))
    {
        criticalPath.Add(current);
        current = dependencies.TryGetValue(current, out var deps)
            ? deps.Where(intervals.ContainsKey).OrderByDescending(dep => intervals[dep].End).FirstOrDefault()
            : null;
    }
    criticalPath.Reverse();

    var repos = new JsonArray();
    foreach (var pair in intervals.OrderBy(pair => pair.Value.Start).ThenBy(pair => pair.Key))
    {
        repos.Add(new JsonObject
        {
            ["repository"] = pair.Key,
            ["startMinute"] = Minutes(pair.Value.Start - origin),
            ["durationMinutes"] = Minutes(pair.Value.End - pair.Value.Start),
        });
    }

    var result = new JsonObject
    {
        ["wallMinutes"] = Minutes(last.Value.End - origin),
        ["repos"] = repos,
        ["criticalPath"] = new JsonArray(criticalPath.Select(name => (JsonNode)JsonValue.Create(name)!).ToArray()),
    };

    if (resourcePath != null && File.Exists(resourcePath))
    {
        try
        {
            result["resourceUsage"] = AnalyzeResources(resourcePath, build.StartTime, intervals);
        }
        catch (Exception exception)
        {
            result["resourceUsageError"] = exception.Message;
        }
    }

    return result;
}

static JsonObject AnalyzeResources(
    string path,
    DateTime binlogBuildStart,
    Dictionary<string, (DateTime Start, DateTime End)> intervals)
{
    JsonObject? start = null;
    JsonObject? summary = null;
    var samples = new List<Sample>();
    foreach (var line in File.ReadLines(path))
    {
        if (string.IsNullOrWhiteSpace(line))
        {
            continue;
        }

        JsonObject record;
        try
        {
            record = JsonNode.Parse(line)!.AsObject();
        }
        catch (JsonException)
        {
            // A build killed mid-write can leave a truncated last line.
            continue;
        }

        switch ((string?)record["type"])
        {
            case "start":
                start = record;
                break;
            case "summary":
                summary = record;
                break;
            case "sample":
                var groups = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
                if (record["groups"] is JsonObject groupObject)
                {
                    foreach (var (name, value) in groupObject)
                    {
                        groups[name] = Number(value?["cpu_cores"]) ?? 0;
                    }
                }
                samples.Add(new Sample(
                    Timestamp(record["ts"]),
                    Number(record["interval_s"]) ?? 0,
                    Number(record["cpu_busy_pct"]),
                    Number(record["psi_cpu_some_pct"]),
                    groups));
                break;
        }
    }

    if (start == null || samples.Count == 0)
    {
        throw new InvalidOperationException("resource-usage.jsonl has no start record or samples.");
    }

    var cpuCount = Number(start["cpu_count"]) ?? throw new InvalidOperationException("Missing cpu_count.");
    var samplerStart = Timestamp(start["ts"]);

    // Binlog times are the agent's local wall clock without a reliable zone (macOS agents run on
    // Pacific time), while the sampler writes UTC. The sampler starts seconds before MSBuild, so
    // the zone offset is the start difference rounded to 15 minutes.
    var rawOffset = DateTime.SpecifyKind(binlogBuildStart, DateTimeKind.Unspecified) -
        DateTime.SpecifyKind(samplerStart, DateTimeKind.Unspecified);
    var zoneOffset = TimeSpan.FromMinutes(Math.Round(rawOffset.TotalMinutes / 15) * 15);
    if (Math.Abs((rawOffset - zoneOffset).TotalMinutes) > 5)
    {
        throw new InvalidOperationException($"Cannot align binlog and resource sample clocks (offset {rawOffset}).");
    }

    var repos = new JsonArray();
    foreach (var (repository, interval) in intervals.OrderBy(pair => pair.Value.Start).ThenBy(pair => pair.Key))
    {
        var windowStart = DateTime.SpecifyKind(interval.Start, DateTimeKind.Unspecified) - zoneOffset;
        var windowEnd = DateTime.SpecifyKind(interval.End, DateTimeKind.Unspecified) - zoneOffset;
        double weight = 0, busy = 0, busyWeight = 0, own = 0, psi = 0, psiWeight = 0;
        var others = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        foreach (var sample in samples)
        {
            // A sample covers the interval_s seconds that end at its timestamp.
            var sampleEnd = DateTime.SpecifyKind(sample.Timestamp, DateTimeKind.Unspecified);
            var sampleStart = sampleEnd.AddSeconds(-sample.IntervalSeconds);
            var overlap = (Min(sampleEnd, windowEnd) - Max(sampleStart, windowStart)).TotalSeconds;
            if (overlap <= 0 || sample.IntervalSeconds <= 0)
            {
                continue;
            }

            var w = overlap / sample.IntervalSeconds;
            weight += w;
            var ownCores = sample.Groups.GetValueOrDefault(repository);
            own += w * ownCores;
            foreach (var (name, cores) in sample.Groups)
            {
                if (!name.Equals(repository, StringComparison.OrdinalIgnoreCase))
                {
                    others[name] = others.GetValueOrDefault(name) + w * cores;
                }
            }
            if (sample.CpuBusyPct is double busyPct)
            {
                busy += w * busyPct;
                busyWeight += w;
                var unattributed = busyPct / 100 * cpuCount - sample.Groups.Values.Sum();
                if (unattributed > 0)
                {
                    others["_unattributed"] = others.GetValueOrDefault("_unattributed") + w * unattributed;
                }
            }
            if (sample.PsiCpuSomePct is double psiValue)
            {
                psi += w * psiValue;
                psiWeight += w;
            }
        }

        if (weight <= 0)
        {
            continue;
        }

        var durationSeconds = (windowEnd - windowStart).TotalSeconds;
        var cpuSeconds = Number(summary?["groups"]?[repository]?["cpu_s"]) ?? own * durationSeconds / weight;
        var busyAverage = busyWeight > 0 ? busy / busyWeight : (double?)null;
        var ownAverage = own / weight;
        var entry = new JsonObject
        {
            ["repository"] = repository,
            ["cpuMinutes"] = Round(cpuSeconds / 60),
            ["machineBusyPct"] = busyAverage is double b ? Round(b, 1) : null,
            ["otherCores"] = busyAverage is double b2 ? Round(Math.Max(0, b2 / 100 * cpuCount - ownAverage)) : null,
        };
        if (psiWeight > 0)
        {
            entry["psiCpuSomePct"] = Round(psi / psiWeight, 1);
        }

        var contenders = new JsonObject();
        foreach (var (name, total) in others.OrderByDescending(pair => pair.Value).Take(3))
        {
            var cores = total / weight;
            if (cores < 0.25)
            {
                break;
            }
            contenders[name] = Round(cores);
        }
        entry["contenders"] = contenders;
        RemoveNulls(entry);
        repos.Add(entry);
    }

    var usage = new JsonObject
    {
        ["cpuCount"] = cpuCount,
        ["samples"] = samples.Count,
        ["intervalSeconds"] = Number(start["interval_s"]),
        ["complete"] = summary != null,
    };
    if (summary != null)
    {
        usage["cpuBusyAvgPct"] = Round(Number(summary["cpu_busy_avg_pct"]), 1);
        usage["cpuSaturatedPct"] = Round(Number(summary["cpu_saturated_pct"]), 1);
        usage["memTotalGB"] = Gigabytes(Number(summary["mem_total_bytes"]));
        usage["memUsedPeakGB"] = Gigabytes(Number(summary["mem_used_peak_bytes"]));
        usage["swapUsedPeakGB"] = Gigabytes(Number(summary["swap_used_peak_bytes"]));
        usage["diskBusyPeakPct"] = Round(Number(summary["disk_busy_peak_pct"]), 1);
        usage["psiMemoryFullPeakPct"] = Round(Number(summary["psi_memory_full_peak_pct"]), 1);
        usage["psiIoFullPeakPct"] = Round(Number(summary["psi_io_full_peak_pct"]), 1);
        usage["unattributedCpuMinutes"] = Round(Number(summary["unaccounted_cpu_s"]) / 60);
        usage["compilerServerCpuMinutes"] = Round(Number(summary["groups"]?["_compiler-server"]?["cpu_s"]) / 60);
        usage["otherProcessesCpuMinutes"] = Round(Number(summary["groups"]?["_other"]?["cpu_s"]) / 60);
    }
    usage["repos"] = repos;

    // Omit figures the platform does not report (for example PSI outside Linux).
    RemoveNulls(usage);
    return usage;
}

static void RemoveNulls(JsonObject value)
{
    foreach (var name in value.Where(pair => pair.Value is null).Select(pair => pair.Key).ToList())
    {
        value.Remove(name);
    }
}

static double? Number(JsonNode? node) =>
    node is JsonValue value && value.TryGetValue<double>(out var number) && double.IsFinite(number) ? number : null;

static DateTime Timestamp(JsonNode? node) =>
    DateTime.Parse((string)node!, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);

static double? Round(double? value, int digits = 2) => value is double number ? Math.Round(number, digits) : null;

static double? Gigabytes(double? bytes) => bytes is double value ? Math.Round(value / (1L << 30), 2) : null;

static DateTime Min(DateTime left, DateTime right) => left < right ? left : right;

static DateTime Max(DateTime left, DateTime right) => left > right ? left : right;

static bool IsRepoProject(string? projectFile) =>
    projectFile != null &&
    projectFile.Replace('\\', '/').Contains("/repo-projects/", StringComparison.OrdinalIgnoreCase);

static double Minutes(TimeSpan value) => Math.Round(value.TotalMinutes, 3);

record Sample(
    DateTime Timestamp,
    double IntervalSeconds,
    double? CpuBusyPct,
    double? PsiCpuSomePct,
    Dictionary<string, double> Groups);
