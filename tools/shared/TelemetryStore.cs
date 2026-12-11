using System.Globalization;
using System.Numerics;
using System.Text;

// Reads and writes the split telemetry store used by collect.cs, check-data.cs and the dashboard.
//
// <dataDirectory>/index.json           manifest: pipeline, the jobs of all builds, and one entry per month
// <dataDirectory>/builds/YYYY/MM/index.json
//                                      the month's build and job summaries plus its machine/image
//                                      environment table
// <dataDirectory>/builds/YYYY/MM/signals.json, investigations.json
//                                      variance signals and retained investigations of the month's builds
// <dataDirectory>/builds/YYYY/MM/<buildId>.json
//                                      per-build job details: compact tasks, repoTimeline,
//                                      resourceUsage and criticalPathInsights
//
// A build belongs to the UTC month of its queue time. In memory, builds keep the shape the collector has
// always used: full build records whose jobs hold their tasks and details. Only the on-disk layout is
// split. Read also accepts the earlier layout (schema version 1: one index.json with every build, and
// top-level signals.json and investigations.json); Write always writes the monthly layout.

sealed class TelemetryPipeline
{
    public required string Id { get; init; }
    public required string Organization { get; init; }
    public required string Project { get; init; }
    public required int DefinitionId { get; init; }
    public required string DefinitionName { get; init; }
    public required string Visibility { get; init; }
    public required string PipelinesFile { get; init; }
    public required string BaseDirectory { get; init; }
    public required List<TelemetryBranch> Branches { get; init; }
    public required TelemetryBranch DefaultBranch { get; init; }
    public required List<object?> AllPipelines { get; init; }

    // Accepts a branch name ("release/10.0.1xx") or its ref ("refs/heads/release/10.0.1xx").
    public TelemetryBranch? FindBranch(string? nameOrRef) =>
        string.IsNullOrEmpty(nameOrRef)
            ? null
            : Branches.FirstOrDefault(branch => branch.Name == nameOrRef || branch.Ref == nameOrRef);
}

// One collected branch of a pipeline. Each branch has its own store (index, signals, investigations and
// build files) so baselines, signals and pruning never mix branches with different job matrices.
sealed class TelemetryBranch
{
    public required string Name { get; init; }
    public required string Ref { get; init; }
    public required List<string> Reasons { get; init; }
    public required string DataPath { get; init; }
    public required string DataDirectory { get; init; }
}

sealed class TelemetryData
{
    public string? GeneratedAt { get; init; }
    public object? Pipeline { get; init; }
    public required List<JsonMap> Builds { get; init; }
    public required List<object?> Signals { get; init; }
    public required List<object?> Investigations { get; init; }
}

sealed class TelemetryWriteResult
{
    public string? GeneratedAt { get; init; }
    public required List<string> ChangedFiles { get; init; }
    public required List<string> RemovedFiles { get; init; }
    public int Environments { get; init; }
}

static class TelemetryStore
{
    // The manifest and month indexes. Version 1 was a single index.json holding every build.
    public const int IndexSchemaVersion = 2;

    // The per-build detail files, unchanged since version 1.
    public const int DetailSchemaVersion = 1;

    // Job fields that always live in the per-build file, even when null (null records that extraction
    // was attempted). Any other non-scalar job field is also stored there; scalar fields go to the index.
    static readonly string[] DetailJobFields = ["tasks", "repoTimeline", "resourceUsage", "criticalPathInsights"];

    // resourceUsage fields that identify the machine/image. Agent names are pool slot labels, not identities.
    public static readonly string[] EnvironmentFields = ["cpuModel", "processArch", "cpuLimitCores", "image", "container"];

    static readonly UTF8Encoding Utf8NoBom = new(false);

