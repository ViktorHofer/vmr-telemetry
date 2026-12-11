#!/usr/bin/env dotnet
#:property PublishAot=false
#:include shared/Json.cs
#:include shared/TelemetryStore.cs

// Validates the split telemetry store.
//
//   dotnet tools/check-data.cs [--pipelines <pipelines.json>] [--pipeline <id>]
//
// Checks every branch of every pipeline in the registry whose data directory exists (or only
// --pipeline): the manifest, month indexes and build files agree, every build is in the month of its
// queue time, signals and investigations sit in their build's month, no file is orphaned, every build
// records its reason, task and environment tables resolve, and environments match the stored
// resourceUsage. A registry inside this public repository may only list public pipelines, and no public
// data may mention the internal dnceng organization.

using System.Globalization;
using System.Text.RegularExpressions;

const string Usage = "Usage: dotnet tools/check-data.cs [--pipelines <pipelines.json>] [--pipeline <id>]";

var toolsDirectory = Path.GetFullPath((string)AppContext.GetData("EntryPointFileDirectoryPath")!).TrimEnd('\\', '/');
var repoRoot = Path.GetDirectoryName(toolsDirectory)!;

var registryPath = Path.Combine(repoRoot, "pipelines.json");
string? pipelineFilter = null;
for (var index = 0; index < args.Length; index++)
{
    var name = args[index];
    string? value = null;
    var separator = name.IndexOf('=');
    if (name.StartsWith("--", StringComparison.Ordinal) && separator > 2)
    {
        value = name[(separator + 1)..];
        name = name[..separator];
    }

    if (name is "-h" or "--help" or "-?")
    {
        Console.WriteLine(Usage);
        return 0;
    }
    if (name is not ("--pipelines" or "--pipeline"))
    {
        Console.Error.WriteLine($"error: Unknown argument '{args[index]}'.");
        Console.Error.WriteLine(Usage);
        return 2;
    }
    if (value is null)
    {
        if (index + 1 >= args.Length)
        {
            Console.Error.WriteLine($"error: {name} needs a value.");
            Console.Error.WriteLine(Usage);
            return 2;
        }
        value = args[++index];
    }

    if (name == "--pipelines")
    {
        registryPath = Path.GetFullPath(value);
    }
    else
    {
        pipelineFilter = value;
    }
}

try
{
    return new DataChecker(repoRoot).Run(registryPath, pipelineFilter);
}
catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or InvalidDataException or System.Text.Json.JsonException)
{
    Console.Error.WriteLine($"error: {exception.Message}");
    return 1;
}

sealed class DataChecker(string repoRoot)
{
    static readonly string[] DetailJobFields = ["tasks", "repoTimeline", "resourceUsage", "criticalPathInsights"];
    static readonly Regex InternalPattern = new(@"dev\.azure\.com/dnceng/|dnceng\.visualstudio\.com", RegexOptions.IgnoreCase);
    static readonly StringComparer PathComparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    readonly List<string> errors = [];

