#!/usr/bin/env dotnet
#:package MSBuild.StructuredLogger@2.3.71
#:property PublishAot=false
#:property TargetFramework=net10.0

// Extracts VMR repository build intervals and the dependency-constrained critical path
// from root orchestration binlogs (artifacts/log/<Configuration>/Build.binlog).
//
// When an entry also has a "resourcePath" (the job's artifacts/log/<Configuration>/resource-usage.jsonl
// written by the VMR resource monitor), the timeline also gets a "resourceUsage" summary. It has
// machine-wide figures and, for each repository, its CPU time and what the rest of the machine
// was doing during its RepoBuild interval.
//
// With resource samples, the timeline also gets "criticalPathInsights": the underused critical-path
// windows (only one critical-path repository building while the machine CPU stays low). When an
// entry has "innerBinlogs" (the critical-path repositories' own binlogs, listed in the output's
// "innerBinlogCandidates"), the insights also attribute those windows to the tasks that ran then and
// list the most expensive critical-path tasks with the machine's resource use during them.
//
// Usage: dotnet tools/RepoTimeline.cs <manifest.json> <output.json>
// The manifest is a JSON array of { "key": "...", "path": "...", "resourcePath": "...",
// "innerBinlogs": [{ "repository": "...", "file": "...", "path": "..." }] } entries (resourcePath and
// innerBinlogs are optional). The output is a JSON object keyed by manifest key containing either a
// timeline or an error message.

using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Build.Framework;
using Microsoft.Build.Logging.StructuredLogger;

const string CompilerServerGroup = "_compiler-server";
// Machine CPU busy at or below which a stretch with only one critical-path repository building is underused.
const double UnderusedCpuPct = 30;
const double MinimumUnderusedWindowMinutes = 1;
const int MaximumUnderusedWindows = 8;
const int MaximumWindowActivities = 5;
const int MaximumExpensiveTasks = 10;
// Shorter critical-path repositories are not worth downloading their own binlogs for.
const double MinimumInnerBinlogRepoMinutes = 2;

if (args.Length != 2)
{
    Console.Error.WriteLine("Usage: RepoTimeline <manifest.json> <output.json>");
    return 2;
}

var manifest = JsonNode.Parse(File.ReadAllText(args[0]))!.AsArray()
    .Select(entry => (
        Key: (string)entry!["key"]!,
        Path: (string)entry["path"]!,
        ResourcePath: (string?)entry["resourcePath"],
        InnerBinlogs: entry["innerBinlogs"] is JsonArray inner
            ? inner.Select(binlog => new InnerBinlog((string)binlog!["repository"]!, (string)binlog["file"]!, (string)binlog["path"]!)).ToList()
            : null))
    .ToList();