    public static TelemetryPipeline GetPipeline(string pipelinesFile, string? id)
    {
        var resolvedFile = Path.GetFullPath(pipelinesFile);
        if (!File.Exists(resolvedFile))
        {
            throw new FileNotFoundException($"Cannot find path '{resolvedFile}' because it does not exist.", resolvedFile);
        }

        var registry = Json.ReadFile(resolvedFile) as JsonMap
            ?? throw new InvalidDataException($"{resolvedFile} does not hold a JSON object.");
        var pipelineId = string.IsNullOrEmpty(id) ? Ps.Str(registry.Get("defaultPipeline")) : id;
        var allPipelines = Ps.Items(registry.Get("pipelines"));
        var entries = allPipelines.OfType<JsonMap>().Where(entry => Ps.Eq(entry.Get("id"), pipelineId)).ToList();
        if (entries.Count != 1)
        {
            throw new InvalidOperationException($"Pipeline '{pipelineId}' is not defined in {resolvedFile}.");
        }

        var pipeline = entries[0];
        foreach (var field in new[] { "organization", "project", "definitionId", "definitionName", "visibility", "defaultBranch" })
        {
            if (!pipeline.ContainsKey(field) || string.IsNullOrWhiteSpace(Ps.Str(pipeline[field])))
            {
                throw new InvalidOperationException($"Pipeline '{pipelineId}' in {resolvedFile} has no '{field}'.");
            }
        }

        var baseDirectory = Path.GetDirectoryName(resolvedFile)!;
        var pipelineReasons = pipeline.ContainsKey("reasons") ? ReadReasons(pipeline["reasons"], $"Pipeline '{pipelineId}'") : null;
        var branches = new List<TelemetryBranch>();
        foreach (var entry in pipeline.Get("branches") as List<object?> ?? [])
        {
            if (entry is not JsonMap branch || string.IsNullOrWhiteSpace(Ps.Str(branch.Get("name"))) || string.IsNullOrWhiteSpace(Ps.Str(branch.Get("dataPath"))))
            {
                throw new InvalidOperationException($"Pipeline '{pipelineId}' in {resolvedFile} has a branch without a name or dataPath.");
            }

            var name = Ps.Str(branch["name"]);
            if (name.StartsWith("refs/", StringComparison.Ordinal))
            {
                throw new InvalidOperationException($"Pipeline '{pipelineId}' branch '{name}' must be a branch name without the refs/heads/ prefix.");
            }

            // The dashboard resolves dataPath relative to pipelines.json, so it must stay below the registry.
            var dataPath = Ps.Str(branch["dataPath"]).Replace('\\', '/').Trim('/');
            if (Path.IsPathRooted(dataPath) || dataPath.Split('/').Contains(".."))
            {
                throw new InvalidOperationException($"Pipeline '{pipelineId}' branch '{name}' has dataPath '{dataPath}' outside the registry directory.");
            }

            var reasons = branch.ContainsKey("reasons") ? ReadReasons(branch["reasons"], $"Pipeline '{pipelineId}' branch '{name}'") : pipelineReasons;
            if (reasons is null)
            {
                throw new InvalidOperationException($"Pipeline '{pipelineId}' branch '{name}' has no 'reasons' and the pipeline defines none.");
            }

            var dataDirectory = Path.GetFullPath(Path.Combine(baseDirectory, dataPath));
            foreach (var existing in branches)
            {
                if (existing.Name == name)
                {
                    throw new InvalidOperationException($"Pipeline '{pipelineId}' lists branch '{name}' twice.");
                }
                if (IsPathUnder(existing.DataDirectory, dataDirectory) || IsPathUnder(dataDirectory, existing.DataDirectory))
                {
                    throw new InvalidOperationException($"Pipeline '{pipelineId}' branches '{existing.Name}' and '{name}' have overlapping data paths.");
                }
            }

            branches.Add(new TelemetryBranch
            {
                Name = name,
                Ref = $"refs/heads/{name}",
                Reasons = reasons,
                DataPath = dataPath,
                DataDirectory = dataDirectory,
            });
        }

        if (branches.Count == 0)
        {
            throw new InvalidOperationException($"Pipeline '{pipelineId}' in {resolvedFile} has no 'branches'.");
        }

        var defaultBranch = branches.FirstOrDefault(branch => branch.Name == Ps.Str(pipeline["defaultBranch"]))
            ?? throw new InvalidOperationException($"Pipeline '{pipelineId}' defaultBranch '{Ps.Str(pipeline["defaultBranch"])}' is not one of its branches.");
        return new TelemetryPipeline
        {
            Id = Ps.Str(pipeline.Get("id")),
            Organization = Ps.Str(pipeline["organization"]),
            Project = Ps.Str(pipeline["project"]),
            DefinitionId = Ps.Int(pipeline["definitionId"]),
            DefinitionName = Ps.Str(pipeline["definitionName"]),
            Visibility = Ps.Str(pipeline["visibility"]),
            PipelinesFile = resolvedFile,
            BaseDirectory = baseDirectory,
            Branches = branches,
            DefaultBranch = defaultBranch,
            AllPipelines = allPipelines,
        };
    }