    public int Run(string registryPath, string? pipelineFilter)
    {
        var registry = Json.ReadFile(registryPath) as JsonMap
            ?? throw new InvalidDataException($"{registryPath} does not hold a JSON object.");
        var entries = (registry.Get("pipelines") as List<object?> ?? []).OfType<JsonMap>().ToList();
        if (!entries.Any(entry => StrictEquals(entry.Get("id"), registry.Get("defaultPipeline"))))
        {
            errors.Add($"defaultPipeline {Text(registry, "defaultPipeline")} is not defined");
        }
        var pipelines = new List<TelemetryPipeline>();
        foreach (var entry in entries)
        {
            var id = entry.Get("id") is null ? "?" : Text(entry, "id");
            if (entry.Get("id") is not string { Length: > 0 } pipelineId)
            {
                errors.Add($"pipeline {id} has no id");
                continue;
            }
            if (TelemetryStore.IsPathUnder(registryPath, repoRoot) && entry.Get("visibility") is not "public")
            {
                errors.Add($"{Path.GetRelativePath(repoRoot, registryPath)} is in the public repository but defines {Text(entry, "visibility")} pipeline {id}");
            }

            TelemetryPipeline pipeline;
            try
            {
                pipeline = TelemetryStore.GetPipeline(registryPath, pipelineId);
            }
            catch (InvalidOperationException exception)
            {
                errors.Add(exception.Message);
                continue;
            }
            if (pipeline.Visibility != "public")
            {
                foreach (var branch in pipeline.Branches.Where(branch => TelemetryStore.IsPathUnder(branch.DataDirectory, repoRoot)))
                {
                    errors.Add($"{pipeline.Visibility} pipeline {id} stores branch {branch.Name} inside the public repository");
                }
            }
            pipelines.Add(pipeline);
        }

        var selected = pipelineFilter is null
            ? pipelines
            : pipelines.Where(pipeline => pipeline.Id == pipelineFilter).ToList();
        if (pipelineFilter is not null && !entries.Any(entry => entry.Get("id") is string id && id == pipelineFilter))
        {
            errors.Add($"pipeline {pipelineFilter} is not defined");
        }
        foreach (var pipeline in selected)
        {
            foreach (var branch in pipeline.Branches)
            {
                CheckBranch(pipeline, branch);
            }
        }

        if (errors.Count > 0)
        {
            foreach (var error in errors.Take(50))
            {
                Console.Error.WriteLine($"error: {error}");
            }
            if (errors.Count > 50)
            {
                Console.Error.WriteLine($"... and {errors.Count - 50} more");
            }
            return 1;
        }

        Console.WriteLine("Telemetry data is consistent.");
        return 0;
    }

