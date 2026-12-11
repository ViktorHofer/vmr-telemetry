#!/usr/bin/env dotnet
#:property PublishAot=false
#:include shared/Json.cs
#:include shared/TelemetryStore.cs

// Validates the split telemetry store.
//
//   dotnet tools/check-data.cs [--pipelines <pipelines.json>] [--pipeline <id>]
//
// Checks every pipeline in the registry whose data directory exists (or only --pipeline): index and
// build files agree, no build file is orphaned, task and environment tables resolve, and environments
// match the stored resourceUsage. A registry inside this public repository may only list public
// pipelines, and no public data may mention the internal dnceng organization.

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
    static readonly string[] RequiredPipelineFields = ["id", "organization", "project", "definitionId", "definitionName", "branch", "reason", "visibility", "dataPath"];
    static readonly string[] DetailJobFields = ["tasks", "repoTimeline", "resourceUsage", "criticalPathInsights"];
    static readonly Regex InternalPattern = new(@"dev\.azure\.com/dnceng/|dnceng\.visualstudio\.com", RegexOptions.IgnoreCase);
    static readonly StringComparer PathComparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    readonly List<string> errors = [];

    public int Run(string registryPath, string? pipelineFilter)
    {
        var registry = Json.ReadFile(registryPath) as JsonMap
            ?? throw new InvalidDataException($"{registryPath} does not hold a JSON object.");
        var pipelines = (registry.Get("pipelines") as List<object?> ?? []).OfType<JsonMap>().ToList();
        if (!pipelines.Any(pipeline => StrictEquals(pipeline.Get("id"), registry.Get("defaultPipeline"))))
        {
            errors.Add($"defaultPipeline {Text(registry, "defaultPipeline")} is not defined");
        }
        foreach (var pipeline in pipelines)
        {
            var id = pipeline.Get("id") is null ? "?" : Text(pipeline, "id");
            foreach (var field in RequiredPipelineFields)
            {
                if (pipeline.Get(field) is null or "")
                {
                    errors.Add($"pipeline {id} has no {field}");
                }
            }
            var isPublic = pipeline.Get("visibility") is "public";
            if (TelemetryStore.IsPathUnder(registryPath, repoRoot) && !isPublic)
            {
                errors.Add($"{Path.GetRelativePath(repoRoot, registryPath)} is in the public repository but defines {Text(pipeline, "visibility")} pipeline {Text(pipeline, "id")}");
            }
            if (!isPublic && pipeline.Get("dataPath") is string dataPath &&
                TelemetryStore.IsPathUnder(Path.GetFullPath(Path.Combine(Path.GetDirectoryName(registryPath)!, dataPath)), repoRoot))
            {
                errors.Add($"{Text(pipeline, "visibility")} pipeline {Text(pipeline, "id")} stores data inside the public repository");
            }
        }

        var selected = pipelineFilter is null
            ? pipelines
            : pipelines.Where(pipeline => pipeline.Get("id") is string id && id == pipelineFilter).ToList();
        if (pipelineFilter is not null && selected.Count == 0)
        {
            errors.Add($"pipeline {pipelineFilter} is not defined");
        }
        foreach (var pipeline in selected)
        {
            CheckPipeline(pipeline, Path.GetDirectoryName(registryPath)!);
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

    void CheckPipeline(JsonMap pipeline, string registryDirectory)
    {
        var pipelineId = Text(pipeline, "id");
        void Fail(string message) => errors.Add($"[{pipelineId}] {message}");
        if (pipeline.Get("dataPath") is not string dataPath)
        {
            return;
        }

        var dataDirectory = Path.GetFullPath(Path.Combine(registryDirectory, dataPath));
        var indexPath = Path.Combine(dataDirectory, "index.json");
        if (!File.Exists(indexPath))
        {
            Console.WriteLine($"[{pipelineId}] no data at {dataDirectory}; skipped.");
            return;
        }

        JsonMap rawIndex;
        try
        {
            rawIndex = Json.ReadFile(indexPath) as JsonMap ?? throw new InvalidDataException("index.json does not hold a JSON object.");
        }
        catch (Exception exception) when (exception is IOException or InvalidDataException or System.Text.Json.JsonException)
        {
            Fail($"loading failed: {exception.Message}");
            return;
        }
        var environmentCount = (rawIndex.Get("environments") as List<object?>)?.Count ?? 0;
        string? schemaError = CheckSchema(rawIndex, "index.json");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        string? previousFinish = null;
        var expectedFiles = new HashSet<string>(PathComparer);
        foreach (var build in (rawIndex.Get("builds") as List<object?> ?? []).OfType<JsonMap>())
        {
            var id = Text(build, "buildId");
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
            var expectedDetail = DateTimeOffset.TryParse(build.Get("queueTime") as string, CultureInfo.InvariantCulture, DateTimeStyles.AssumeLocal, out var queue)
                ? string.Format(CultureInfo.InvariantCulture, "builds/{0:yyyy}/{0:MM}/{1}.json", queue.ToUniversalTime(), id)
                : $"builds/NaN/NaN/{id}.json";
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
                if (!names.Add(jobName))
                {
                    Fail($"build {id} lists job {jobName} twice");
                }
                var environment = job.Get("environment");
                if (environment is not null && !(IsInteger(environment, out var position) && position >= 0 && position < environmentCount))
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
            JsonMap detail;
            try
            {
                detail = Json.ReadFile(detailPath) as JsonMap ?? throw new InvalidDataException($"{detailName} does not hold a JSON object.");
            }
            catch (Exception exception) when (exception is IOException or InvalidDataException or System.Text.Json.JsonException)
            {
                Fail($"build {id} detail file {detailName} cannot be read: {exception.Message}");
                continue;
            }
            schemaError ??= CheckSchema(detail, $"Build {id} details");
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

        foreach (var file in ListFiles(Path.Combine(dataDirectory, "builds")))
        {
            if (!expectedFiles.Contains(Path.GetFullPath(file)))
            {
                Fail($"orphaned build file {Path.GetRelativePath(dataDirectory, file)}");
            }
        }

        TelemetryData data;
        var arrays = new Dictionary<string, object?>();
        try
        {
            if (schemaError is not null)
            {
                throw new InvalidDataException(schemaError);
            }
            foreach (var name in new[] { "signals", "investigations" })
            {
                arrays[name] = Json.ReadFile(Path.Combine(dataDirectory, $"{name}.json"));
            }
            data = TelemetryStore.Read(dataDirectory, resolveEnvironments: true)!;
        }
        catch (Exception exception)
        {
            Fail($"loading failed: {exception.Message}");
            return;
        }
        foreach (var (name, value) in arrays)
        {
            if (value is not List<object?>)
            {
                Fail($"{name}.json is not an array");
            }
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

        if (pipeline.Get("visibility") is "public")
        {
            foreach (var file in ListFiles(dataDirectory))
            {
                if (InternalPattern.IsMatch(File.ReadAllText(file)))
                {
                    Fail($"{Path.GetRelativePath(dataDirectory, file)} mentions the internal dnceng organization");
                }
            }
        }

        Console.WriteLine($"[{pipelineId}] {data.Builds.Count} builds, {environmentCount} environments, {(arrays["signals"] as List<object?>)?.Count ?? 0} signals, {(arrays["investigations"] as List<object?>)?.Count ?? 0} investigations");
    }

    static string? CheckSchema(JsonMap document, string name) =>
        document.Get("schemaVersion") is long version && version == TelemetryStore.SchemaVersion
            ? null
            : $"{name} has schema version {(document.Get("schemaVersion") is { } value ? Json.Serialize(value) : "none")}; this checker reads version {TelemetryStore.SchemaVersion}.";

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