var analyzed = new System.Collections.Concurrent.ConcurrentDictionary<string, JsonObject>();
Parallel.ForEach(
    manifest,
    new ParallelOptions { MaxDegreeOfParallelism = Math.Max(1, Environment.ProcessorCount / 2) },
    entry =>
    {
        try
        {
            analyzed[entry.Key] = Analyze(entry.Path, entry.ResourcePath, entry.InnerBinlogs);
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

static JsonObject Analyze(string binlogPath, string? resourcePath, List<InnerBinlog>? innerBinlogs)
{
    var build = BinaryLog.ReadBuild(binlogPath);
    var intervals = new Dictionary<string, (DateTime Start, DateTime End)>(StringComparer.OrdinalIgnoreCase);
    var dependencies = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);
    var logFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    build.VisitAllChildren<Target>(target =>
    {
        // MoveDotNetBuildLogs moves each repository's logs into artifacts/log/<Configuration>/<repo>/.
        if (target.Name == "MoveDotNetBuildLogs")
        {
            target.VisitAllChildren<Item>(item =>
            {
                if (item.Text.EndsWith(".binlog", StringComparison.OrdinalIgnoreCase))
                {
                    logFiles.Add(item.Text);
                }
            });
            return;
        }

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
        ["innerBinlogCandidates"] = InnerBinlogCandidates(criticalPath, intervals, logFiles),
    };

    if (resourcePath != null && File.Exists(resourcePath))
    {
        ResourceContext? resources = null;
        try
        {
            result["resourceUsage"] = AnalyzeResources(resourcePath, build.StartTime, intervals, out resources);
        }
        catch (Exception exception)
        {
            result["resourceUsageError"] = exception.Message;
        }

        if (resources != null)
        {
            result["criticalPathInsights"] = CriticalPathInsights(resources, intervals, criticalPath, innerBinlogs);
        }
    }

    return result;
}

// The binlogs of the critical-path repositories long enough to be worth attributing, relative to
// artifacts/log/<Configuration>/<repo>/ in the job's BuildLogs artifact.
static JsonArray InnerBinlogCandidates(
    List<string> criticalPath,
    Dictionary<string, (DateTime Start, DateTime End)> intervals,
    HashSet<string> logFiles)
{
    var filesByRepository = new Dictionary<string, SortedSet<string>>(StringComparer.OrdinalIgnoreCase);
    foreach (var logFile in logFiles)
    {
        var match = System.Text.RegularExpressions.Regex.Match(
            logFile.Replace('\\', '/'),
            "/src/(?<repo>[^/]+)/artifacts/log/[^/]+/(?<file>.+\\.binlog)$",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if (match.Success)
        {
            var repository = match.Groups["repo"].Value;
            if (!filesByRepository.TryGetValue(repository, out var files))
            {
                filesByRepository[repository] = files = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
            }
            files.Add(match.Groups["file"].Value);
        }
    }

    var candidates = new JsonArray();
    foreach (var repository in criticalPath)
    {
        var (start, end) = intervals[repository];
        if ((end - start).TotalMinutes < MinimumInnerBinlogRepoMinutes)
        {
            continue;
        }

        var files = filesByRepository.TryGetValue(repository, out var listed) ? listed : ["Build.binlog"];
        foreach (var file in files)
        {
            candidates.Add(new JsonObject { ["repository"] = repository, ["file"] = file });
        }
    }

    return candidates;
}

// Finds the underused critical-path windows and, with the repositories' own binlogs, the tasks that
// ran in them and the most expensive critical-path tasks with the machine's resource use during them.
static JsonObject CriticalPathInsights(
    ResourceContext resources,
    Dictionary<string, (DateTime Start, DateTime End)> intervals,
    List<string> criticalPath,
    List<InnerBinlog>? innerBinlogs)
{
    var windows = intervals.ToDictionary(
        pair => pair.Key,
        pair => (Start: Utc(pair.Value.Start) - resources.ZoneOffset, End: Utc(pair.Value.End) - resources.ZoneOffset),
        StringComparer.OrdinalIgnoreCase);
    var origin = windows.Values.Min(window => window.Start);
    var critical = criticalPath.ToHashSet(StringComparer.OrdinalIgnoreCase);
    var samples = resources.Samples
        .Where(sample => sample.IntervalSeconds > 0 && sample.CpuBusyPct != null)
        .OrderBy(sample => sample.Timestamp)
        .ToList();

    var tasksByRepository = new Dictionary<string, List<TaskRun>>(StringComparer.OrdinalIgnoreCase);
    var analyzedBinlogs = new JsonArray();
    foreach (var inner in innerBinlogs ?? [])
    {
        try
        {
            if (!windows.TryGetValue(inner.Repository, out var repoWindow))
            {
                throw new InvalidOperationException("The repository has no RepoBuild interval.");
            }

            var runs = ReadTaskRuns(inner.Path, inner.Repository, repoWindow, resources.ZoneOffset);
            if (!tasksByRepository.TryGetValue(inner.Repository, out var list))
            {
                tasksByRepository[inner.Repository] = list = [];
            }
            list.AddRange(runs);
            analyzedBinlogs.Add(new JsonObject { ["repository"] = inner.Repository, ["file"] = inner.File, ["tasks"] = runs.Count });
        }
        catch (Exception exception)
        {
            analyzedBinlogs.Add(new JsonObject { ["repository"] = inner.Repository, ["file"] = inner.File, ["error"] = exception.Message });
        }
    }

    // Underused windows: consecutive samples in which the only repository building is on the critical
    // path and the machine CPU stays at or below the threshold. A single busier sample of the same
    // repository is bridged when the window's average stays at or below the threshold.
    var found = new List<UnderusedWindow>();
    UnderusedWindow? current = null;
    Sample? bridge = null;
    void Close()
    {
        if (current != null)
        {
            var (repoStart, repoEnd) = windows[current.Repository];
            var start = Max(current.Start, repoStart);
            var end = Min(current.End, repoEnd);
            if ((end - start).TotalMinutes >= MinimumUnderusedWindowMinutes)
            {
                found.Add(current with { Start = start, End = end });
            }
        }
        current = null;
        bridge = null;
    }

    foreach (var sample in samples)
    {
        var sampleEnd = Utc(sample.Timestamp);
        var sampleStart = sampleEnd.AddSeconds(-sample.IntervalSeconds);
        var active = windows
            .Where(pair => Overlap(sampleStart, sampleEnd, pair.Value.Start, pair.Value.End) > 2)
            .Select(pair => pair.Key)
            .ToList();
        var solo = active.Count == 1 && critical.Contains(active[0]) ? active[0] : null;
        var busy = sample.CpuBusyPct!.Value;
        if (solo == null)
        {
            Close();
            continue;
        }

        if (busy > UnderusedCpuPct)
        {
            if (current != null && bridge == null && current.Repository == solo)
            {
                bridge = sample;
            }
            else
            {
                Close();
            }
            continue;
        }

        var gapAllowance = 5 + (bridge?.IntervalSeconds ?? 0);
        if (current != null && current.Repository == solo && (sampleStart - current.End).TotalSeconds <= gapAllowance)
        {
            var extended = bridge == null ? current : current.Add(bridge);
            extended = extended.Add(sample);
            if (extended.AverageBusy <= UnderusedCpuPct)
            {
                current = extended;
                bridge = null;
                continue;
            }
        }

        Close();
        current = new UnderusedWindow(solo, sampleStart, sampleEnd, 0, 0, 0).Add(sample);
    }
    Close();

    var hasTasks = innerBinlogs != null;
    var windowArray = new JsonArray();
    foreach (var window in found.OrderByDescending(window => window.End - window.Start).Take(MaximumUnderusedWindows))
    {
        var entry = new JsonObject
        {
            ["repository"] = window.Repository,
            ["startMinute"] = Minutes(window.Start - origin),
            ["durationMinutes"] = Minutes(window.End - window.Start),
            ["cpuBusyAvgPct"] = Round(window.AverageBusy, 1),
            ["cpuBusyPeakPct"] = Round(window.PeakBusy, 1),
        };
        if (hasTasks && tasksByRepository.TryGetValue(window.Repository, out var runs))
        {
            var clipped = runs
                .Select(run => run with { Start = Max(run.Start, window.Start), End = Min(run.End, window.End) })
                .Where(run => run.End > run.Start)
                .ToList();
            entry["untrackedMinutes"] = Minutes((window.End - window.Start) - TimeSpan.FromSeconds(UnionSeconds(clipped)));
            var activities = new JsonArray();
            foreach (var group in GroupTaskRuns(clipped).Take(MaximumWindowActivities))
            {
                var activity = group.ToJson();
                // The window already names the repository.
                activity.Remove("repository");
                activity["minutes"] = Round(group.UnionMinutes, 2);
                activities.Add(activity);
            }
            entry["activities"] = activities;
        }
        windowArray.Add(entry);
    }

    var insights = new JsonObject
    {
        ["schemaVersion"] = 1,
        ["cpuThresholdPct"] = UnderusedCpuPct,
        ["underusedMinutes"] = Round(found.Sum(window => (window.End - window.Start).TotalMinutes), 2),
        ["underusedWindows"] = windowArray,
    };

    if (hasTasks)
    {
        // The most expensive critical-path tasks by the wall time they occupied, with the machine's
        // resource use during that time.
        var expensive = new JsonArray();
        foreach (var group in GroupTaskRuns(tasksByRepository.Values.SelectMany(runs => runs).ToList())
            .Where(group => group.UnionMinutes >= 0.25)
            .Take(MaximumExpensiveTasks))
        {
            var merged = MergeIntervals(group.Runs.Select(run => (run.Start, run.End)));
            double busyTotal = 0, busyWeight = 0, busyPeak = 0, memoryPeak = 0, rssPeak = 0;
            foreach (var sample in samples)
            {
                var sampleEnd = Utc(sample.Timestamp);
                var sampleStart = sampleEnd.AddSeconds(-sample.IntervalSeconds);
                var overlap = merged.Sum(interval => Overlap(sampleStart, sampleEnd, interval.Start, interval.End));
                if (overlap <= 0)
                {
                    continue;
                }

                busyTotal += overlap * sample.CpuBusyPct!.Value;
                busyWeight += overlap;
                busyPeak = Math.Max(busyPeak, sample.CpuBusyPct.Value);
                memoryPeak = Math.Max(memoryPeak, Math.Max(sample.MemUsedBytes ?? 0, sample.MemUsedMaxBytes ?? 0));
                rssPeak = Math.Max(rssPeak, sample.Groups.GetValueOrDefault(group.Repository)?.PeakRssBytes ?? 0);
            }

            var entry = group.ToJson();
            entry["minutes"] = Round(group.UnionMinutes, 2);
            entry["instances"] = group.Runs.Count;
            entry["startMinute"] = Minutes(merged[0].Start - origin);
            entry["endMinute"] = Minutes(merged[^1].End - origin);
            entry["cpuBusyAvgPct"] = busyWeight > 0 ? Round(busyTotal / busyWeight, 1) : null;
            entry["cpuBusyPeakPct"] = busyWeight > 0 ? Round(busyPeak, 1) : null;
            entry["memUsedPeakGB"] = memoryPeak > 0 ? Gigabytes(memoryPeak) : null;
            entry["repoRssPeakGB"] = rssPeak > 0 ? Gigabytes(rssPeak) : null;
            RemoveNulls(entry);
            expensive.Add(entry);
        }
        insights["expensiveTasks"] = expensive;
        insights["innerBinlogs"] = analyzedBinlogs;
    }

    return insights;
}

// Groups task runs by repository, task and target, ordered by the wall time they occupied.
static List<TaskGroup> GroupTaskRuns(List<TaskRun> runs) =>
    runs
        .GroupBy(run => (run.Repository, run.Task, run.Target))
        .Select(group => new TaskGroup(group.Key.Repository, group.Key.Task, group.Key.Target, group.ToList()))
        .OrderByDescending(group => group.UnionMinutes)
        .ThenBy(group => group.Task, StringComparer.Ordinal)
        .ToList();

// Reads the task runs from a repository's own binlog, aligned to UTC. The binlog's timestamps use
// the agent's clock like the root binlog's, so the root offset normally applies; a binlog written by
// another toolset can differ by a time zone, so the offset is re-derived when it does not fit the
// repository's RepoBuild interval.
static List<TaskRun> ReadTaskRuns(string path, string repository, (DateTime Start, DateTime End) repoWindow, TimeSpan rootOffset)
{
    var targets = new Dictionary<(int, int, int), string>();
    var started = new Dictionary<(int, int, int, int), (string Task, string Project, DateTime Start)>();
    var commands = new Dictionary<(int, int, int, int), string>();
    var raw = new List<(string Task, string Target, string Project, string? Command, DateTime Start, DateTime End)>();
    DateTime? buildStart = null;
    DateTime buildEnd = default;
    foreach (var record in new BinLogReader().ReadRecords(path))
    {
        var args = record.Args;
        if (args == null)
        {
            continue;
        }

        if (args.Timestamp > buildEnd)
        {
            buildEnd = args.Timestamp;
        }
        var context = args.BuildEventContext;
        switch (args)
        {
            case BuildStartedEventArgs:
                buildStart ??= args.Timestamp;
                break;
            case TargetStartedEventArgs target when context != null:
                targets[(context.NodeId, context.ProjectContextId, context.TargetId)] = target.TargetName;
                break;
            case TaskStartedEventArgs task when context != null:
                // MSBuild and CallTarget only wait for other targets, which are attributed themselves.
                if (task.TaskName is not ("MSBuild" or "CallTarget"))
                {
                    started[(context.NodeId, context.ProjectContextId, context.TargetId, context.TaskId)] =
                        (task.TaskName, Path.GetFileName(task.ProjectFile ?? ""), task.Timestamp);
                }
                break;
            case TaskCommandLineEventArgs commandLine when context != null:
                var commandKey = (context.NodeId, context.ProjectContextId, context.TargetId, context.TaskId);
                if (started.TryGetValue(commandKey, out var owner) && owner.Task == "Exec" && commandLine.CommandLine is string command)
                {
                    commands[commandKey] = command;
                }
                break;
            case TaskFinishedEventArgs when context != null:
                var key = (context.NodeId, context.ProjectContextId, context.TargetId, context.TaskId);
                if (started.Remove(key, out var run))
                {
                    raw.Add((
                        run.Task,
                        targets.GetValueOrDefault((context.NodeId, context.ProjectContextId, context.TargetId), ""),
                        run.Project,
                        commands.Remove(key, out var text) ? text : null,
                        run.Start,
                        args.Timestamp));
                }
                break;
        }
    }

    if (buildStart is not DateTime start)
    {
        throw new InvalidOperationException("The binlog has no BuildStarted event.");
    }

    var tolerance = TimeSpan.FromMinutes(2);
    var derived = TimeSpan.FromMinutes(Math.Round((Utc(start) - repoWindow.Start).TotalMinutes / 15) * 15);
    TimeSpan? offset = null;
    foreach (var candidate in new[] { rootOffset, derived })
    {
        if (Utc(start) - candidate >= repoWindow.Start - tolerance && Utc(buildEnd) - candidate <= repoWindow.End + tolerance)
        {
            offset = candidate;
            break;
        }
    }
    if (offset is not TimeSpan zone)
    {
        throw new InvalidOperationException("The binlog does not fall within the repository's RepoBuild interval.");
    }

    return raw
        .Where(run => run.End > run.Start)
        .Select(run => new TaskRun(
            repository,
            run.Task,
            run.Target,
            run.Project,
            CommandSummary(run.Command),
            Utc(run.Start) - zone,
            Utc(run.End) - zone))
        .ToList();
}

static string? CommandSummary(string? command)
{
    if (string.IsNullOrWhiteSpace(command))
    {
        return null;
    }

    var collapsed = System.Text.RegularExpressions.Regex.Replace(command.Trim(), "\\s+", " ");
    return collapsed.Length <= 160 ? collapsed : collapsed[..157] + "...";
}

static List<(DateTime Start, DateTime End)> MergeIntervals(IEnumerable<(DateTime Start, DateTime End)> intervals)
{
    var merged = new List<(DateTime Start, DateTime End)>();
    foreach (var (start, end) in intervals.OrderBy(interval => interval.Start))
    {
        if (merged.Count > 0 && start <= merged[^1].End)
        {
            merged[^1] = (merged[^1].Start, Max(merged[^1].End, end));
        }
        else
        {
            merged.Add((start, end));
        }
    }
    return merged;
}

static double UnionSeconds(IEnumerable<TaskRun> runs) =>
    MergeIntervals(runs.Select(run => (run.Start, run.End))).Sum(interval => (interval.End - interval.Start).TotalSeconds);

static double Overlap(DateTime leftStart, DateTime leftEnd, DateTime rightStart, DateTime rightEnd) =>
    Math.Max(0, (Min(leftEnd, rightEnd) - Max(leftStart, rightStart)).TotalSeconds);

// Binlog timestamps are marked Local but hold the agent's clock (UTC on Linux and Windows), so they
// are reinterpreted rather than converted.
static DateTime Utc(DateTime value) => DateTime.SpecifyKind(value, DateTimeKind.Utc);

static JsonObject AnalyzeResources(
    string path,
    DateTime binlogBuildStart,
    Dictionary<string, (DateTime Start, DateTime End)> intervals,
    out ResourceContext context)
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
                var groups = new Dictionary<string, GroupSample>(StringComparer.OrdinalIgnoreCase);
                if (record["groups"] is JsonObject groupObject)
                {
                    foreach (var (name, value) in groupObject)
                    {
                        groups[name] = new GroupSample(
                            Number(value?["cpu_cores"]) ?? 0,
                            Number(value?["rss_bytes"]),
                            Number(value?["io_read_bytes_per_s"]),
                            Number(value?["io_write_bytes_per_s"]),
                            Number(value?["job_cpu_cores"]),
                            Number(value?["rss_max_bytes"]));
                    }
                }
                var compilerServers = new List<(int Pid, double Cores)>();
                if (record["compiler_servers"] is JsonArray serverArray)
                {
                    foreach (var server in serverArray)
                    {
                        if (Number(server?["pid"]) is double pid && Number(server?["cpu_cores"]) is double serverCores)
                        {
                            compilerServers.Add(((int)pid, serverCores));
                        }
                    }
                }
                var topOther = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
                if (record["top_other"] is JsonArray topOtherArray)
                {
                    foreach (var process in topOtherArray)
                    {
                        var name = (string?)process?["name"];
                        var cores = Number(process?["cpu_cores"]);
                        if (!string.IsNullOrWhiteSpace(name) && cores is double value)
                        {
                            topOther[name] = Math.Max(topOther.GetValueOrDefault(name), value);
                        }
                    }
                }
                samples.Add(new Sample(
                    Timestamp(record["ts"]),
                    Number(record["interval_s"]) ?? 0,
                    Number(record["cpu_busy_pct"]),
                    Number(record["psi_cpu_some_pct"]),
                    groups,
                    topOther,
                    Number(record["cpu_iowait_pct"]),
                    Number(record["cpu_steal_pct"]),
                    Number(record["load_1m"]),
                    Number(record["runnable"]),
                    Number(record["blocked"]),
                    Number(record["mem_dirty_bytes"]),
                    Number(record["disk_avg_queue"]),
                    Number(record["psi_memory_some_pct"]),
                    Number(record["psi_memory_full_pct"]),
                    Number(record["psi_io_some_pct"]),
                    Number(record["psi_io_full_pct"]),
                    Number(record["cgroup_memory_bytes"]),
                    Number(record["cgroup_cpu_throttled_pct"]),
                    Number(record["build_unattributed_cpu_cores"]),
                    compilerServers,
                    Number(record["net_rx_bytes_per_s"]),
                    Number(record["net_tx_bytes_per_s"]),
                    Number(record["mem_used_bytes"]),
                    Number(record["mem_used_max_bytes"])));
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

    var windows = intervals.ToDictionary(
        pair => pair.Key,
        pair => (Start: DateTime.SpecifyKind(pair.Value.Start, DateTimeKind.Unspecified) - zoneOffset,
                 End: DateTime.SpecifyKind(pair.Value.End, DateTimeKind.Unspecified) - zoneOffset),
        StringComparer.OrdinalIgnoreCase);
    context = new ResourceContext(samples, zoneOffset);
    context = new ResourceContext(samples, zoneOffset);
    var serverOwners = CompilerServerOwners(summary, (string?)start["repo_root"], intervals.Keys);
    var compilerShares = samples.Select(sample => CompilerShares(sample, windows, serverOwners)).ToList();

    var repos = new JsonArray();
    foreach (var (repository, interval) in intervals.OrderBy(pair => pair.Value.Start).ThenBy(pair => pair.Key))
    {
        var (windowStart, windowEnd) = windows[repository];
        double weight = 0, busy = 0, busyWeight = 0, own = 0, psi = 0, psiWeight = 0, compiler = 0, soloWeight = 0;
        double ownReadBytes = 0, ownWriteBytes = 0, ownPeakMemoryBytes = 0, netRxBytes = 0, netTxBytes = 0;
        bool hasNetwork = false;
        var others = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < samples.Count; index++)
        {
            var sample = samples[index];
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
            var ownGroup = sample.Groups.GetValueOrDefault(repository);
            var ownCores = ownGroup?.EffectiveCores ?? 0;
            own += w * ownCores;
            ownPeakMemoryBytes = Math.Max(ownPeakMemoryBytes, ownGroup?.PeakRssBytes ?? 0);
            ownReadBytes += (ownGroup?.ReadBytesPerSecond ?? 0) * overlap;
            ownWriteBytes += (ownGroup?.WriteBytesPerSecond ?? 0) * overlap;
            var shares = compilerShares[index];
            var compilerShare = shares.Shares.GetValueOrDefault(repository);
            compiler += w * compilerShare;
            if (shares.Active.Count == 1)
            {
                soloWeight += w;
            }
            foreach (var (name, group) in sample.Groups)
            {
                if (name.Equals(repository, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                // The compiler server share that this repository caused is its own work, not contention.
                var cores = name.Equals(CompilerServerGroup, StringComparison.OrdinalIgnoreCase)
                    ? Math.Max(0, group.EffectiveCores - compilerShare)
                    : group.EffectiveCores;
                others[name] = others.GetValueOrDefault(name) + w * cores;
            }
            if (sample.CpuBusyPct is double busyPct)
            {
                busy += w * busyPct;
                busyWeight += w;
                var (build, other) = UnattributedCores(sample, busyPct, cpuCount);
                if (build > 0)
                {
                    others["_build-unattributed"] = others.GetValueOrDefault("_build-unattributed") + w * build;
                }
                if (other > 0)
                {
                    others["_unattributed"] = others.GetValueOrDefault("_unattributed") + w * other;
                }
            }
            if (sample.PsiCpuSomePct is double psiValue)
            {
                psi += w * psiValue;
                psiWeight += w;
            }
            if (sample.NetRxBytesPerSecond is double rx)
            {
                hasNetwork = true;
                netRxBytes += rx * overlap;
                netTxBytes += (sample.NetTxBytesPerSecond ?? 0) * overlap;
            }
        }

        if (weight <= 0)
        {
            continue;
        }

        var durationSeconds = (windowEnd - windowStart).TotalSeconds;
        var summaryGroup = summary?["groups"]?[repository];
        var cpuSeconds = Number(summaryGroup?["cpu_s"]) ?? own * durationSeconds / weight;
        var busyAverage = busyWeight > 0 ? busy / busyWeight : (double?)null;
        var ownAverage = own / weight;
        var compilerAverage = compiler / weight;
        var entry = new JsonObject
        {
            ["repository"] = repository,
            ["cpuMinutes"] = Round(cpuSeconds / 60),
            ["jobCpuMinutes"] = Round(Number(summaryGroup?["job_cpu_s"]) / 60),
            ["compilerServerCpuMinutes"] = compilerAverage > 0 ? Round(compilerAverage * durationSeconds / 60) : null,
            ["soloPct"] = Round(100 * soloWeight / weight, 1),
            ["machineBusyPct"] = busyAverage is double b ? Round(b, 1) : null,
            ["otherCores"] = busyAverage is double b2 ? Round(Math.Max(0, b2 / 100 * cpuCount - ownAverage - compilerAverage)) : null,
            ["peakMemoryGB"] = ownPeakMemoryBytes > 0 ? Gigabytes(ownPeakMemoryBytes) : null,
            ["loweredPriorityPct"] = LoweredPriorityPct([summaryGroup], (string?)start["priority_scale"]),
            ["readGB"] = ownReadBytes > 0 ? Gigabytes(ownReadBytes) : null,
            ["writeGB"] = ownWriteBytes > 0 ? Gigabytes(ownWriteBytes) : null,
            ["netRxGB"] = hasNetwork ? Gigabytes(netRxBytes) : null,
            ["netTxGB"] = hasNetwork ? Gigabytes(netTxBytes) : null,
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

    var os = (string?)start["os"];
    var usage = new JsonObject
    {
        ["schemaVersion"] = 5,
        ["monitorVersion"] = Number(start["version"]) ?? 1,
        // Set when the monitor also read memory between samples, so peaks include short spikes.
        ["peakIntervalSeconds"] = Number(start["peak_interval_s"]),
        ["priorityScale"] = (string?)start["priority_scale"],
        ["os"] = os,
        ["arch"] = (string?)start["arch"],
        ["processArch"] = (string?)start["process_arch"],
        ["cpuCount"] = cpuCount,
        ["cpuModel"] = (string?)start["cpu_model"],
        ["cpuLimitCores"] = Round(Number(start["cpu_limit_cores"])),
        ["container"] = start["container"] is JsonValue containerValue && containerValue.TryGetValue<bool>(out var isContainer) ? isContainer : null,
        ["filesystem"] = (string?)start["filesystem"],
        ["image"] = AgentImage(start["agent"]),
        ["samples"] = samples.Count,
        ["intervalSeconds"] = Number(start["interval_s"]),
        ["complete"] = summary != null,
        ["cpuIowaitAvgPct"] = WeightedAverage(samples, sample => sample.CpuIowaitPct),
        ["cpuStealAvgPct"] = WeightedAverage(samples, sample => sample.CpuStealPct),
        ["load1mPeak"] = Peak(samples, sample => sample.Load1m),
        ["runnablePeak"] = Peak(samples, sample => sample.Runnable),
        ["blockedPeak"] = Peak(samples, sample => sample.Blocked),
        ["memDirtyPeakGB"] = Gigabytes(Peak(samples, sample => sample.MemDirtyBytes)),
        ["diskQueuePeak"] = Peak(samples, sample => sample.DiskAverageQueue),
        ["psiCpuSomePeakPct"] = Peak(samples, sample => sample.PsiCpuSomePct),
        ["psiMemorySomePeakPct"] = Peak(samples, sample => sample.PsiMemorySomePct),
        ["psiMemoryFullPeakPct"] = Peak(samples, sample => sample.PsiMemoryFullPct),
        ["psiIoSomePeakPct"] = Peak(samples, sample => sample.PsiIoSomePct),
        ["psiIoFullPeakPct"] = Peak(samples, sample => sample.PsiIoFullPct),
        ["cgroupMemoryPeakGB"] = Gigabytes(Peak(samples, sample => sample.CgroupMemoryBytes)),
        ["cgroupCpuThrottledPeakPct"] = Peak(samples, sample => sample.CgroupCpuThrottledPct),
    };
    if (summary != null)
    {
        usage["durationMinutes"] = Round(Number(summary["duration_s"]) / 60);
        usage["cpuBusyAvgPct"] = Round(Number(summary["cpu_busy_avg_pct"]), 1);
        usage["cpuSaturatedPct"] = Round(Number(summary["cpu_saturated_pct"]), 1);
        usage["cpuOversubscribedPct"] = Round(Number(summary["cpu_oversubscribed_pct"]), 1);
        usage["memTotalGB"] = Gigabytes(Number(summary["mem_total_bytes"]));
        usage["memUsedPeakGB"] = Gigabytes(Number(summary["mem_used_peak_bytes"]));
        usage["memAvailableMinGB"] = Gigabytes(Number(summary["mem_available_min_bytes"]));
        usage["commitPeakGB"] = Gigabytes(Number(summary["commit_peak_bytes"]));
        usage["commitLimitGB"] = Gigabytes(Number(summary["commit_limit_bytes"]));
        usage["memCompressedPeakGB"] = Gigabytes(Number(summary["mem_compressed_peak_bytes"]));
        usage["memPressurePeakLevel"] = Number(summary["mem_pressure_peak_level"]);
        usage["memPressureWarnPct"] = Round(Number(summary["mem_pressure_warn_pct"]), 1);
        usage["swapUsedPeakGB"] = Gigabytes(Number(summary["swap_used_peak_bytes"]));
        usage["swapInGB"] = Gigabytes(Number(summary["swap_in_bytes"]));
        usage["swapOutGB"] = Gigabytes(Number(summary["swap_out_bytes"]));
        usage["majorFaults"] = Round(Number(summary["major_faults"]), 0);
        // Each OS counts a different event, so only compare faults between runs of the same job.
        usage["majorFaultsKind"] = usage["majorFaults"] is null ? null
            : os?.Contains("Windows", StringComparison.OrdinalIgnoreCase) == true ? "hard-faults"
            : os?.StartsWith("Darwin", StringComparison.OrdinalIgnoreCase) == true ? "page-ins"
            : "major-faults";
        usage["diskReadGB"] = Gigabytes(Number(summary["disk_read_bytes"]));
        usage["diskWriteGB"] = Gigabytes(Number(summary["disk_write_bytes"]));
        usage["diskBusyPeakPct"] = Round(Number(summary["disk_busy_peak_pct"]), 1);
        usage["diskQueuePeak"] = Round(Number(summary["disk_avg_queue_peak"]), 1) ?? usage["diskQueuePeak"]?.DeepClone();
        usage["diskFreeMinGB"] = Gigabytes(Number(summary["disk_free_min_bytes"]));
        usage["netRxGB"] = Gigabytes(Number(summary["net_rx_bytes"]));
        usage["netTxGB"] = Gigabytes(Number(summary["net_tx_bytes"]));
        usage["processStarts"] = Number(summary["process_starts"]) is double starts ? Math.Round(starts) : null;
        usage["psiMemoryFullPeakPct"] = Round(Number(summary["psi_memory_full_peak_pct"]), 1) ?? usage["psiMemoryFullPeakPct"]?.DeepClone();
        usage["psiIoFullPeakPct"] = Round(Number(summary["psi_io_full_peak_pct"]), 1) ?? usage["psiIoFullPeakPct"]?.DeepClone();
        // The monitor's unaccounted CPU compares busy CPU with sampled processes only. With Windows Job
        // Object accounting, exclude the job CPU of processes that exited between samples, which
        // buildUnattributedCpuMinutes and the groups' jobCpuMinutes already count.
        usage["unattributedCpuMinutes"] = Number(summary["build_cpu_s"]) is null
            ? Round(Number(summary["unaccounted_cpu_s"]) / 60)
            : Round(samples.Sum(sample => sample.CpuBusyPct is double busyPct
                ? UnattributedCores(sample, busyPct, cpuCount).Other * sample.IntervalSeconds
                : 0) / 60);
        usage["compilerServerCpuMinutes"] = Round(Number(summary["groups"]?[CompilerServerGroup]?["cpu_s"]) / 60);
        usage["otherProcessesCpuMinutes"] = Round(Number(summary["groups"]?["_other"]?["cpu_s"]) / 60);
        usage["samplerCpuMinutes"] = Round(Number(summary["sampler_cpu_s"]) / 60);
        usage["loweredPriorityPct"] = LoweredPriorityPct(
            (summary["groups"] as JsonObject)?.Select(pair => pair.Value) ?? [],
            (string?)start["priority_scale"]);
        // Windows build Job Object accounting: the whole build process tree, including processes the
        // sampler never saw.
        usage["buildCpuMinutes"] = Round(Number(summary["build_cpu_s"]) / 60);
        usage["buildUnattributedCpuMinutes"] = Round(Number(summary["build_unattributed_cpu_s"]) / 60);
        usage["buildProcessStarts"] = Number(summary["build_process_starts"]);
        usage["buildCommitPeakGB"] = Gigabytes(Number(summary["build_commit_peak_bytes"]));
        usage["buildReadGB"] = Gigabytes(Number(summary["build_io_read_bytes"]));
        usage["buildWriteGB"] = Gigabytes(Number(summary["build_io_write_bytes"]));

        var groups = new JsonArray();
        if (summary["groups"] is JsonObject summaryGroups)
        {
            foreach (var (name, group) in summaryGroups
                .OrderByDescending(pair => Math.Max(Number(pair.Value?["cpu_s"]) ?? 0, Number(pair.Value?["job_cpu_s"]) ?? 0))
                .ThenBy(pair => pair.Key))
            {
                var entry = new JsonObject
                {
                    ["name"] = name,
                    ["cpuMinutes"] = Round(Number(group?["cpu_s"]) / 60),
                    ["jobCpuMinutes"] = Round(Number(group?["job_cpu_s"]) / 60),
                    ["peakMemoryGB"] = Gigabytes(Number(group?["rss_peak_bytes"])),
                    ["loweredPriorityPct"] = LoweredPriorityPct([group], (string?)start["priority_scale"]),
                    ["activeMinutes"] = Round(Number(group?["active_s"]) / 60),
                    ["processStarts"] = Number(group?["job_process_starts"]) ?? Number(group?["new_procs"]),
                    ["readGB"] = Gigabytes(Number(group?["io_read_bytes"])),
                    ["writeGB"] = Gigabytes(Number(group?["io_write_bytes"])),
                };
                RemoveNulls(entry);
                groups.Add(entry);
            }
        }
        usage["groups"] = groups;

        var compilerServers = new JsonArray();
        if (summary["compiler_servers"] is JsonArray servers)
        {
            var serverRepositories = new Dictionary<int, Dictionary<string, double>>();
            for (var index = 0; index < samples.Count; index++)
            {
                var sample = samples[index];
                var groupCores = sample.Groups.GetValueOrDefault(CompilerServerGroup)?.EffectiveCores ?? 0;
                if (groupCores <= 0)
                {
                    continue;
                }

                // Attributes each instance's CPU in proportion to the repositories' share of the
                // compiler server group in the same sample.
                foreach (var (pid, cores) in sample.CompilerServers)
                {
                    if (!serverRepositories.TryGetValue(pid, out var byRepository))
                    {
                        serverRepositories[pid] = byRepository = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
                    }

                    if (serverOwners.TryGetValue(pid, out var owner) && compilerShares[index].Active.Contains(owner))
                    {
                        byRepository[owner] = byRepository.GetValueOrDefault(owner) + cores * sample.IntervalSeconds;
                        continue;
                    }

                    foreach (var (repository, portion) in compilerShares[index].PoolPortions)
                    {
                        byRepository[repository] = byRepository.GetValueOrDefault(repository) + cores * portion * sample.IntervalSeconds;
                    }
                }
            }

            foreach (var server in servers.OrderByDescending(server => Number(server?["cpu_s"]) ?? 0))
            {
                var pid = Number(server?["pid"]) is double pidValue ? (int)pidValue : -1;
                var repositories = new JsonObject();
                foreach (var (repository, seconds) in serverRepositories.GetValueOrDefault(pid, [])
                    .OrderByDescending(pair => pair.Value)
                    .Take(3))
                {
                    if (seconds >= 30)
                    {
                        repositories[repository] = Round(seconds / 60);
                    }
                }

                var entry = new JsonObject
                {
                    ["toolset"] = CompilerServerToolset(server, (string?)start["repo_root"]),
                    ["owner"] = serverOwners.GetValueOrDefault(pid),
                    ["cpuMinutes"] = Round(Number(server?["cpu_s"]) / 60),
                    ["peakMemoryGB"] = Gigabytes(Number(server?["rss_peak_bytes"])),
                    ["firstMinute"] = Round(Number(server?["first_seen_s"]) / 60, 1),
                    ["lastMinute"] = Round(Number(server?["last_seen_s"]) / 60, 1),
                    ["repos"] = repositories,
                };
                RemoveNulls(entry);
                compilerServers.Add(entry);
            }
        }
        if (compilerServers.Count > 0)
        {
            usage["compilerServers"] = compilerServers;
        }
    }

    // The summary's _other.top_processes has each external process's total CPU (monitor v2); the
    // per-sample top_other has its peak cores.
    var externalCpu = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
    if (summary?["groups"]?["_other"]?["top_processes"] is JsonArray topProcesses)
    {
        foreach (var process in topProcesses)
        {
            if ((string?)process?["name"] is string name && Number(process?["cpu_s"]) is double cpu)
            {
                externalCpu[name] = externalCpu.GetValueOrDefault(name) + cpu;
            }
        }
    }
    var externalPeaks = samples
        .SelectMany(sample => sample.TopOther)
        .GroupBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase)
        .ToDictionary(group => group.Key, group => group.Max(pair => pair.Value), StringComparer.OrdinalIgnoreCase);
    var msbuildCpuSeconds = externalCpu
        .Where(pair => IsBuildOwnedProcess(pair.Key))
        .Sum(pair => pair.Value);
    if (msbuildCpuSeconds > 0)
    {
        usage["msbuildCpuMinutes"] = Round(msbuildCpuSeconds / 60);
        usage["otherProcessesCpuMinutes"] = Round(Math.Max(
            0,
            (Number(summary?["groups"]?["_other"]?["cpu_s"]) ?? 0) - msbuildCpuSeconds) / 60);
        if (usage["groups"] is JsonArray groups)
        {
            var other = groups.OfType<JsonObject>()
                .FirstOrDefault(group => (string?)group["name"] == "_other");
            if (other is not null)
            {
                other["cpuMinutes"] = usage["otherProcessesCpuMinutes"]?.DeepClone();
            }
            groups.Add(new JsonObject
            {
                ["name"] = "_msbuild",
                ["cpuMinutes"] = usage["msbuildCpuMinutes"]?.DeepClone(),
            });
        }
    }
    var externalProcesses = new JsonArray();
    foreach (var name in externalPeaks.Keys.Union(externalCpu.Keys, StringComparer.OrdinalIgnoreCase)
        .Where(name => !IsBuildOwnedProcess(name))
        .OrderByDescending(name => externalCpu.GetValueOrDefault(name))
        .ThenByDescending(name => externalPeaks.GetValueOrDefault(name))
        .ThenBy(name => name, StringComparer.OrdinalIgnoreCase)
        .Take(10))
    {
        var entry = new JsonObject
        {
            ["name"] = name,
            ["cpuMinutes"] = externalCpu.TryGetValue(name, out var cpu) ? Round(cpu / 60) : null,
            ["peakCores"] = externalPeaks.TryGetValue(name, out var peak) ? Round(peak) : null,
        };
        RemoveNulls(entry);
        externalProcesses.Add(entry);
    }
    usage["externalProcesses"] = externalProcesses;
    usage["repos"] = repos;

    // Omit figures the platform does not report (for example PSI outside Linux).
    RemoveNulls(usage);
    return usage;
}

static bool IsBuildOwnedProcess(string name) =>
    name.Equals("MSBuild", StringComparison.OrdinalIgnoreCase) ||
    name.Equals("MSBuild.exe", StringComparison.OrdinalIgnoreCase);

static string? AgentImage(JsonNode? agent)
{
    var image = (string?)agent?["ImageOS"];
    var version = (string?)agent?["ImageVersion"];
    return image == null && version == null ? null : string.Join(" ", new[] { image, version }.Where(value => value != null));
}

// Maps compiler server PIDs to the repository whose own toolset they run from (for example roslyn's
// bootstrap compiler under src/roslyn/). Instances from a shared toolset map to no repository.
static Dictionary<int, string> CompilerServerOwners(JsonObject? summary, string? repoRoot, IEnumerable<string> repositories)
{
    var owners = new Dictionary<int, string>();
    if (summary?["compiler_servers"] is not JsonArray servers)
    {
        return owners;
    }

    foreach (var server in servers)
    {
        if (Number(server?["pid"]) is not double pid || CompilerServerToolset(server, repoRoot) is not string toolset)
        {
            continue;
        }

        var owner = repositories
            .Where(repository => toolset.StartsWith($"src/{repository}/", StringComparison.OrdinalIgnoreCase))
            .MaxBy(repository => repository.Length);
        if (owner != null)
        {
            owners[(int)pid] = owner;
        }
    }

    return owners;
}

// The compiler server's path relative to the VMR root, which identifies its toolset.
static string? CompilerServerToolset(JsonNode? server, string? repoRoot)
{
    if ((string?)server?["command_line"] is not string commandLine)
    {
        return null;
    }

    var normalized = commandLine.Replace('\\', '/');
    var marker = normalized.IndexOf("VBCSCompiler", StringComparison.OrdinalIgnoreCase);
    if (marker < 0)
    {
        return null;
    }

    var pathStart = normalized.LastIndexOfAny(['"', ' '], marker) + 1;
    var pathEnd = normalized.IndexOfAny(['"', ' '], marker);
    var path = normalized[pathStart..(pathEnd < 0 ? normalized.Length : pathEnd)];
    var root = repoRoot?.Replace('\\', '/').TrimEnd('/');
    if (!string.IsNullOrEmpty(root) && path.StartsWith(root + "/", StringComparison.OrdinalIgnoreCase))
    {
        path = path[(root.Length + 1)..];
    }

    return path;
}

// Splits a sample's compiler server CPU across the repositories building during it. Instances that run
// from a repository's own toolset go to that repository. The rest is split in proportion to each
// repository's own CPU, which is exact while a single repository builds and an estimate otherwise.
static CompilerShare CompilerShares(
    Sample sample,
    Dictionary<string, (DateTime Start, DateTime End)> windows,
    Dictionary<int, string> serverOwners)
{
    var shares = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
    var portions = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
    var sampleEnd = DateTime.SpecifyKind(sample.Timestamp, DateTimeKind.Unspecified);
    var sampleStart = sampleEnd.AddSeconds(-sample.IntervalSeconds);
    var active = windows
        .Where(pair => Min(sampleEnd, pair.Value.End) > Max(sampleStart, pair.Value.Start))
        .Select(pair => pair.Key)
        .ToHashSet(StringComparer.OrdinalIgnoreCase);
    if (active.Count == 0)
    {
        return new CompilerShare(shares, portions, active);
    }

    var weights = active.ToDictionary(
        repository => repository,
        repository => sample.Groups.GetValueOrDefault(repository)?.EffectiveCores ?? 0,
        StringComparer.OrdinalIgnoreCase);
    var total = weights.Values.Sum();
    foreach (var repository in active)
    {
        portions[repository] = total > 0 ? weights[repository] / total : 1.0 / active.Count;
    }

    var compilerCores = sample.Groups.GetValueOrDefault(CompilerServerGroup)?.EffectiveCores ?? 0;
    if (compilerCores <= 0)
    {
        return new CompilerShare(shares, portions, active);
    }

    double assigned = 0;
    foreach (var (pid, cores) in sample.CompilerServers)
    {
        if (serverOwners.TryGetValue(pid, out var owner) && active.Contains(owner))
        {
            shares[owner] = shares.GetValueOrDefault(owner) + cores;
            assigned += cores;
        }
    }

    var pool = Math.Max(0, compilerCores - assigned);
    foreach (var (repository, portion) in portions)
    {
        if (pool * portion > 0)
        {
            shares[repository] = shares.GetValueOrDefault(repository) + pool * portion;
        }
    }

    return new CompilerShare(shares, portions, active);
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

// The share of the groups' CPU that ran at lowered priority (Windows below normal, Unix positive
// nice). The monitor buckets only each process's own CPU by priority, so this is a share of the
// bucketed CPU rather than of the groups' total.
static double? LoweredPriorityPct(IEnumerable<JsonNode?> groups, string? scale)
{
    double total = 0, lowered = 0;
    foreach (var group in groups)
    {
        if (group?["cpu_s_by_priority"] is not JsonObject buckets)
        {
            continue;
        }

        foreach (var (key, value) in buckets)
        {
            if (!int.TryParse(key, NumberStyles.Integer, CultureInfo.InvariantCulture, out var priority) || Number(value) is not double cpu)
            {
                continue;
            }

            total += cpu;
            if (scale == "windows_base_priority" ? priority < 8 : scale == "nice" && priority > 0)
            {
                lowered += cpu;
            }
        }
    }

    return total > 0 ? Round(100 * lowered / total, 1) : null;
}

static double? Gigabytes(double? bytes) => bytes is double value ? Math.Round(value / (1L << 30), 2) : null;

// Busy cores not seen in any sampled process (Job Object CPU included). On Windows, the build Job Object
// separates build processes that the sampler missed from CPU outside the build.
static (double Build, double Other) UnattributedCores(Sample sample, double busyPct, double cpuCount)
{
    var unattributed = busyPct / 100 * cpuCount - sample.Groups.Values.Sum(group => group.EffectiveCores);
    if (unattributed <= 0)
    {
        return (0, 0);
    }
    var build = Math.Min(unattributed, Math.Max(0, sample.BuildUnattributedCores ?? 0));
    return (build, unattributed - build);
}

static double? WeightedAverage(IEnumerable<Sample> samples, Func<Sample, double?> selector)
{
    double total = 0, weight = 0;
    foreach (var sample in samples)
    {
        if (selector(sample) is not double value || sample.IntervalSeconds <= 0)
        {
            continue;
        }
        total += value * sample.IntervalSeconds;
        weight += sample.IntervalSeconds;
    }
    return weight > 0 ? Round(total / weight, 1) : null;
}

static double? Peak(IEnumerable<Sample> samples, Func<Sample, double?> selector)
{
    var values = samples.Select(selector).OfType<double>().ToArray();
    return values.Length > 0 ? Round(values.Max(), 1) : null;
}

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
    Dictionary<string, GroupSample> Groups,
    Dictionary<string, double> TopOther,
    double? CpuIowaitPct,
    double? CpuStealPct,
    double? Load1m,
    double? Runnable,
    double? Blocked,
    double? MemDirtyBytes,
    double? DiskAverageQueue,
    double? PsiMemorySomePct,
    double? PsiMemoryFullPct,
    double? PsiIoSomePct,
    double? PsiIoFullPct,
    double? CgroupMemoryBytes,
    double? CgroupCpuThrottledPct,
    double? BuildUnattributedCores,
    List<(int Pid, double Cores)> CompilerServers,
    double? NetRxBytesPerSecond,
    double? NetTxBytesPerSecond,
    double? MemUsedBytes,
    double? MemUsedMaxBytes);

record GroupSample(
    double CpuCores,
    double? RssBytes,
    double? ReadBytesPerSecond,
    double? WriteBytesPerSecond,
    double? JobCpuCores,
    double? RssMaxBytes)
{
    // Windows per-repository Job Object CPU also counts processes that started and exited between samples.
    public double EffectiveCores => Math.Max(CpuCores, JobCpuCores ?? 0);

    // Includes the monitor's memory readings between samples (monitor with --peak-interval).
    public double PeakRssBytes => Math.Max(RssBytes ?? 0, RssMaxBytes ?? 0);
}

// A sample's compiler server cores per repository, the repositories building during it and each
// repository's portion of the compiler server CPU that no repository's own toolset ran.
record CompilerShare(
    Dictionary<string, double> Shares,
    Dictionary<string, double> PoolPortions,
    HashSet<string> Active);

record ResourceContext(List<Sample> Samples, TimeSpan ZoneOffset);

record InnerBinlog(string Repository, string File, string Path);

record TaskRun(string Repository, string Task, string Target, string Project, string? Command, DateTime Start, DateTime End);

record TaskGroup(string Repository, string Task, string Target, List<TaskRun> Runs)
{
    public double UnionMinutes { get; } = MergedMinutes(Runs);

    static double MergedMinutes(List<TaskRun> runs)
    {
        double total = 0;
        DateTime? start = null, end = null;
        foreach (var run in runs.OrderBy(run => run.Start))
        {
            if (end is DateTime currentEnd && run.Start <= currentEnd)
            {
                end = run.End > currentEnd ? run.End : currentEnd;
                continue;
            }
            if (start is DateTime currentStart)
            {
                total += (end!.Value - currentStart).TotalMinutes;
            }
            (start, end) = (run.Start, run.End);
        }
        return start is DateTime lastStart ? total + (end!.Value - lastStart).TotalMinutes : total;
    }

    // The project and Exec command that account for most of the group's time.
    public JsonObject ToJson()
    {
        var projects = Runs.GroupBy(run => run.Project)
            .Select(group => (Project: group.Key, Minutes: group.Sum(run => (run.End - run.Start).TotalMinutes)))
            .OrderByDescending(pair => pair.Minutes)
            .ToList();
        var longest = Runs.MaxBy(run => run.End - run.Start);
        var entry = new JsonObject
        {
            ["repository"] = Repository,
            ["task"] = Task,
            ["target"] = Target,
            ["project"] = projects[0].Project,
        };
        if (projects.Count > 1)
        {
            entry["projects"] = projects.Count;
        }
        if (longest?.Command is string command)
        {
            entry["command"] = command;
        }
        return entry;
    }
}

record UnderusedWindow(string Repository, DateTime Start, DateTime End, double BusyTotal, double Weight, double PeakBusy)
{
    public double AverageBusy => Weight > 0 ? BusyTotal / Weight : 0;

    public UnderusedWindow Add(Sample sample)
    {
        var sampleEnd = DateTime.SpecifyKind(sample.Timestamp, DateTimeKind.Utc);
        var sampleStart = sampleEnd.AddSeconds(-sample.IntervalSeconds);
        return this with
        {
            Start = sampleStart < Start ? sampleStart : Start,
            End = sampleEnd > End ? sampleEnd : End,
            BusyTotal = BusyTotal + sample.IntervalSeconds * sample.CpuBusyPct!.Value,
            Weight = Weight + sample.IntervalSeconds,
            PeakBusy = Math.Max(PeakBusy, sample.CpuBusyPct.Value),
        };
    }
}