    void CheckBranch(TelemetryPipeline pipeline, TelemetryBranch branch)
    {
        var label = $"{pipeline.Id}/{branch.Name}";
        void Fail(string message) => errors.Add($"[{label}] {message}");

        var dataDirectory = branch.DataDirectory;
        var indexPath = Path.Combine(dataDirectory, "index.json");
        if (!File.Exists(indexPath))
        {
            Console.WriteLine($"[{label}] no data at {dataDirectory}; skipped.");
            return;
        }

        JsonMap? ReadMap(string relativePath)
        {
            try
            {
                return Json.ReadFile(Path.Combine(dataDirectory, relativePath)) as JsonMap
                    ?? throw new InvalidDataException($"{relativePath} does not hold a JSON object.");
            }
            catch (Exception exception) when (exception is IOException or InvalidDataException or System.Text.Json.JsonException)
            {
                Fail($"{relativePath} cannot be read: {exception.Message}");
                return null;
            }
        }

        var manifest = ReadMap("index.json");
        if (manifest is null)
        {
            return;
        }
        var indexPipeline = manifest.Get("pipeline") as JsonMap;
        if (indexPipeline?.Get("branch") is not string indexBranch || indexBranch != branch.Ref)
        {
            Fail($"index.json pipeline.branch is {(indexPipeline is null ? "missing" : Text(indexPipeline, "branch"))}, expected {branch.Ref}");
        }
        if (indexPipeline is not null && !StrictEquals(indexPipeline.Get("definitionId"), (long)pipeline.DefinitionId))
        {
            Fail($"index.json pipeline.definitionId is {Text(indexPipeline, "definitionId")}, expected {pipeline.DefinitionId}");
        }
        if (CheckSchema(manifest, "index.json", TelemetryStore.IndexSchemaVersion) is { } manifestSchemaError)
        {
            Fail(manifestSchemaError);
            return;
        }

        var ids = new HashSet<string>(StringComparer.Ordinal);
        var jobNames = new SortedSet<string>(StringComparer.Ordinal);
        var environmentKeys = new HashSet<string>(StringComparer.Ordinal);
        var expectedFiles = new HashSet<string>(PathComparer);
        var signalCount = 0;
        var investigationCount = 0;
        var detailSchemaFailed = false;
        string? previousMonth = null;
        foreach (var entry in (manifest.Get("months") as List<object?> ?? []).OfType<JsonMap>())
        {
            if (entry.Get("month") is not string month || !Regex.IsMatch(month, @"^\d{4}-(0[1-9]|1[0-2])$"))
            {
                Fail($"index.json has an invalid month {Text(entry, "month")}");
                continue;
            }
            if (previousMonth is not null && string.CompareOrdinal(month, previousMonth) <= 0)
            {
                Fail($"index.json month {month} is out of order or repeated");
            }
            previousMonth = month;
            var monthPath = TelemetryStore.GetMonthPath(month);
            if (entry.Get("path") as string != monthPath)
            {
                Fail($"index.json month {month} path is {Text(entry, "path")}, expected {monthPath}");
            }
            foreach (var name in new[] { "index.json", "signals.json", "investigations.json" })
            {
                expectedFiles.Add(Path.GetFullPath(Path.Combine(dataDirectory, monthPath, name)));
            }

            var monthIndex = ReadMap($"{monthPath}/index.json");
            if (monthIndex is null)
            {
                continue;
            }
            if (CheckSchema(monthIndex, $"{monthPath}/index.json", TelemetryStore.IndexSchemaVersion) is { } monthSchemaError)
            {
                Fail(monthSchemaError);
                continue;
            }
            if (monthIndex.Get("month") as string != month)
            {
                Fail($"{monthPath}/index.json month is {Text(monthIndex, "month")}, expected {month}");
            }
            var environments = monthIndex.Get("environments") as List<object?> ?? [];
            foreach (var environment in environments)
            {
                environmentKeys.Add(Json.Serialize(environment));
            }

            var monthBuilds = (monthIndex.Get("builds") as List<object?> ?? []).OfType<JsonMap>().ToList();
            var monthIds = new HashSet<string>(StringComparer.Ordinal);
            string? previousFinish = null;
            foreach (var build in monthBuilds)
            {
                var id = Text(build, "buildId");
                monthIds.Add(id);
                if (!ids.Add(id))
                {
                    Fail($"build {id} appears more than once");
                }
                var finish = build.Get("finishTime") as string;
                if (finish is not null && previousFinish is not null && string.CompareOrdinal(finish, previousFinish) < 0)
                {
                    Fail($"build {id} is out of finishTime order");
                }
                previousFinish = finish;
                if (build.Get("reason") is not string { Length: > 0 })
                {
                    Fail($"build {id} has no reason");
                }
                var queueMonth = DateTimeOffset.TryParse(build.Get("queueTime") as string, CultureInfo.InvariantCulture, DateTimeStyles.AssumeLocal, out var queue)
                    ? queue.ToUniversalTime().ToString("yyyy-MM", CultureInfo.InvariantCulture)
                    : null;
                if (queueMonth != month)
                {
                    Fail($"build {id} is stored in month {month} but was queued in {queueMonth ?? "an unknown month"}");
                }
                var expectedDetail = $"{monthPath}/{id}.json";
                var detailName = build.Get("detail") as string;
                if (detailName != expectedDetail)
                {
                    Fail($"build {id} detail is {Text(build, "detail")}, expected {expectedDetail}");
                }
                var detailPath = detailName is null ? null : Path.GetFullPath(Path.Combine(dataDirectory, detailName));
                if (detailPath is not null)
                {
                    expectedFiles.Add(detailPath);
                }

                var names = new HashSet<string>(StringComparer.Ordinal);
                foreach (var job in (build.Get("jobs") as List<object?> ?? []).OfType<JsonMap>())
                {
                    var jobName = Text(job, "jobName");
                    jobNames.Add(jobName);
                    if (!names.Add(jobName))
                    {
                        Fail($"build {id} lists job {jobName} twice");
                    }
                    var environment = job.Get("environment");
                    if (environment is not null && !(IsInteger(environment, out var position) && position >= 0 && position < environments.Count))
                    {
                        Fail($"build {id} job {jobName} has invalid environment {Text(job, "environment")}");
                    }
                    foreach (var key in DetailJobFields)
                    {
                        if (job.ContainsKey(key))
                        {
                            Fail($"build {id} job {jobName} has detail field {key} in the index");
                        }
                    }
                }

                if (detailPath is null || !File.Exists(detailPath))
                {
                    Fail($"build {id} detail file {detailName} is missing");
                    continue;
                }
                var detail = ReadMap(detailName!);
                if (detail is null)
                {
                    continue;
                }
                if (CheckSchema(detail, $"Build {id} details", TelemetryStore.DetailSchemaVersion) is { } detailSchemaError)
                {
                    Fail(detailSchemaError);
                    detailSchemaFailed = true;
                    continue;
                }
                var detailJobs = (detail.Get("jobs") as List<object?> ?? []).OfType<JsonMap>().ToList();
                if (detailJobs.Count != names.Count || detailJobs.Any(job => !names.Contains(Text(job, "jobName"))))
                {
                    Fail($"build {id} detail jobs do not match the index jobs");
                }
                var taskNameCount = (detail.Get("taskNames") as List<object?>)?.Count ?? 0;
                foreach (var job in detailJobs)
                {
                    foreach (var task in job.Get("tasks") as List<object?> ?? [])
                    {
                        if (task is not List<object?> { Count: 5 } fields || !IsInteger(fields[0], out var nameIndex) || nameIndex < 0 || nameIndex >= taskNameCount)
                        {
                            Fail($"build {id} job {Text(job, "jobName")} has an invalid task {Json.Serialize(task)}");
                            break;
                        }
                    }
                }
            }

            if (monthBuilds.Count == 0)
            {
                Fail($"{monthPath}/index.json has no builds");
            }
            else
            {
                var buildIds = monthBuilds.Select(build => build.Get("buildId")).ToList();
                var expected = new (string Key, object? Value)[]
                {
                    ("builds", (long)monthBuilds.Count),
                    ("minBuildId", buildIds.MinBy(Ps.Long)),
                    ("maxBuildId", buildIds.MaxBy(Ps.Long)),
                    ("firstFinish", monthBuilds[0].Get("finishTime")),
                    ("lastFinish", monthBuilds[^1].Get("finishTime")),
                };
                foreach (var (key, value) in expected)
                {
                    if (!StrictEquals(entry.Get(key), value))
                    {
                        Fail($"index.json month {month} {key} is {Text(entry, key)}, expected {Text(value)}");
                    }
                }
            }

            foreach (var name in new[] { "signals", "investigations" })
            {
                var relativePath = $"{monthPath}/{name}.json";
                object? items;
                try
                {
                    items = Json.ReadFile(Path.Combine(dataDirectory, relativePath));
                }
                catch (Exception exception) when (exception is IOException or System.Text.Json.JsonException)
                {
                    Fail($"{relativePath} cannot be read: {exception.Message}");
                    continue;
                }
                if (items is not List<object?> list)
                {
                    Fail($"{relativePath} is not an array");
                    continue;
                }
                if (name == "signals")
                {
                    signalCount += list.Count;
                }
                else
                {
                    investigationCount += list.Count;
                }
                foreach (var item in list)
                {
                    var buildId = item is JsonMap map ? Text(map, "buildId") : Json.Serialize(item);
                    if (!monthIds.Contains(buildId))
                    {
                        Fail($"{relativePath} has an entry for build {buildId}, which is not a build of {month}");
                    }
                }
            }
        }

        var manifestJobs = (manifest.Get("jobs") as List<object?> ?? []).Select(job => job as string).ToList();
        if (!manifestJobs.SequenceEqual(jobNames))
        {
            Fail($"index.json jobs [{string.Join(", ", manifestJobs)}] do not match the sorted jobs of its builds [{string.Join(", ", jobNames)}]");
        }

        foreach (var file in ListFiles(Path.Combine(dataDirectory, "builds")))
        {
            if (!expectedFiles.Contains(Path.GetFullPath(file)))
            {
                Fail($"orphaned file {Path.GetRelativePath(dataDirectory, file)}");
            }
        }
        foreach (var legacyFile in new[] { "signals.json", "investigations.json" })
        {
            if (File.Exists(Path.Combine(dataDirectory, legacyFile)))
            {
                Fail($"{legacyFile} is from the version 1 layout; signals and investigations belong in their build's month directory");
            }
        }

        if (detailSchemaFailed)
        {
            return;
        }
        TelemetryData data;
        try
        {
            data = TelemetryStore.Read(dataDirectory, resolveEnvironments: true)!;
        }
        catch (Exception exception)
        {
            Fail($"loading failed: {exception.Message}");
            return;
        }
        foreach (var build in data.Builds)
        {
            foreach (var job in Ps.Maps(build.Get("jobs")))
            {
                if (!JsonEquals(TelemetryStore.GetEnvironmentFields(job), job.Get("environment")))
                {
                    Fail($"build {Text(build, "buildId")} job {Text(job, "jobName")} environment does not match its resourceUsage");
                }
            }
        }

        if (pipeline.Visibility == "public")
        {
            foreach (var file in ListFiles(dataDirectory))
            {
                if (InternalPattern.IsMatch(File.ReadAllText(file)))
                {
                    Fail($"{Path.GetRelativePath(dataDirectory, file)} mentions the internal dnceng organization");
                }
            }
        }

        Console.WriteLine($"[{label}] {data.Builds.Count} builds in {(manifest.Get("months") as List<object?>)?.Count ?? 0} months, {environmentKeys.Count} environments, {signalCount} signals, {investigationCount} investigations");
    }