    static List<string> ReadReasons(object? value, string owner)
    {
        var reasons = Ps.Items(value).Select(Ps.Str).ToList();
        if (value is not List<object?> || reasons.Count == 0 || reasons.Any(string.IsNullOrWhiteSpace))
        {
            throw new InvalidOperationException($"{owner} 'reasons' must be a non-empty array of Azure DevOps build reasons.");
        }
        return reasons.Distinct(StringComparer.Ordinal).ToList();
    }

    public static bool IsPathUnder(string path, string root)
    {
        var fullPath = Path.GetFullPath(path).TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
        var fullRoot = Path.GetFullPath(root).TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
        return fullPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase);
    }

    // The public repository must never hold non-public pipeline definitions or data. A private repository
    // that includes this one as a submodule keeps its own pipelines.json and data outside the submodule.
    public static void AssertPipelineLocation(TelemetryPipeline pipeline, string publicRoot, IEnumerable<string?> outputPaths)
    {
        if (IsPathUnder(pipeline.PipelinesFile, publicRoot))
        {
            var nonPublic = pipeline.AllPipelines
                .Where(entry => !Ps.Eq((entry as JsonMap)?.Get("visibility"), "public"))
                .ToList();
            if (nonPublic.Count > 0)
            {
                var ids = string.Join(", ", nonPublic.Select(entry => Ps.Str((entry as JsonMap)?.Get("id"))));
                throw new InvalidOperationException(
                    $"{pipeline.PipelinesFile} is in the public repository but defines non-public pipelines ({ids}). Keep them in a private repository's pipelines.json.");
            }
        }

        if (!Ps.Eq(pipeline.Visibility, "public"))
        {
            foreach (var path in outputPaths.Concat(pipeline.Branches.Select(branch => branch.DataDirectory)))
            {
                if (!string.IsNullOrEmpty(path) && IsPathUnder(path, publicRoot))
                {
                    throw new InvalidOperationException(
                        $"Pipeline '{pipeline.Id}' is {pipeline.Visibility}, but {path} is inside the public repository ({publicRoot}).");
                }
            }
        }
    }

    public static JsonMap? GetEnvironmentFields(JsonMap job)
    {
        if (job.Get("resourceUsage") is not JsonMap usage)
        {
            return null;
        }

        var fields = new JsonMap();
        var any = false;
        foreach (var name in EnvironmentFields)
        {
            var value = usage.Get(name);
            fields[name] = value;
            any |= value is not null;
        }

        return any ? fields : null;
    }

    // The UTC month of the build's queue time ("2026-09").
    public static string GetBuildMonth(JsonMap build) =>
        Ps.ParseTime(build.Get("queueTime")).ToUniversalTime().ToString("yyyy-MM", CultureInfo.InvariantCulture);

    // The data-directory-relative directory of a month ("builds/2026/09").
    public static string GetMonthPath(string month) => $"builds/{month[..4]}/{month[5..]}";

    public static string GetBuildDetailPath(JsonMap build) =>
        $"{GetMonthPath(GetBuildMonth(build))}/{Ps.Str(build.Get("buildId"))}.json";

    static long ToUtcTicks(object? value) => Ps.ParseTime(value).UtcTicks;

    static string FromUtcTicks(long ticks) =>
        new DateTimeOffset(ticks, TimeSpan.Zero).ToString("o", CultureInfo.InvariantCulture);

    static bool IsScalar(object? value) => value is null or string or bool or long or int or double or decimal or BigInteger;

    static bool IsDetailField(string key) => DetailJobFields.Contains(key, StringComparer.OrdinalIgnoreCase);

    static string Compact(object? value) => Json.Serialize(value);

    // One JSON object whose listed array properties are written one compact item per line, so the files
    // stay compact while diffs show which build or job changed.
    static string FormatStoreDocument(JsonMap document, params string[] lineArrays)
    {
        var lines = new List<string> { "{" };
        var index = 0;
        foreach (var (key, value) in document)
        {
            var comma = index++ < document.Count - 1 ? "," : "";
            var name = Compact(key);
            var items = Ps.Items(value);
            if (lineArrays.Contains(key, StringComparer.OrdinalIgnoreCase) && items.Count > 0)
            {
                lines.Add($"  {name}: [");
                for (var item = 0; item < items.Count; item++)
                {
                    lines.Add("    " + Compact(items[item]) + (item < items.Count - 1 ? "," : ""));
                }
                lines.Add($"  ]{comma}");
            }
            else
            {
                lines.Add($"  {name}: {Compact(value)}{comma}");
            }
        }
        lines.Add("}");
        return string.Join("\n", lines) + "\n";
    }

    static string FormatPrettyArray(IEnumerable<object?> items) => Json.Serialize(items.ToList(), indented: true) + "\n";

    static JsonMap ToBuildDetailDocument(JsonMap build)
    {
        var taskNames = new List<object?>();
        // Task names that differ only in case share an entry, as they always have.
        var taskNameIndex = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var jobs = new List<object?>();
        foreach (var job in Ps.Maps(build.Get("jobs")))
        {
            var jobStartTicks = ToUtcTicks(job.Get("startTime"));
            var tasks = new List<object?>();
            foreach (var task in Ps.Maps(job.Get("tasks")))
            {
                var name = Ps.Str(task.Get("name"));
                if (!taskNameIndex.TryGetValue(name, out var nameIndex))
                {
                    nameIndex = taskNames.Count;
                    taskNameIndex[name] = nameIndex;
                    taskNames.Add(name);
                }
                var startTicks = ToUtcTicks(task.Get("startTime"));
                // [name index, result, start offset from the job start, duration] in 100 ns ticks, plus the
                // collector's rounded minutes, which cannot be recomputed exactly from the ticks.
                tasks.Add(new List<object?>
                {
                    (long)nameIndex,
                    task.Get("result"),
                    startTicks - jobStartTicks,
                    ToUtcTicks(task.Get("finishTime")) - startTicks,
                    task.Get("durationMinutes"),
                });
            }

            var entry = new JsonMap
            {
                ["jobName"] = Ps.Str(job.Get("jobName")),
                ["tasks"] = tasks,
            };
            foreach (var (key, value) in job)
            {
                if (key.Equals("tasks", StringComparison.OrdinalIgnoreCase) || key.Equals("jobName", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (IsDetailField(key) || !IsScalar(value))
                {
                    entry[key] = value;
                }
            }
            jobs.Add(entry);
        }

        return new JsonMap
        {
            ["schemaVersion"] = (long)DetailSchemaVersion,
            ["buildId"] = build.Get("buildId"),
            ["taskNames"] = taskNames,
            ["jobs"] = jobs,
        };
    }

    static JsonMap ToIndexBuild(JsonMap build, string detailPath, List<object?> environments, Dictionary<string, int> environmentIndex)
    {
        var entry = new JsonMap();
        foreach (var (key, value) in build)
        {
            if (!key.Equals("jobs", StringComparison.OrdinalIgnoreCase))
            {
                entry[key] = value;
            }
        }
        entry["detail"] = detailPath;

        var jobs = new List<object?>();
        foreach (var job in Ps.Maps(build.Get("jobs")))
        {
            var summary = new JsonMap();
            foreach (var (key, value) in job)
            {
                if (!IsDetailField(key) && IsScalar(value))
                {
                    summary[key] = value;
                }
            }
            var fields = GetEnvironmentFields(job);
            if (fields is not null)
            {
                var environmentKey = Compact(fields);
                if (!environmentIndex.TryGetValue(environmentKey, out var position))
                {
                    position = environments.Count;
                    environmentIndex[environmentKey] = position;
                    environments.Add(fields);
                }
                summary["environment"] = (long)position;
            }
            jobs.Add(summary);
        }
        entry["jobs"] = jobs;
        return entry;
    }

    static object? ReadJsonFile(string path) => Json.ReadFile(path);

    // Reads the store into full build records. With resolveEnvironments, each job keeps its "environment"
    // resolved to the fingerprint it refers to (as the dashboard does); otherwise it is dropped, since the
    // writer derives it from resourceUsage.
    public static TelemetryData? Read(string dataDirectory, bool resolveEnvironments = false)
    {
        var indexPath = Path.Combine(dataDirectory, "index.json");
        if (!File.Exists(indexPath))
        {
            return null;
        }

        var index = ReadJsonFile(indexPath) as JsonMap
            ?? throw new InvalidDataException($"{indexPath} does not hold a JSON object.");
        var builds = new List<JsonMap>();
        var signals = new List<object?>();
        var investigations = new List<object?>();
        if (IsIntegral(index.Get("schemaVersion"), out var version) && version == 1)
        {
            builds.AddRange(ReadBuilds(dataDirectory, index, resolveEnvironments));
            signals.AddRange(ReadArray(Path.Combine(dataDirectory, "signals.json")));
            investigations.AddRange(ReadArray(Path.Combine(dataDirectory, "investigations.json")));
        }
        else if (version == IndexSchemaVersion)
        {
            foreach (var month in Ps.Maps(index.Get("months")))
            {
                var monthDirectory = Path.Combine(dataDirectory, Ps.Str(month.Get("path")));
                var monthIndexPath = Path.Combine(monthDirectory, "index.json");
                var monthIndex = ReadJsonFile(monthIndexPath) as JsonMap
                    ?? throw new InvalidDataException($"{monthIndexPath} does not hold a JSON object.");
                builds.AddRange(ReadBuilds(dataDirectory, monthIndex, resolveEnvironments));
                signals.AddRange(ReadArray(Path.Combine(monthDirectory, "signals.json")));
                investigations.AddRange(ReadArray(Path.Combine(monthDirectory, "investigations.json")));
            }
        }
        else
        {
            throw new InvalidDataException($"{indexPath} has schema version {Json.Serialize(index.Get("schemaVersion"))}; this tool reads versions 1 and {IndexSchemaVersion}.");
        }

        // Months are keyed by queue time, so a build queued at the end of a month can finish after
        // builds of the next month; restore the store-wide finish order.
        return new TelemetryData
        {
            GeneratedAt = Ps.Str(index.Get("generatedAt")),
            Pipeline = index.Get("pipeline"),
            Builds = Ps.Sort(builds, CompareBuilds),
            Signals = signals,
            Investigations = investigations,
        };
    }

    // The store-wide build order: by finish time, then build ID.
    static int CompareBuilds(JsonMap left, JsonMap right)
    {
        var byFinish = Ps.CompareStrings(Ps.Str(left.Get("finishTime")), Ps.Str(right.Get("finishTime")));
        return byFinish != 0 ? byFinish : Ps.Long(left.Get("buildId")).CompareTo(Ps.Long(right.Get("buildId")));
    }

    // Reads the builds of an index (a month index, or a version 1 index) with their detail files.
    static List<JsonMap> ReadBuilds(string dataDirectory, JsonMap index, bool resolveEnvironments)
    {
        var environments = Ps.Items(index.Get("environments"));
        var builds = new List<JsonMap>();
        foreach (var build in Ps.Maps(index.Get("builds")))
        {
            var buildId = Ps.Str(build.Get("buildId"));
            var detailPath = Path.Combine(dataDirectory, Ps.Str(build.Get("detail")));
            if (!File.Exists(detailPath))
            {
                throw new InvalidDataException($"Build {buildId} refers to missing detail file {detailPath}.");
            }
            var detail = ReadJsonFile(detailPath) as JsonMap
                ?? throw new InvalidDataException($"{detailPath} does not hold a JSON object.");
            if (!string.Equals(Ps.Str(detail.Get("buildId")), buildId, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException($"{detailPath} holds build {Ps.Str(detail.Get("buildId"))}, not {buildId}.");
            }
            var detailJobs = new Dictionary<string, JsonMap>(StringComparer.OrdinalIgnoreCase);
            foreach (var detailJob in Ps.Maps(detail.Get("jobs")))
            {
                detailJobs[Ps.Str(detailJob.Get("jobName"))] = detailJob;
            }
            var taskNames = Ps.Items(detail.Get("taskNames"));

            build.Remove("detail");
            foreach (var job in Ps.Maps(build.Get("jobs")))
            {
                if (resolveEnvironments && job.TryGetValue("environment", out var environment) && IsIntegral(environment, out var position))
                {
                    if (position >= 0 && position < environments.Count && environments[(int)position] is not null)
                    {
                        job["environment"] = environments[(int)position];
                    }
                    else
                    {
                        job.Remove("environment");
                    }
                }
                else if (!resolveEnvironments)
                {
                    job.Remove("environment");
                }

                if (!detailJobs.TryGetValue(Ps.Str(job.Get("jobName")), out var detailJob))
                {
                    throw new InvalidDataException($"{detailPath} has no details for job {Ps.Str(job.Get("jobName"))}.");
                }
                var jobStartTicks = ToUtcTicks(job.Get("startTime"));
                var tasks = new List<object?>();
                foreach (var task in Ps.Items(detailJob.Get("tasks")).OfType<List<object?>>())
                {
                    var startTicks = jobStartTicks + Ps.Long(task.ElementAtOrDefault(2));
                    var nameIndex = Ps.Int(task.ElementAtOrDefault(0));
                    tasks.Add(new JsonMap
                    {
                        ["name"] = Ps.Str(nameIndex >= 0 && nameIndex < taskNames.Count ? taskNames[nameIndex] : null),
                        ["result"] = task.ElementAtOrDefault(1),
                        ["startTime"] = FromUtcTicks(startTicks),
                        ["finishTime"] = FromUtcTicks(startTicks + Ps.Long(task.ElementAtOrDefault(3))),
                        ["durationMinutes"] = task.ElementAtOrDefault(4),
                    });
                }
                job["tasks"] = tasks;
                foreach (var (key, value) in detailJob)
                {
                    if (!key.Equals("jobName", StringComparison.OrdinalIgnoreCase) && !key.Equals("tasks", StringComparison.OrdinalIgnoreCase))
                    {
                        job[key] = value;
                    }
                }
            }
            builds.Add(build);
        }

        return builds;
    }

    static List<object?> ReadArray(string path) => (File.Exists(path) ? ReadJsonFile(path) : null) switch
    {
        List<object?> list => list,
        null => [],
        var value => [value],
    };

    static bool IsIntegral(object? value, out long result)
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

    // Writes only files whose content changed and removes store files that nothing refers to (including the
    // version 1 top-level signals.json and investigations.json). generatedAt records when the data last
    // changed, so a run that collects nothing new leaves every file untouched. Every signal and
    // investigation must refer to one of the builds.
    public static TelemetryWriteResult Write(
        string dataDirectory,
        JsonMap pipeline,
        IEnumerable<JsonMap> builds,
        IEnumerable<object?> signals,
        IEnumerable<object?> investigations,
        string? generatedAt = null)
    {
        var files = new OrderedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var sortedBuilds = Ps.Sort(builds, CompareBuilds);
        var monthOfBuild = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var months = new SortedDictionary<string, List<JsonMap>>(StringComparer.Ordinal);
        foreach (var build in sortedBuilds)
        {
            var buildId = Ps.Str(build.Get("buildId"));
            var month = GetBuildMonth(build);
            if (!monthOfBuild.TryAdd(buildId, month))
            {
                throw new InvalidOperationException($"Build {buildId} appears more than once.");
            }
            if (!months.TryGetValue(month, out var monthBuilds))
            {
                months[month] = monthBuilds = [];
            }
            monthBuilds.Add(build);
        }

        Dictionary<string, List<object?>> GroupByMonth(IEnumerable<object?> items, string kind)
        {
            var groups = months.Keys.ToDictionary(month => month, _ => new List<object?>(), StringComparer.Ordinal);
            foreach (var item in items)
            {
                var map = item as JsonMap;
                var buildId = Ps.Str(map?.Get("buildId"));
                if (!monthOfBuild.TryGetValue(buildId, out var month))
                {
                    throw new InvalidOperationException($"The {kind} for build {buildId} job {Ps.Str(map?.Get("jobName"))} refers to a build that is not stored.");
                }
                groups[month].Add(item);
            }
            return groups;
        }
        var monthSignals = GroupByMonth(signals, "signal");
        var monthInvestigations = GroupByMonth(investigations, "investigation");

        var jobs = new SortedSet<string>(StringComparer.Ordinal);
        var manifestMonths = new List<object?>();
        var distinctEnvironments = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (month, monthBuilds) in months)
        {
            var monthPath = GetMonthPath(month);
            var environments = new List<object?>();
            var environmentIndex = new Dictionary<string, int>(StringComparer.Ordinal);
            var indexBuilds = new List<object?>();
            foreach (var build in monthBuilds)
            {
                var detailPath = GetBuildDetailPath(build);
                files[detailPath] = FormatStoreDocument(ToBuildDetailDocument(build), "jobs");
                indexBuilds.Add(ToIndexBuild(build, detailPath, environments, environmentIndex));
                foreach (var job in Ps.Maps(build.Get("jobs")))
                {
                    jobs.Add(Ps.Str(job.Get("jobName")));
                }
            }
            distinctEnvironments.UnionWith(environmentIndex.Keys);
            files[$"{monthPath}/index.json"] = FormatStoreDocument(
                new JsonMap
                {
                    ["schemaVersion"] = (long)IndexSchemaVersion,
                    ["month"] = month,
                    ["environments"] = environments,
                    ["builds"] = indexBuilds,
                },
                "environments",
                "builds");
            files[$"{monthPath}/signals.json"] = FormatPrettyArray(monthSignals[month]);
            files[$"{monthPath}/investigations.json"] = FormatPrettyArray(monthInvestigations[month]);

            var buildIds = monthBuilds.Select(build => build.Get("buildId")).ToList();
            manifestMonths.Add(new JsonMap
            {
                ["month"] = month,
                ["path"] = monthPath,
                ["builds"] = (long)monthBuilds.Count,
                ["minBuildId"] = buildIds.MinBy(Ps.Long),
                ["maxBuildId"] = buildIds.MaxBy(Ps.Long),
                ["firstFinish"] = monthBuilds[0].Get("finishTime"),
                ["lastFinish"] = monthBuilds[^1].Get("finishTime"),
            });
        }

        string FormatIndex(string timestamp) => FormatStoreDocument(
            new JsonMap
            {
                ["schemaVersion"] = (long)IndexSchemaVersion,
                ["generatedAt"] = timestamp,
                ["pipeline"] = pipeline,
                ["jobs"] = jobs.Cast<object?>().ToList(),
                ["months"] = manifestMonths,
            },
            "months");

        var existingContent = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (var relativePath in files.Keys.Append("index.json"))
        {
            var path = Path.Combine(dataDirectory, relativePath);
            // Checkouts with core.autocrlf have CRLF line endings; git normalizes them, so they are not changes.
            existingContent[relativePath] = File.Exists(path)
                ? File.ReadAllText(path, Utf8NoBom).Replace("\r\n", "\n")
                : null;
        }
        var changed = files.Keys.Where(relativePath => !string.Equals(existingContent[relativePath], files[relativePath], StringComparison.Ordinal)).ToList();

        var buildsRoot = Path.Combine(dataDirectory, "builds");
        var orphans = new List<string>();
        if (Directory.Exists(buildsRoot))
        {
            orphans = Directory.EnumerateFiles(buildsRoot, "*.json", SearchOption.AllDirectories)
                .Where(file => !files.ContainsKey(RelativePath(dataDirectory, file)))
                .ToList();
        }
        foreach (var legacyFile in new[] { "signals.json", "investigations.json" })
        {
            var path = Path.Combine(dataDirectory, legacyFile);
            if (File.Exists(path))
            {
                orphans.Add(path);
            }
        }

        string? previousGeneratedAt = null;
        if (!string.IsNullOrEmpty(existingContent["index.json"]))
        {
            previousGeneratedAt = Ps.Str((Json.Parse(existingContent["index.json"]!) as JsonMap)?.Get("generatedAt"));
        }
        var indexContent = string.IsNullOrEmpty(previousGeneratedAt) ? null : FormatIndex(previousGeneratedAt);
        var resultGeneratedAt = previousGeneratedAt;
        if (changed.Count > 0 || orphans.Count > 0 || indexContent is null ||
            !string.Equals(existingContent["index.json"], indexContent, StringComparison.Ordinal))
        {
            resultGeneratedAt = string.IsNullOrEmpty(generatedAt)
                ? DateTimeOffset.UtcNow.ToString("o", CultureInfo.InvariantCulture)
                : generatedAt;
            files["index.json"] = FormatIndex(resultGeneratedAt);
            changed.Add("index.json");
        }

        foreach (var relativePath in changed)
        {
            var path = Path.Combine(dataDirectory, relativePath);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, files[relativePath], Utf8NoBom);
        }
        foreach (var orphan in orphans)
        {
            File.Delete(orphan);
        }
        if (Directory.Exists(buildsRoot))
        {
            foreach (var directory in Directory.EnumerateDirectories(buildsRoot, "*", SearchOption.AllDirectories)
                .OrderByDescending(directory => directory.Length)
                .ToList())
            {
                if (!Directory.EnumerateFileSystemEntries(directory).Any())
                {
                    Directory.Delete(directory);
                }
            }
        }

        return new TelemetryWriteResult
        {
            GeneratedAt = resultGeneratedAt,
            ChangedFiles = changed,
            RemovedFiles = orphans.Select(orphan => RelativePath(dataDirectory, orphan)).ToList(),
            Environments = distinctEnvironments.Count,
        };
    }

    static string RelativePath(string directory, string path) => Path.GetRelativePath(directory, path).Replace('\\', '/');
}