    static string? CheckSchema(JsonMap document, string name, int expectedVersion) =>
        document.Get("schemaVersion") is long version && version == expectedVersion
            ? null
            : $"{name} has schema version {(document.Get("schemaVersion") is { } value ? Json.Serialize(value) : "none")}; this checker reads version {expectedVersion}.";

    static IEnumerable<string> ListFiles(string directory)
    {
        if (!Directory.Exists(directory))
        {
            return [];
        }

        return Directory.EnumerateFileSystemEntries(directory)
            .Order(StringComparer.Ordinal)
            .SelectMany(entry => Directory.Exists(entry) ? ListFiles(entry) : [entry]);
    }

    static bool IsInteger(object? value, out long result)
    {
        switch (value)
        {
            case long number:
                result = number;
                return true;
            case double number when Math.Floor(number) == number && Math.Abs(number) < long.MaxValue:
                result = (long)number;
                return true;
            default:
                result = 0;
                return false;
        }
    }

    // JavaScript's === for JSON values.
    static bool StrictEquals(object? left, object? right) => (left, right) switch
    {
        (null, null) => true,
        (string a, string b) => a == b,
        (bool a, bool b) => a == b,
        _ when Ps.IsNumber(left) && Ps.IsNumber(right) => Ps.Double(left) == Ps.Double(right),
        _ => false,
    };

    // Structural equality that ignores key order and compares numbers by value.
    static bool JsonEquals(object? left, object? right)
    {
        if (left is JsonMap leftMap && right is JsonMap rightMap)
        {
            return leftMap.Count == rightMap.Count &&
                leftMap.All(entry => rightMap.TryGetValue(entry.Key, out var value) && JsonEquals(entry.Value, value));
        }
        if (left is List<object?> leftList && right is List<object?> rightList)
        {
            return leftList.Count == rightList.Count && leftList.Zip(rightList).All(pair => JsonEquals(pair.First, pair.Second));
        }
        return StrictEquals(left, right);
    }

    // How a JavaScript template literal shows a JSON property.
    static string Text(JsonMap map, string key) => map.TryGetValue(key, out var value) ? Text(value) : "undefined";

    static string Text(object? value) => value switch
    {
        null => "null",
        string text => text,
        bool flag => flag ? "true" : "false",
        double number => number.ToString("R", CultureInfo.InvariantCulture),
        List<object?> items => string.Join(",", items.Select(item => item is null ? "" : Text(item))),
        JsonMap => "[object Object]",
        _ => Ps.Str(value),
    };
}
