#!/usr/bin/env dotnet
#:property PublishAot=false
#:include shared/Json.cs
#:include shared/TelemetryStore.cs

// Collects VMR build telemetry from Azure DevOps into a pipeline's data directory (see "Data layout" in
// README.md), or compares one build with a baseline.
//
//   dotnet tools/collect.cs [options]
//   dotnet tools/collect.cs -- --help
//
// Builds come from the anonymous Azure DevOps REST API. For recent builds, each job's root orchestration
// binlog and resource-usage.jsonl are downloaded from its BuildLogs artifact and analyzed by
// RepoTimeline.cs; for the most recent builds, the critical-path repositories' own binlogs are analyzed
// too. Variance signals compare each passing job with the preceding runs of the same job.

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

var toolsDirectory = Path.GetFullPath((string)AppContext.GetData("EntryPointFileDirectoryPath")!).TrimEnd('\\', '/');
var repoRoot = Path.GetDirectoryName(toolsDirectory)!;

CollectOptions options;
try
{
    options = CollectOptions.Parse(args, repoRoot);
}
catch (UsageException exception)
{
    Console.Error.WriteLine($"error: {exception.Message}");
    Console.Error.WriteLine();
    Console.Error.WriteLine(CollectOptions.Usage);
    return 2;
}

if (options.ShowHelp)
{
    Console.WriteLine(CollectOptions.Usage);
    return 0;
}

try
{
    using var collector = new Collector(options, toolsDirectory, repoRoot);
    await collector.RunAsync();
    return 0;
}
catch (Exception exception)
{
    var expected = exception is InvalidOperationException or InvalidDataException or IOException or HttpRequestException
        or TaskCanceledException or UnauthorizedAccessException or System.Text.Json.JsonException or FormatException;
    Console.Error.WriteLine($"error: {(expected ? exception.Message : exception.ToString())}");
    return 1;
}

sealed class UsageException(string message) : Exception(message);

sealed class CollectOptions
{
    public const string Usage = """
        Usage: dotnet tools/collect.cs [options]

        Collects VMR build telemetry from Azure DevOps into each configured branch's data directory, or
        with --build-id compares one build with a baseline.

        Options:
          --refresh-all              Query every retained build, not only builds that finished after the
                                     latest stored one.
          --skip-repo-timelines      Skip downloading root orchestration binlogs for repository timelines.
          --backfill-repo-timelines  Attempt repository timelines for every stored build that lacks them,
                                     not just recent builds.
          --skip-inner-binlogs       Skip downloading the critical-path repositories' own binlogs (about
                                     250 MB per job) that attribute underused critical-path windows and
                                     expensive tasks.
          --backfill-inner-binlogs   Analyze critical-path repository binlogs for every build that gets
                                     repository timelines in this run, not just the most recent builds.
          --include-build-id <id>    Also collect this completed build outside the configured build
                                     reasons, such as a manually queued run that used the same job matrix.
                                     It is stored with the configured branch it ran on. The normal success
                                     or 95%-passing eligibility rule applies. Repeatable; accepts
                                     comma-separated ids.
          --build-id <id>            Comparison mode: extract this build (any build of the pipeline
                                     definition, including PR validation and manual runs) and compare it
                                     with a baseline instead of updating the data store. The history of
                                     the build's branch (a PR's target branch) is used, or --branch, or
                                     the pipeline's defaultBranch.
          --baseline-build-id <id>   The comparison baseline. Defaults to the latest collected build that
                                     did not fail.
          --output-directory <dir>   Where comparison mode writes its markdown and JSON reports. Defaults to
                                     a comparisons directory next to the pipelines file.
          --pipelines-file <path>    The pipeline registry. Defaults to pipelines.json in the repository
                                     root; a private repository that includes this one as a submodule
                                     passes its own.
          --pipeline <id>            The pipeline id in the registry. Defaults to the registry's
                                     defaultPipeline.
          --branch <name>            Collect only this configured branch (for example main or
                                     release/10.0.1xx). Defaults to every branch of the pipeline.
          -h, --help                 Show this help. dotnet run handles --help itself, so pass it after
                                     "--": dotnet tools/collect.cs -- --help
        """;

    public bool RefreshAll { get; private set; }
    public bool SkipRepoTimelines { get; private set; }
    public bool BackfillRepoTimelines { get; private set; }
    public bool SkipInnerBinlogs { get; private set; }
    public bool BackfillInnerBinlogs { get; private set; }
    public List<int> IncludeBuildIds { get; } = [];
    public int BuildId { get; private set; }
    public int BaselineBuildId { get; private set; }
    public string? OutputDirectory { get; private set; }
    public required string PipelinesFile { get; set; }
    public string? Pipeline { get; private set; }
    public string? Branch { get; private set; }
    public bool ShowHelp { get; private set; }

    public static CollectOptions Parse(string[] args, string repoRoot)
    {
        var options = new CollectOptions { PipelinesFile = Path.Combine(repoRoot, "pipelines.json") };
        for (var index = 0; index < args.Length; index++)
        {
            var name = args[index];
            string? inlineValue = null;
            var separator = name.IndexOf('=');
            if (name.StartsWith("--", StringComparison.Ordinal) && separator > 2)
            {
                inlineValue = name[(separator + 1)..];
                name = name[..separator];
            }

            string Value()
            {
                if (inlineValue is not null)
                {
                    return inlineValue;
                }
                if (index + 1 >= args.Length)
                {
                    throw new UsageException($"{name} needs a value.");
                }
                return args[++index];
            }

            bool Flag()
            {
                if (inlineValue is not null)
                {
                    throw new UsageException($"{name} does not take a value.");
                }
                return true;
            }

            switch (name)
            {
                case "--refresh-all":
                    options.RefreshAll = Flag();
                    break;
                case "--skip-repo-timelines":
                    options.SkipRepoTimelines = Flag();
                    break;
                case "--backfill-repo-timelines":
                    options.BackfillRepoTimelines = Flag();
                    break;
                case "--skip-inner-binlogs":
                    options.SkipInnerBinlogs = Flag();
                    break;
                case "--backfill-inner-binlogs":
                    options.BackfillInnerBinlogs = Flag();
                    break;
                case "--include-build-id":
                    var ids = Value().Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
                    if (ids.Length == 0)
                    {
                        throw new UsageException($"{name} needs a build id.");
                    }
                    options.IncludeBuildIds.AddRange(ids.Select(id => ParseBuildId(name, id)));
                    break;
                case "--build-id":
                    options.BuildId = ParseBuildId(name, Value());
                    break;
                case "--baseline-build-id":
                    options.BaselineBuildId = ParseBuildId(name, Value());
                    break;
                case "--output-directory":
                    options.OutputDirectory = Path.GetFullPath(Value());
                    break;
                case "--pipelines-file":
                    options.PipelinesFile = Path.GetFullPath(Value());
                    break;
                case "--pipeline":
                    options.Pipeline = Value();
                    break;
                case "--branch":
                    options.Branch = Value();
                    break;
                case "-h" or "--help" or "-?":
                    options.ShowHelp = Flag();
                    break;
                default:
                    throw new UsageException($"Unknown argument '{args[index]}'.");
            }
        }

        if (options.BaselineBuildId != 0 && options.BuildId == 0)
        {
            throw new UsageException("--baseline-build-id only applies to comparison mode (--build-id).");
        }

        if (options.BuildId != 0 && options.IncludeBuildIds.Count > 0)
        {
            throw new UsageException("--include-build-id does not apply to comparison mode (--build-id).");
        }

        return options;
    }

    static int ParseBuildId(string name, string value) =>
        int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var id) && id > 0
            ? id
            : throw new UsageException($"{name} needs a positive build id, not '{value}'.");
}

sealed record TimelineWork(string Key, string DownloadUrl, string Path, string ResourcePath, JsonMap Job, bool Inner);

sealed record RootDownload(string Status, string ResourceStatus, string? Configuration);

sealed record InnerFile(string Repository, string File, string SubPath, string Path, string DownloadUrl);

sealed record InnerWork(TimelineWork Item, List<InnerFile> Files);

sealed class Collector : IDisposable
{
    // Jobs absent from this many consecutive fully succeeded builds are pruned with their history.
    const int RetiredJobWindow = 7;
    // The most recent builds whose critical-path repository binlogs are analyzed by default. Older builds
    // keep the underused windows without task attribution unless --backfill-inner-binlogs is used.
    const int InnerBinlogBuildCount = 3;
    // Root binlogs are processed in chunks so a backfill does not hold every binlog on disk at once; inner
    // binlogs (about 250 MB per job) a few jobs at a time.
    const int ChunkSize = 150;
    const int InnerChunkSize = 6;
    const int DownloadParallelism = 8;
    static readonly TimeSpan DownloadTimeout = TimeSpan.FromSeconds(300);
    static readonly UTF8Encoding Utf8NoBom = new(false);
    static readonly string[] PassingResults = ["succeeded", "succeededWithIssues"];

    readonly CollectOptions options;
    readonly string toolsDirectory;
    readonly string repoRoot;
    readonly TelemetryPipeline pipeline;
    readonly TelemetryBranch? selectedBranch;
    readonly string outputDirectory;
    readonly string apiRoot;
    readonly HttpClient apiClient;
    readonly HttpClient downloadClient;

    public Collector(CollectOptions options, string toolsDirectory, string repoRoot)
    {
        this.options = options;
        this.toolsDirectory = toolsDirectory;
        this.repoRoot = repoRoot;
        pipeline = TelemetryStore.GetPipeline(options.PipelinesFile, options.Pipeline);
        selectedBranch = options.Branch is null
            ? null
            : pipeline.FindBranch(options.Branch)
                ?? throw new InvalidOperationException($"Branch '{options.Branch}' is not configured for pipeline '{pipeline.Id}' ({string.Join(", ", pipeline.Branches.Select(branch => branch.Name))}).");
        outputDirectory = options.OutputDirectory ?? Path.Combine(pipeline.BaseDirectory, "comparisons");
        TelemetryStore.AssertPipelineLocation(pipeline, repoRoot, [outputDirectory]);
        apiRoot = $"https://dev.azure.com/{Uri.EscapeDataString(pipeline.Organization)}/{Uri.EscapeDataString(pipeline.Project)}/_apis";
        apiClient = CreateClient(TimeSpan.FromMinutes(5));
        apiClient.DefaultRequestHeaders.Accept.ParseAdd("application/json");
        // Downloads use their own idle timeout so that large binlogs are not cut off while data still flows.
        downloadClient = CreateClient(Timeout.InfiniteTimeSpan);
    }

    public void Dispose()
    {
        apiClient.Dispose();
        downloadClient.Dispose();
    }

    static HttpClient CreateClient(TimeSpan timeout)
    {
        var client = new HttpClient(new SocketsHttpHandler
        {
            AutomaticDecompression = DecompressionMethods.All,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
        })
        {
            Timeout = timeout,
        };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("vmr-telemetry-collector/1.0");
        return client;
    }

    public async Task RunAsync()
    {
        if (options.BuildId != 0)
        {
            await CompareBuildsAsync();
            return;
        }

        var branches = selectedBranch is null ? pipeline.Branches : [selectedBranch];

        // Builds collected outside the configured reasons are stored with the branch they ran on.
        var includedBuilds = new Dictionary<TelemetryBranch, List<JsonMap>>();
        foreach (var id in options.IncludeBuildIds)
        {
            var build = await GetDefinitionBuildAsync(id);
            var sourceBranch = Ps.Str(build.Get("sourceBranch"));
            var branch = pipeline.FindBranch(sourceBranch)
                ?? throw new InvalidOperationException($"Build {id} ran on {sourceBranch}, which is not a configured branch of pipeline '{pipeline.Id}'.");
            if (!branches.Contains(branch))
            {
                throw new InvalidOperationException($"Build {id} ran on {branch.Name}, but only {selectedBranch!.Name} is collected (--branch).");
            }
            if (!includedBuilds.TryGetValue(branch, out var list))
            {
                includedBuilds[branch] = list = [];
            }
            list.Add(build);
        }

        foreach (var branch in branches)
        {
            await CollectBranchAsync(branch, includedBuilds.GetValueOrDefault(branch) ?? []);
        }
    }

    async Task CollectBranchAsync(TelemetryBranch branch, List<JsonMap> includedBuilds)
    {
        var dataDirectory = branch.DataDirectory;
        Console.WriteLine($"Collecting branch {branch.Name} ({string.Join(", ", branch.Reasons)}) into {dataDirectory}");
        var data = ReadExistingData(dataDirectory);
        var existingById = new Dictionary<string, JsonMap>(StringComparer.OrdinalIgnoreCase);
        foreach (var build in data.Builds)
        {
            existingById[Ps.Str(build.Get("buildId"))] = build;
        }

        var buildsUrl = $"{apiRoot}/build/builds?definitions={pipeline.DefinitionId}&branchName={Uri.EscapeDataString(branch.Ref)}&statusFilter=completed&reasonFilter={Uri.EscapeDataString(string.Join(',', branch.Reasons))}&queryOrder=finishTimeDescending&%24top=500&api-version=7.1";
        if (!options.RefreshAll && data.Builds.Count > 0)
        {
            var latest = SortByFinishTime(data.Builds, descending: true)[0];
            buildsUrl += $"&minTime={Uri.EscapeDataString(Ps.Str(latest.Get("finishTime")))}";
        }

        var response = await GetJsonAsync(buildsUrl);
        var queriedBuilds = Ps.Maps(response.Get("value"))
            .Where(build =>
                branch.Reasons.Contains(Ps.Str(build.Get("reason")), StringComparer.OrdinalIgnoreCase) &&
                Ps.Eq(build.Get("sourceBranch"), branch.Ref) &&
                Ps.Eq(build.Get("status"), "completed"))
            .ToList();
        foreach (var build in includedBuilds)
        {
            if (!queriedBuilds.Any(queried => Ps.Long(queried.Get("id")) == Ps.Long(build.Get("id"))))
            {
                queriedBuilds.Add(build);
            }
        }
        queriedBuilds = Ps.Sort(queriedBuilds, (left, right) =>
            -Ps.ParseTime(left.Get("finishTime")).CompareTo(Ps.ParseTime(right.Get("finishTime"))));

        var collectedBuildIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var build in queriedBuilds)
        {
            Console.WriteLine($"Collecting build {Ps.Str(build.Get("id"))} ({Ps.Str(build.Get("buildNumber"))}, {Ps.Str(build.Get("reason"))})");
            var record = await GetBuildRecordAsync(build);
            if (record is not null)
            {
                var recordId = Ps.Str(record["buildId"]);
                if (existingById.TryGetValue(recordId, out var previous))
                {
                    KeepPreviousDetails(record, previous);
                }
                existingById[recordId] = record;
                collectedBuildIds.Add(recordId);
            }
            else
            {
                existingById.Remove(Ps.Str(build.Get("id")));
            }
        }

        var mergedBuilds = SortByFinishTime(existingById.Values, descending: false);
        if (mergedBuilds.Count == 0)
        {
            Console.WriteLine($"No eligible builds for branch {branch.Name}; nothing stored.");
            return;
        }

        foreach (var build in mergedBuilds)
        {
            foreach (var job in Ps.Maps(build.Get("jobs")))
            {
                job["buildMinutes"] = GetBuildMinutes(job);
            }
        }

        var retiredJobs = GetRetiredJobNames(mergedBuilds);
        var investigations = new List<object?>(data.Investigations);
        if (retiredJobs.Count > 0)
        {
            var retiredSet = new HashSet<string>(retiredJobs, StringComparer.Ordinal);
            Console.WriteLine($"Removing retired jobs and their history: {string.Join(", ", retiredJobs)}");
            foreach (var build in mergedBuilds)
            {
                build["jobs"] = Ps.Maps(build.Get("jobs"))
                    .Where(job => !retiredSet.Contains(Ps.Str(job.Get("jobName"))))
                    .Cast<object?>()
                    .ToList();
            }
            investigations = investigations
                .Where(investigation => !retiredSet.Contains(Ps.Str((investigation as JsonMap)?.Get("jobName"))))
                .ToList();
        }

        // A recollected build that no longer qualifies is dropped, and its investigations with it.
        var storedBuildIds = new HashSet<string>(mergedBuilds.Select(build => Ps.Str(build.Get("buildId"))), StringComparer.OrdinalIgnoreCase);
        foreach (var investigation in investigations.OfType<JsonMap>().Where(investigation => !storedBuildIds.Contains(Ps.Str(investigation.Get("buildId")))))
        {
            Console.WriteLine($"Removing the investigation of build {Ps.Str(investigation.Get("buildId"))} job {Ps.Str(investigation.Get("jobName"))}: the build is no longer stored.");
        }
        investigations = investigations
            .Where(investigation => storedBuildIds.Contains(Ps.Str((investigation as JsonMap)?.Get("buildId"))))
            .ToList();

        await AddAgentNamesAsync(mergedBuilds);

        if (!options.SkipRepoTimelines)
        {
            var recentCutoff = DateTimeOffset.UtcNow.AddDays(-7);
            var timelineBuildIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var build in mergedBuilds)
            {
                var id = Ps.Str(build.Get("buildId"));
                if (options.BackfillRepoTimelines || collectedBuildIds.Contains(id) ||
                    Ps.ParseTime(build.Get("finishTime")) >= recentCutoff)
                {
                    timelineBuildIds.Add(id);
                }
            }
            var innerBuildIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!options.SkipInnerBinlogs)
            {
                var innerCandidates = options.BackfillInnerBinlogs
                    ? mergedBuilds
                    : SortByFinishTime(mergedBuilds, descending: true).Take(InnerBinlogBuildCount).ToList();
                foreach (var build in innerCandidates)
                {
                    var id = Ps.Str(build.Get("buildId"));
                    if (timelineBuildIds.Contains(id))
                    {
                        innerBuildIds.Add(id);
                    }
                }
            }
            await AddRepoTimelinesAsync(mergedBuilds, timelineBuildIds, innerBuildIds);
        }

        var signals = GetVarianceSignals(mergedBuilds);
        var pipelineInfo = new JsonMap
        {
            ["organization"] = pipeline.Organization,
            ["project"] = pipeline.Project,
            ["definitionId"] = (long)pipeline.DefinitionId,
            ["definitionName"] = pipeline.DefinitionName,
            ["branch"] = branch.Ref,
            ["reasons"] = branch.Reasons.Cast<object?>().ToList(),
        };
        var result = TelemetryStore.Write(dataDirectory, pipelineInfo, mergedBuilds, signals, investigations);

        Console.WriteLine($"Stored {mergedBuilds.Count} builds, {signals.Count} signals, and {investigations.Count} investigations in {dataDirectory} ({result.ChangedFiles.Count} files written, {result.RemovedFiles.Count} removed)");
    }

    // A recollected build keeps the repository timeline and resource analysis of jobs that did not rerun,
    // and the agent names that only an earlier timeline had.
    static void KeepPreviousDetails(JsonMap record, JsonMap previous)
    {
        var previousJobs = new Dictionary<string, JsonMap>(StringComparer.OrdinalIgnoreCase);
        foreach (var previousJob in Ps.Maps(previous.Get("jobs")))
        {
            previousJobs[Ps.Str(previousJob.Get("jobName"))] = previousJob;
        }
        foreach (var job in Ps.Maps(record.Get("jobs")))
        {
            if (!previousJobs.TryGetValue(Ps.Str(job.Get("jobName")), out var previousJob))
            {
                continue;
            }
            if (previousJob.TryGetValue("repoTimeline", out var repoTimeline) && repoTimeline is not null &&
                Ps.Eq(previousJob.Get("finishTime"), job.Get("finishTime")))
            {
                job["repoTimeline"] = repoTimeline;
                if (previousJob.TryGetValue("resourceUsage", out var resourceUsage))
                {
                    job["resourceUsage"] = resourceUsage;
                }
                if (previousJob.TryGetValue("criticalPathInsights", out var insights))
                {
                    job["criticalPathInsights"] = insights;
                }
            }
            if (job.Get("agentName") is null && previousJob.TryGetValue("agentName", out var agentName))
            {
                job["agentName"] = agentName;
            }
        }
    }

    static TelemetryData ReadExistingData(string dataDirectory)
    {
        var data = TelemetryStore.Read(dataDirectory);
        if (data is null)
        {
            return new TelemetryData { Builds = [], Signals = [], Investigations = [] };
        }

        // Stores written before builds recorded their reason held builds of the single reason in the index.
        var legacyReason = (data.Pipeline as JsonMap)?.Get("reason");
        foreach (var build in data.Builds)
        {
            if (build.Get("reason") is null && legacyReason is not null)
            {
                build["reason"] = legacyReason;
            }
            build["queueTime"] = Ps.IsoTime(build.Get("queueTime"));
            build["startTime"] = Ps.IsoTime(build.Get("startTime"));
            build["finishTime"] = Ps.IsoTime(build.Get("finishTime"));
            foreach (var job in Ps.Maps(build.Get("jobs")))
            {
                job["startTime"] = Ps.IsoTime(job.Get("startTime"));
                job["finishTime"] = Ps.IsoTime(job.Get("finishTime"));
                foreach (var task in Ps.Maps(job.Get("tasks")))
                {
                    task["startTime"] = Ps.IsoTime(task.Get("startTime"));
                    task["finishTime"] = Ps.IsoTime(task.Get("finishTime"));
                }
            }
        }

        return data;
    }

    async Task<JsonMap> GetJsonAsync(string url)
    {
        using var response = await apiClient.GetAsync(url);
        response.EnsureSuccessStatusCode();
        var text = await response.Content.ReadAsStringAsync();
        return Json.Parse(text) as JsonMap ?? throw new InvalidDataException($"{url} did not return a JSON object.");
    }

    static int? GetStatusCode(Exception exception) =>
        exception is HttpRequestException { StatusCode: { } statusCode } ? (int)statusCode : null;

    static void Warn(string message) => Console.Error.WriteLine($"WARNING: {message}");

    void AssertDefinition(JsonMap build, int id)
    {
        var definitionId = (build.Get("definition") as JsonMap)?.Get("id");
        if (Ps.Int(definitionId) != pipeline.DefinitionId)
        {
            throw new InvalidOperationException($"Build {id} belongs to definition {Ps.Str(definitionId)}, not {pipeline.DefinitionName} ({pipeline.DefinitionId}).");
        }
    }

    static void AssertCompleted(JsonMap build, int id)
    {
        if (!Ps.Eq(build.Get("status"), "completed"))
        {
            throw new InvalidOperationException($"Build {id} has not completed yet (status: {Ps.Str(build.Get("status"))}).");
        }
    }

    static List<JsonMap> SortByFinishTime(IEnumerable<JsonMap> builds, bool descending) =>
        Ps.Sort(builds, (left, right) =>
        {
            var comparison = Ps.CompareStrings(Ps.Str(left.Get("finishTime")), Ps.Str(right.Get("finishTime")));
            return descending ? -comparison : comparison;
        });

    static bool IsPassing(JsonMap job) => PassingResults.Any(result => Ps.Eq(result, job.Get("result")));

    static string ToUtcIso(object? value) => Ps.ParseTime(value).ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);

    static double? GetDurationMinutes(JsonMap record)
    {
        if (!Ps.Truthy(record.Get("startTime")) || !Ps.Truthy(record.Get("finishTime")))
        {
            return null;
        }

        return Ps.Round((Ps.ParseTime(record.Get("finishTime")) - Ps.ParseTime(record.Get("startTime"))).TotalMinutes, 3);
    }

    static double? GetBuildMinutes(JsonMap job)
    {
        var buildTasks = Ps.Maps(job.Get("tasks")).Where(task => Ps.Eq(task.Get("name"), "Build")).ToList();
        return buildTasks.Count == 0
            ? null
            : Ps.Round(Ps.Sum(buildTasks.Select(task => Ps.Double(task.Get("durationMinutes")))), 3);
    }

    static string? GetJobAncestorId(JsonMap record, Dictionary<string, JsonMap> recordsById)
    {
        var current = record;
        while (current is not null && Ps.Truthy(current.Get("parentId")))
        {
            if (!recordsById.TryGetValue(Ps.Str(current.Get("parentId")), out var parent))
            {
                return null;
            }
            if (Ps.Eq(parent.Get("type"), "Job"))
            {
                return Ps.Str(parent.Get("id"));
            }
            current = parent;
        }

        return null;
    }

    async Task<JsonMap?> GetBuildRecordAsync(JsonMap build, bool anyResult = false)
    {
        var timeline = await GetJsonAsync($"{apiRoot}/build/builds/{Ps.Str(build.Get("id"))}/timeline?api-version=7.1");
        var records = Ps.Maps(timeline.Get("records")).ToList();
        var recordsById = new Dictionary<string, JsonMap>(StringComparer.OrdinalIgnoreCase);
        foreach (var record in records)
        {
            recordsById[Ps.Str(record.Get("id"))] = record;
        }

        var jobRecords = records
            .Where(record => Ps.Eq(record.Get("type"), "Job") && Ps.Truthy(record.Get("startTime")) && Ps.Truthy(record.Get("finishTime")))
            .ToList();
        var passedJobs = jobRecords.Count(IsPassing);
        var passRate = jobRecords.Count == 0 ? 0 : (double)passedJobs / jobRecords.Count;
        var result = build.Get("result");
        var eligible = anyResult || Ps.Eq(result, "succeeded") || (Ps.Eq(result, "failed") && passRate >= 0.95);
        if (!eligible)
        {
            Console.WriteLine($"Skipping build {Ps.Str(build.Get("id"))}: result={Ps.Str(result)}, job pass rate={Ps.Round(passRate * 100, 1).ToString(CultureInfo.InvariantCulture)}%");
            return null;
        }

        var tasksByJob = new Dictionary<string, List<JsonMap>>(StringComparer.OrdinalIgnoreCase);
        foreach (var task in records.Where(record =>
            Ps.Eq(record.Get("type"), "Task") && Ps.Truthy(record.Get("startTime")) && Ps.Truthy(record.Get("finishTime"))))
        {
            var jobId = GetJobAncestorId(task, recordsById);
            if (string.IsNullOrEmpty(jobId))
            {
                continue;
            }
            if (!tasksByJob.TryGetValue(jobId, out var jobTasks))
            {
                tasksByJob[jobId] = jobTasks = [];
            }
            jobTasks.Add(new JsonMap
            {
                ["name"] = Ps.Str(task.Get("name")),
                ["result"] = Ps.Str(task.Get("result")),
                ["startTime"] = ToUtcIso(task.Get("startTime")),
                ["finishTime"] = ToUtcIso(task.Get("finishTime")),
                ["durationMinutes"] = GetDurationMinutes(task),
            });
        }

        var jobs = new List<JsonMap>();
        foreach (var job in jobRecords)
        {
            var tasks = tasksByJob.TryGetValue(Ps.Str(job.Get("id")), out var jobTasks)
                ? Ps.Sort(jobTasks, (left, right) =>
                {
                    var byStart = Ps.CompareStrings(Ps.Str(left["startTime"]), Ps.Str(right["startTime"]));
                    return byStart != 0 ? byStart : Ps.CompareStrings(Ps.Str(left["name"]), Ps.Str(right["name"]));
                })
                : [];
            var jobRecord = new JsonMap
            {
                ["jobName"] = Ps.Str(job.Get("name")),
                ["agentName"] = Ps.Truthy(job.Get("workerName")) ? Ps.Str(job.Get("workerName")) : null,
                ["result"] = Ps.Str(job.Get("result")),
                ["startTime"] = ToUtcIso(job.Get("startTime")),
                ["finishTime"] = ToUtcIso(job.Get("finishTime")),
                ["durationMinutes"] = GetDurationMinutes(job),
                ["buildMinutes"] = null,
                ["tasks"] = tasks.Cast<object?>().ToList(),
            };
            jobRecord["buildMinutes"] = GetBuildMinutes(jobRecord);
            jobs.Add(jobRecord);
        }

        return new JsonMap
        {
            ["buildId"] = Ps.Long(build.Get("id")),
            ["buildNumber"] = Ps.Str(build.Get("buildNumber")),
            ["result"] = Ps.Str(result),
            ["sourceVersion"] = Ps.Str(build.Get("sourceVersion")),
            ["queueTime"] = ToUtcIso(build.Get("queueTime")),
            ["startTime"] = ToUtcIso(build.Get("startTime")),
            ["finishTime"] = ToUtcIso(build.Get("finishTime")),
            ["passedJobs"] = (long)passedJobs,
            ["totalJobs"] = (long)jobRecords.Count,
            ["jobPassRate"] = Ps.Round(passRate, 4),
            ["reason"] = Ps.Str(build.Get("reason")),
            ["jobs"] = Ps.Sort(jobs, (left, right) => Ps.CompareStrings(Ps.Str(left["jobName"]), Ps.Str(right["jobName"])))
                .Cast<object?>()
                .ToList(),
        };
    }

    static string GetSignalPersistence(List<JsonMap> followUps, double baselineMedian, double threshold)
    {
        // A spike that the next run does not repeat is transient. A step change shows up either as the
        // next run also exceeding the threshold or as the median of the next three runs exceeding it.
        if (followUps.Count == 0)
        {
            return "pending";
        }

        var impacts = followUps.Select(job => Ps.Double(job.Get("durationMinutes")) - baselineMedian).ToList();
        return impacts[0] > threshold || Ps.Median(impacts) > threshold ? "sustained" : "transient";
    }

    static JsonMap? GetRepoResourceEntry(JsonMap job, string repository)
    {
        if (job.Get("resourceUsage") is not JsonMap usage)
        {
            return null;
        }

        return Ps.Items(usage.Get("repos")).OfType<JsonMap>().FirstOrDefault(entry => Ps.Eq(entry.Get("repository"), repository));
    }

    // Compares the repository's own CPU time and the CPU used by everything else on the agent during its
    // RepoBuild interval with the baseline runs. More CPU time means the repository did more work. The
    // same CPU time while other work took more cores means it was slowed by contention.
    static JsonMap GetResourceEvidence(JsonMap job, List<JsonMap> baselineJobs, string repository, double? wallRatio)
    {
        var selected = GetRepoResourceEntry(job, repository);
        if (selected is null)
        {
            return new JsonMap { ["verdict"] = "no-resource-data" };
        }

        // Schema 3 moved each repository's compiler server share out of otherCores, so only compare runs
        // extracted with the same schema.
        var usage = (JsonMap)job["resourceUsage"]!;
        var schema = usage.Get("schemaVersion");
        var baseline = baselineJobs
            .Where(baselineJob => baselineJob.Get("resourceUsage") is JsonMap baselineUsage && Ps.Eq(baselineUsage.Get("schemaVersion"), schema))
            .Select(baselineJob => GetRepoResourceEntry(baselineJob, repository))
            .OfType<JsonMap>()
            .ToList();
        // Windows per-repository Job Object CPU (monitor v2) also counts short-lived processes the sampler
        // misses, so prefer it when the selected run and enough baseline runs have it. The repository's share
        // of the shared compiler server is its own compile work, so it counts in both measures.
        var withJobCpu = baseline.Where(entry => entry.Get("jobCpuMinutes") is not null).ToList();
        var useJobCpu = selected.Get("jobCpuMinutes") is not null && withJobCpu.Count >= 3;
        if (useJobCpu)
        {
            baseline = withJobCpu;
        }
        double Work(JsonMap entry) =>
            Ps.Double(entry.Get(useJobCpu ? "jobCpuMinutes" : "cpuMinutes")) + Ps.Double(entry.Get("compilerServerCpuMinutes"));
        var baselineCpu = Ps.Median(baseline.Select(Work));
        if (baseline.Count < 3 || baselineCpu <= 0)
        {
            return new JsonMap { ["verdict"] = "insufficient-resource-baseline", ["baselineCount"] = (long)baseline.Count };
        }

        var withOther = baseline.Where(entry => entry.Get("otherCores") is not null).ToList();
        double? baselineOther = withOther.Count == 0 ? null : Ps.Median(withOther.Select(entry => Ps.Double(entry.Get("otherCores"))));
        double? otherDelta = baselineOther is null || selected.Get("otherCores") is null
            ? null
            : Ps.Double(selected.Get("otherCores")) - baselineOther.Value;
        var withBusy = baseline.Where(entry => entry.Get("machineBusyPct") is not null).ToList();
        double? baselineBusy = withBusy.Count == 0 ? null : Ps.Median(withBusy.Select(entry => Ps.Double(entry.Get("machineBusyPct"))));
        var selectedCpu = Work(selected);
        var cpuRatio = selectedCpu / baselineCpu;
        var cpuCount = Ps.Double(usage.Get("cpuCount"));

        var contenders = new List<JsonMap>();
        if (selected.Get("contenders") is JsonMap selectedContenders)
        {
            foreach (var (name, value) in selectedContenders)
            {
                var selectedCores = Ps.Double(value);
                var baselineCores = Ps.Median(baseline.Select(entry =>
                    entry.Get("contenders") is JsonMap baselineContenders && baselineContenders.TryGetValue(name, out var cores)
                        ? Ps.Double(cores)
                        : 0.0));
                if (selectedCores - baselineCores >= 0.5)
                {
                    contenders.Add(new JsonMap
                    {
                        ["name"] = name,
                        ["selectedCores"] = Ps.Round(selectedCores, 2),
                        ["baselineCores"] = Ps.Round(baselineCores, 2),
                    });
                }
            }
        }
        static double Increase(JsonMap contender) => (double)contender["selectedCores"]! - (double)contender["baselineCores"]!;
        var increasedContenders = Ps.Sort(contenders, (left, right) => -Increase(left).CompareTo(Increase(right))).Take(3).Cast<object?>().ToList();

        string verdict;
        if (cpuRatio >= 1.15 && (wallRatio is null || cpuRatio - 1 >= 0.5 * (wallRatio.Value - 1)))
        {
            verdict = "repo-work";
        }
        else if (cpuRatio <= 1.1 && otherDelta is not null && otherDelta.Value >= Math.Max(1, 0.15 * cpuCount))
        {
            verdict = "contention";
        }
        else if (cpuRatio <= 1.1)
        {
            // Same work, no extra load from others: the time went to waiting (I/O, network, serialization).
            verdict = "waiting";
        }
        else
        {
            verdict = "mixed";
        }

        return new JsonMap
        {
            ["verdict"] = verdict,
            ["repository"] = repository,
            ["baselineCount"] = (long)baseline.Count,
            ["cpuMeasure"] = useJobCpu ? "job-cpu+compiler-share" : "sampled-cpu+compiler-share",
            ["selectedCpuMinutes"] = Ps.Round(selectedCpu, 2),
            ["baselineCpuMinutes"] = Ps.Round(baselineCpu, 2),
            ["cpuRatio"] = Ps.Round(cpuRatio, 3),
            ["selectedOtherCores"] = selected.Get("otherCores"),
            ["baselineOtherCores"] = baselineOther is null ? null : Ps.Round(baselineOther.Value, 2),
            ["selectedMachineBusyPct"] = selected.Get("machineBusyPct"),
            ["baselineMachineBusyPct"] = baselineBusy is null ? null : Ps.Round(baselineBusy.Value, 1),
            ["increasedContenders"] = increasedContenders,
        };
    }

    static JsonMap GetRepoComparison(JsonMap job, List<JsonMap> baselineJobs, double? buildImpact)
    {
        if (job.Get("repoTimeline") is not JsonMap timeline)
        {
            return new JsonMap { ["pattern"] = "no-timeline" };
        }

        var baselineTimelines = baselineJobs.Select(baselineJob => baselineJob.Get("repoTimeline")).OfType<JsonMap>().ToList();
        if (baselineTimelines.Count < 3)
        {
            return new JsonMap { ["pattern"] = "insufficient-baseline", ["baselineTimelineCount"] = (long)baselineTimelines.Count };
        }

        var baselineDurations = new Dictionary<string, List<double>>(StringComparer.OrdinalIgnoreCase);
        foreach (var baselineTimeline in baselineTimelines)
        {
            foreach (var repo in Ps.Maps(baselineTimeline.Get("repos")))
            {
                var repository = Ps.Str(repo.Get("repository"));
                if (!baselineDurations.TryGetValue(repository, out var durations))
                {
                    baselineDurations[repository] = durations = [];
                }
                durations.Add(Ps.Double(repo.Get("durationMinutes")));
            }
        }
        var baselineMedians = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        foreach (var (repository, durations) in baselineDurations)
        {
            baselineMedians[repository] = Ps.Median(durations);
        }

        var selectedDurations = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        foreach (var repo in Ps.Maps(timeline.Get("repos")))
        {
            selectedDurations[Ps.Str(repo.Get("repository"))] = Ps.Double(repo.Get("durationMinutes"));
        }

        var criticalPath = new List<JsonMap>();
        foreach (var value in timeline.Get("criticalPath") is null ? [] : Ps.Items(timeline.Get("criticalPath")))
        {
            var repository = Ps.Str(value);
            var selected = selectedDurations.TryGetValue(repository, out var selectedMinutes) ? selectedMinutes : 0;
            double? baselineMinutes = baselineMedians.TryGetValue(repository, out var median) ? median : null;
            criticalPath.Add(new JsonMap
            {
                ["repository"] = repository,
                ["selectedMinutes"] = Ps.Round(selected, 3),
                ["baselineMinutes"] = baselineMinutes is null ? null : Ps.Round(baselineMinutes.Value, 3),
                ["impactMinutes"] = baselineMinutes is null ? null : Ps.Round(selected - baselineMinutes.Value, 3),
            });
        }
        var comparable = criticalPath.Where(entry => entry["impactMinutes"] is not null).ToList();
        var pathImpact = Ps.Round(Ps.Sum(comparable.Select(entry => (double)entry["impactMinutes"]!)), 3);
        var dominant = Ps.Sort(comparable, (left, right) => -((double)left["impactMinutes"]!).CompareTo((double)right["impactMinutes"]!))
            .FirstOrDefault();

        var result = new JsonMap
        {
            ["pattern"] = null,
            ["baselineTimelineCount"] = (long)baselineTimelines.Count,
            ["criticalPath"] = criticalPath.Cast<object?>().ToList(),
            ["criticalPathImpactMinutes"] = pathImpact,
            ["dominantRepository"] = dominant?["repository"],
            ["dominantRatio"] = null,
            ["otherRepoCount"] = 0L,
            ["otherMedianRatio"] = null,
            ["resourceEvidence"] = null,
        };

        if (dominant is null || (buildImpact is not null && buildImpact.Value > 0 && pathImpact < 0.5 * buildImpact.Value))
        {
            result["pattern"] = "outside-repo-builds";
            return result;
        }

        var dominantRepository = (string)dominant["repository"]!;
        var dominantBaseline = baselineMedians[dominantRepository];
        double? dominantRatio = dominantBaseline > 0 ? (double)dominant["selectedMinutes"]! / dominantBaseline : null;
        var otherRatios = new List<double>();
        foreach (var (repository, selected) in selectedDurations)
        {
            if (repository.Equals(dominantRepository, StringComparison.OrdinalIgnoreCase) ||
                !baselineMedians.TryGetValue(repository, out var median))
            {
                continue;
            }
            // Very short repositories are dominated by fixed overhead and are too noisy to compare.
            if (median < 0.5)
            {
                continue;
            }
            otherRatios.Add(selected / median);
        }

        result["dominantRatio"] = dominantRatio is null ? null : Ps.Round(dominantRatio.Value, 3);
        result["resourceEvidence"] = GetResourceEvidence(job, baselineJobs, dominantRepository, dominantRatio);
        result["otherRepoCount"] = (long)otherRatios.Count;
        if (otherRatios.Count < 2 || dominantRatio is null)
        {
            result["pattern"] = "insufficient-parallel-evidence";
            return result;
        }

        var otherMedianRatio = Ps.Median(otherRatios);
        result["otherMedianRatio"] = Ps.Round(otherMedianRatio, 3);
        // Unrelated repositories slowed by a comparable factor point at the agent, not one repository.
        result["pattern"] = otherMedianRatio >= 1.2 && otherMedianRatio - 1 >= 0.5 * (dominantRatio.Value - 1)
            ? "uniform"
            : otherMedianRatio <= 1.1 ? "localized" : "mixed";
        return result;
    }

    static string GetAnalysisRecommendation(double impact, double? buildImpact, string persistence, string pattern, string resourceVerdict)
    {
        if (buildImpact is null || buildImpact.Value < 0.5 * impact)
        {
            return "pipeline-tasks";
        }
        if (Ps.Eq(persistence, "pending"))
        {
            return "await-next-run";
        }
        if (Ps.Eq(persistence, "transient"))
        {
            return "transient-skip";
        }
        if (Ps.Eq(pattern, "uniform"))
        {
            return "machine-wide";
        }
        if (Ps.Eq(pattern, "localized") || Ps.Eq(pattern, "mixed") || Ps.Eq(pattern, "insufficient-parallel-evidence"))
        {
            // Resource samples show the dominant repository did the same CPU work while other work on the
            // agent took more cores, so the slowdown is contention rather than repository work. Otherwise,
            // only the dominant repository's inner binlog can show whether its intrinsic work changed.
            return Ps.Eq(resourceVerdict, "contention") ? "resource-contention" : "inner-binlog";
        }

        return "root-binlog-review";
    }

    static List<object?> GetVarianceSignals(List<JsonMap> builds)
    {
        var runsByJob = new Dictionary<string, List<(JsonMap Build, JsonMap Job)>>(StringComparer.OrdinalIgnoreCase);
        foreach (var build in SortByFinishTime(builds, descending: false))
        {
            foreach (var job in Ps.Maps(build.Get("jobs")))
            {
                if (!IsPassing(job))
                {
                    continue;
                }

                var jobName = Ps.Str(job.Get("jobName"));
                if (!runsByJob.TryGetValue(jobName, out var jobRuns))
                {
                    runsByJob[jobName] = jobRuns = [];
                }
                jobRuns.Add((build, job));
            }
        }

        var signals = new List<JsonMap>();
        foreach (var (jobName, runs) in runsByJob)
        {
            for (var index = 12; index < runs.Count; index++)
            {
                var (build, job) = runs[index];
                var baseline = runs.GetRange(Math.Max(0, index - 28), Math.Min(28, index)).Select(run => run.Job).ToList();
                var durations = baseline.Select(baselineJob => Ps.Double(baselineJob.Get("durationMinutes"))).ToList();
                var median = Ps.Median(durations);
                var robustSigma = 1.4826 * Ps.Median(durations.Select(duration => Math.Abs(duration - median)));
                var isIosSimulator = Regex.IsMatch(jobName, "iOSSimulator", RegexOptions.IgnoreCase);
                var absoluteFloor = isIosSimulator ? 12.0 : 5.0;
                var relativeFloor = median * (isIosSimulator ? 0.20 : 0.10);
                var sigmaMultiplier = isIosSimulator ? 3.5 : 3.0;
                var threshold = Math.Max(absoluteFloor, Math.Max(relativeFloor, sigmaMultiplier * robustSigma));
                var impact = Ps.Double(job.Get("durationMinutes")) - median;
                if (impact <= threshold)
                {
                    continue;
                }

                var baselineBuildDurations = baseline
                    .Where(baselineJob => baselineJob.Get("buildMinutes") is not null)
                    .Select(baselineJob => Ps.Double(baselineJob.Get("buildMinutes")))
                    .ToList();
                double? baselineBuildMedian = baselineBuildDurations.Count == 0 ? null : Ps.Median(baselineBuildDurations);
                double? buildImpact = job.Get("buildMinutes") is null || baselineBuildMedian is null
                    ? null
                    : Ps.Double(job.Get("buildMinutes")) - baselineBuildMedian.Value;

                var followUps = runs.GetRange(index + 1, Math.Min(3, runs.Count - index - 1)).Select(run => run.Job).ToList();
                var persistence = GetSignalPersistence(followUps, median, threshold);
                var repoComparison = GetRepoComparison(job, baseline, buildImpact);

                signals.Add(new JsonMap
                {
                    ["buildId"] = (long)Ps.Int(build.Get("buildId")),
                    ["buildNumber"] = Ps.Str(build.Get("buildNumber")),
                    ["finishTime"] = Ps.Str(build.Get("finishTime")),
                    ["jobName"] = jobName,
                    ["agentName"] = job.Get("agentName"),
                    ["selectedMinutes"] = Ps.Round(Ps.Double(job.Get("durationMinutes")), 3),
                    ["baselineMinutes"] = Ps.Round(median, 3),
                    ["impactMinutes"] = Ps.Round(impact, 3),
                    ["thresholdMinutes"] = Ps.Round(threshold, 3),
                    ["robustSigmaMinutes"] = Ps.Round(robustSigma, 3),
                    ["baselineRunCount"] = (long)baseline.Count,
                    ["buildSelectedMinutes"] = job.Get("buildMinutes") is null ? null : Ps.Round(Ps.Double(job.Get("buildMinutes")), 3),
                    ["buildBaselineMinutes"] = baselineBuildMedian is null ? null : Ps.Round(baselineBuildMedian.Value, 3),
                    ["buildImpactMinutes"] = buildImpact is null ? null : Ps.Round(buildImpact.Value, 3),
                    ["iosSimulatorNoiseAdjusted"] = isIosSimulator,
                    ["persistence"] = persistence,
                    ["followUpImpactMinutes"] = followUps
                        .Select(followUp => (object?)Ps.Round(Ps.Double(followUp.Get("durationMinutes")) - median, 3))
                        .ToList(),
                    ["repoComparison"] = repoComparison,
                    ["analysisRecommendation"] = GetAnalysisRecommendation(
                        impact,
                        buildImpact,
                        persistence,
                        Ps.Str(repoComparison.Get("pattern")),
                        Ps.Str((repoComparison.Get("resourceEvidence") as JsonMap)?.Get("verdict"))),
                });
            }
        }

        return Ps.Sort(signals, (left, right) =>
            {
                var byFinish = Ps.CompareStrings(Ps.Str(left["finishTime"]), Ps.Str(right["finishTime"]));
                return byFinish != 0 ? byFinish : Ps.CompareStrings(Ps.Str(left["jobName"]), Ps.Str(right["jobName"]));
            })
            .Cast<object?>()
            .ToList();
    }

    // A job counts as removed from the pipeline when none of the most recent fully succeeded builds ran it.
    // Partial and failed builds are ignored because they can omit jobs.
    static List<string> GetRetiredJobNames(List<JsonMap> builds)
    {
        var recentSucceeded = SortByFinishTime(builds.Where(build => Ps.Eq(build.Get("result"), "succeeded")), descending: true)
            .Take(RetiredJobWindow)
            .ToList();
        if (recentSucceeded.Count < RetiredJobWindow)
        {
            return [];
        }

        var activeJobs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var build in recentSucceeded)
        {
            foreach (var job in Ps.Maps(build.Get("jobs")))
            {
                activeJobs.Add(Ps.Str(job.Get("jobName")));
            }
        }

        return Ps.SortUnique(
            builds
                .SelectMany(build => Ps.Maps(build.Get("jobs")))
                .Select(job => Ps.Str(job.Get("jobName")))
                .Where(name => !activeJobs.Contains(name)),
            Ps.CompareStrings);
    }

    async Task AddAgentNamesAsync(List<JsonMap> builds)
    {
        foreach (var build in builds)
        {
            var missing = Ps.Maps(build.Get("jobs")).Where(job => !job.ContainsKey("agentName")).ToList();
            if (missing.Count == 0)
            {
                continue;
            }

            var workers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                var timeline = await GetJsonAsync($"{apiRoot}/build/builds/{Ps.Str(build.Get("buildId"))}/timeline?api-version=7.1");
                foreach (var record in Ps.Maps(timeline.Get("records")))
                {
                    if (Ps.Eq(record.Get("type"), "Job") && Ps.Truthy(record.Get("workerName")))
                    {
                        workers[Ps.Str(record.Get("name"))] = Ps.Str(record.Get("workerName"));
                    }
                }
            }
            catch (Exception exception)
            {
                if (GetStatusCode(exception) != 404)
                {
                    Warn($"Unable to read agent names for build {Ps.Str(build.Get("buildId"))}: {exception.Message}");
                    continue;
                }
            }

            foreach (var job in missing)
            {
                job["agentName"] = workers.TryGetValue(Ps.Str(job.Get("jobName")), out var worker) ? worker : null;
            }
        }
    }

    async Task<string> GetArtifactFileAsync(string downloadUrl, string subPath, string outFile)
    {
        var url = Regex.Replace(downloadUrl, "format=zip", _ => $"format=file&subPath={Uri.EscapeDataString(subPath)}", RegexOptions.IgnoreCase);
        for (var attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                using var timeout = new CancellationTokenSource(DownloadTimeout);
                using var response = await downloadClient.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
                if (response.StatusCode == HttpStatusCode.NotFound)
                {
                    return "missing";
                }
                response.EnsureSuccessStatusCode();
                await using var source = await response.Content.ReadAsStreamAsync(timeout.Token);
                await using var target = new FileStream(outFile, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16, useAsync: true);
                var buffer = new byte[1 << 16];
                while (true)
                {
                    // An idle timeout: a large file may take longer than the timeout as long as data keeps flowing.
                    timeout.CancelAfter(DownloadTimeout);
                    var read = await source.ReadAsync(buffer, timeout.Token);
                    if (read == 0)
                    {
                        break;
                    }
                    await target.WriteAsync(buffer.AsMemory(0, read), timeout.Token);
                }
                return "downloaded";
            }
            catch (Exception)
            {
                await Task.Delay(TimeSpan.FromSeconds(2 * attempt));
            }
        }
        return "failed";
    }

    static bool NeedsInnerBinlogs(JsonMap job) =>
        job.Get("criticalPathInsights") is JsonMap insights && !insights.ContainsKey("innerBinlogs");

    static bool NeedsRepoTimeline(JsonMap job, bool wantsInner) =>
        IsPassing(job) && job.Get("buildMinutes") is not null && (
            !job.ContainsKey("repoTimeline") ||
            (job["repoTimeline"] is not null && (
                !job.ContainsKey("resourceUsage") ||
                (job["resourceUsage"] is not null && (
                    Ps.Int((job["resourceUsage"] as JsonMap)?.Get("schemaVersion")) < 5 ||
                    !job.ContainsKey("criticalPathInsights") ||
                    (wantsInner && NeedsInnerBinlogs(job)))))));

    // Records that the job's artifacts are permanently unavailable; a missing repoTimeline would be retried.
    static void MarkUnavailable(JsonMap job)
    {
        if (!job.ContainsKey("repoTimeline"))
        {
            job["repoTimeline"] = null;
        }
        job["resourceUsage"] = null;
        job["criticalPathInsights"] = null;
    }

    async Task<JsonMap> RunExtractorAsync(List<JsonMap> entries, string workDirectory)
    {
        var manifestPath = Path.Combine(workDirectory, "manifest.json");
        var outputPath = Path.Combine(workDirectory, "timelines.json");
        File.WriteAllText(manifestPath, Json.Serialize(entries, indented: true) + "\n", Utf8NoBom);
        File.Delete(outputPath);
        var startInfo = new ProcessStartInfo("dotnet") { UseShellExecute = false };
        foreach (var argument in new[] { "run", "--file", Path.Combine(toolsDirectory, "RepoTimeline.cs"), "--", manifestPath, outputPath })
        {
            startInfo.ArgumentList.Add(argument);
        }
        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("Unable to start dotnet.");
        await process.WaitForExitAsync();
        if (process.ExitCode != 0)
        {
            throw new InvalidOperationException($"RepoTimeline extraction failed with exit code {process.ExitCode}.");
        }

        return Json.ReadFile(outputPath) as JsonMap ?? new JsonMap();
    }

    static void TryDeleteFile(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    // Downloads only the root orchestration binlog and the resource monitor's resource-usage.jsonl from each
    // job's BuildLogs pipeline artifact. It extracts RepoBuild intervals, the RepositoryReference critical
    // path, per-repository resource usage and the underused critical-path windows. A job's repoTimeline,
    // resourceUsage or criticalPathInsights is set to null when the data is permanently unavailable; it
    // stays absent after transient failures so that a later run retries. Older resource schemas are
    // refreshed while their artifacts are still retained.
    //
    // For builds in innerBuildIds, it also downloads the critical-path repositories' own binlogs (about
    // 250 MB per job) to attribute the underused windows to tasks and to find the most expensive
    // critical-path tasks. They are processed a few jobs at a time and deleted afterwards.
    async Task AddRepoTimelinesAsync(List<JsonMap> builds, HashSet<string> targetBuildIds, HashSet<string> innerBuildIds)
    {
        var work = new List<TimelineWork>();
        var tempRoot = Path.Combine(Path.GetTempPath(), $"vmr-telemetry-{Guid.NewGuid():N}");
        foreach (var build in builds)
        {
            var buildId = Ps.Str(build.Get("buildId"));
            if (!targetBuildIds.Contains(buildId))
            {
                continue;
            }

            var wantsInner = innerBuildIds.Contains(buildId);
            var pending = Ps.Maps(build.Get("jobs")).Where(job => NeedsRepoTimeline(job, wantsInner)).ToList();
            if (pending.Count == 0)
            {
                continue;
            }

            List<JsonMap> artifacts;
            try
            {
                var response = await GetJsonAsync($"{apiRoot}/build/builds/{buildId}/artifacts?api-version=7.1");
                artifacts = Ps.Maps(response.Get("value")).ToList();
            }
            catch (Exception exception)
            {
                if (GetStatusCode(exception) == 404)
                {
                    pending.ForEach(MarkUnavailable);
                }
                else
                {
                    Warn($"Unable to list artifacts for build {buildId}: {exception.Message}");
                }
                continue;
            }

            foreach (var job in pending)
            {
                var jobName = Ps.Str(job.Get("jobName"));
                var pattern = $"^{Regex.Escape(jobName)}_BuildLogs_Attempt(\\d+)$";
                int Attempt(JsonMap artifact)
                {
                    var attempt = Regex.Match(Ps.Str(artifact.Get("name")), pattern).Groups[1].Value;
                    return attempt.Length == 0 ? 0 : int.Parse(attempt, CultureInfo.InvariantCulture);
                }
                var artifact = Ps.Sort(
                        artifacts.Where(candidate => Regex.IsMatch(Ps.Str(candidate.Get("name")), pattern, RegexOptions.IgnoreCase)),
                        (left, right) => -Attempt(left).CompareTo(Attempt(right)))
                    .FirstOrDefault();
                if (artifact is null)
                {
                    MarkUnavailable(job);
                    continue;
                }

                work.Add(new TimelineWork(
                    Key: $"{buildId}|{jobName}",
                    DownloadUrl: Ps.Str((artifact.Get("resource") as JsonMap)?.Get("downloadUrl")),
                    Path: Path.Combine(tempRoot, $"{buildId}-{work.Count}.binlog"),
                    ResourcePath: Path.Combine(tempRoot, $"{buildId}-{work.Count}.jsonl"),
                    Job: job,
                    Inner: wantsInner));
            }
        }

        if (work.Count == 0)
        {
            return;
        }

        Directory.CreateDirectory(tempRoot);
        try
        {
            for (var offset = 0; offset < work.Count; offset += ChunkSize)
            {
                var chunk = work.GetRange(offset, Math.Min(ChunkSize, work.Count - offset));
                Console.WriteLine($"Downloading root orchestration binlogs {offset + 1}-{offset + chunk.Count} of {work.Count}");
                var downloads = new ConcurrentDictionary<string, RootDownload>(StringComparer.OrdinalIgnoreCase);
                await Parallel.ForEachAsync(chunk, new ParallelOptions { MaxDegreeOfParallelism = DownloadParallelism }, async (item, _) =>
                {
                    var status = "missing";
                    var resourceStatus = "missing";
                    string? foundConfiguration = null;
                    foreach (var configuration in new[] { "Release", "Debug" })
                    {
                        status = await GetArtifactFileAsync(item.DownloadUrl, $"/artifacts/log/{configuration}/Build.binlog", item.Path);
                        if (status == "downloaded")
                        {
                            foundConfiguration = configuration;
                            resourceStatus = await GetArtifactFileAsync(item.DownloadUrl, $"/artifacts/log/{configuration}/resource-usage.jsonl", item.ResourcePath);
                        }
                        if (status != "missing")
                        {
                            break;
                        }
                    }
                    downloads[item.Key] = new RootDownload(status, resourceStatus, foundConfiguration);
                });

                var downloaded = chunk.Where(item => downloads[item.Key].Status == "downloaded").ToList();
                foreach (var item in chunk.Where(item => downloads[item.Key].Status == "missing"))
                {
                    MarkUnavailable(item.Job);
                }
                var failedCount = chunk.Count(item => downloads[item.Key].Status == "failed" || downloads[item.Key].ResourceStatus == "failed");
                if (failedCount > 0)
                {
                    Warn($"{failedCount} binlog or resource-usage downloads failed transiently; they will be retried next run.");
                }
                if (downloaded.Count == 0)
                {
                    continue;
                }

                Console.WriteLine($"Extracting repository timelines and resource usage from {downloaded.Count} binlogs");
                var timelines = await RunExtractorAsync(
                    downloaded.Select(item =>
                    {
                        var entry = new JsonMap { ["key"] = item.Key, ["path"] = item.Path };
                        if (downloads[item.Key].ResourceStatus == "downloaded")
                        {
                            entry["resourcePath"] = item.ResourcePath;
                        }
                        return entry;
                    }).ToList(),
                    tempRoot);

                var innerWork = new List<InnerWork>();
                foreach (var item in downloaded)
                {
                    var timeline = timelines.Get(item.Key) as JsonMap;
                    if (timeline is null || timeline.ContainsKey("error"))
                    {
                        var errorMessage = timeline is null ? "The extractor returned no result." : Ps.Str(timeline["error"]);
                        Warn($"Unable to extract repository timeline for {item.Key}: {errorMessage}");
                        item.Job.Remove("repoTimeline");
                        item.Job.Remove("resourceUsage");
                        item.Job.Remove("criticalPathInsights");
                        continue;
                    }

                    item.Job["repoTimeline"] = new JsonMap
                    {
                        ["wallMinutes"] = timeline.Get("wallMinutes"),
                        ["repos"] = Ps.Items(timeline.Get("repos"))
                            .Select(repo => (object?)new JsonMap
                            {
                                ["repository"] = (repo as JsonMap)?.Get("repository"),
                                ["startMinute"] = (repo as JsonMap)?.Get("startMinute"),
                                ["durationMinutes"] = (repo as JsonMap)?.Get("durationMinutes"),
                            })
                            .ToList(),
                        ["criticalPath"] = new List<object?>(Ps.Items(timeline.Get("criticalPath"))),
                    };
                    switch (downloads[item.Key].ResourceStatus)
                    {
                        case "downloaded":
                            if (timeline.ContainsKey("resourceUsageError"))
                            {
                                Warn($"Unable to analyze resource usage for {item.Key}: {Ps.Str(timeline["resourceUsageError"])}");
                            }
                            item.Job["resourceUsage"] = timeline.Get("resourceUsage");
                            // A job that already has inner-binlog insights keeps them; the root-only extraction
                            // would only drop the task attribution.
                            if (!(item.Job.Get("criticalPathInsights") is JsonMap existing && existing.ContainsKey("innerBinlogs")))
                            {
                                item.Job["criticalPathInsights"] = timeline.Get("criticalPathInsights");
                            }
                            break;
                        // Jobs built before the resource monitor was enabled have no resource-usage.jsonl.
                        case "missing":
                            item.Job["resourceUsage"] = null;
                            item.Job["criticalPathInsights"] = null;
                            break;
                    }

                    if (item.Inner && NeedsInnerBinlogs(item.Job))
                    {
                        var candidates = Ps.Items(timeline.Get("innerBinlogCandidates"));
                        if (candidates.Count == 0)
                        {
                            var insights = (JsonMap)item.Job["criticalPathInsights"]!;
                            insights["innerBinlogs"] = new List<object?>();
                            insights["expensiveTasks"] = new List<object?>();
                            continue;
                        }
                        var configuration = downloads[item.Key].Configuration;
                        innerWork.Add(new InnerWork(
                            item,
                            candidates.Select((candidate, index) =>
                            {
                                var repository = Ps.Str((candidate as JsonMap)?.Get("repository"));
                                var file = Ps.Str((candidate as JsonMap)?.Get("file"));
                                return new InnerFile(
                                    Repository: repository,
                                    File: file,
                                    SubPath: $"/artifacts/log/{configuration}/{repository}/{file.Replace('\\', '/')}",
                                    Path: Path.Combine(tempRoot, $"{Path.GetFileNameWithoutExtension(item.Path)}-inner-{index}.binlog"),
                                    DownloadUrl: item.DownloadUrl);
                            }).ToList()));
                    }
                }

                for (var innerOffset = 0; innerOffset < innerWork.Count; innerOffset += InnerChunkSize)
                {
                    var innerChunk = innerWork.GetRange(innerOffset, Math.Min(InnerChunkSize, innerWork.Count - innerOffset));
                    var files = innerChunk.SelectMany(innerItem => innerItem.Files).ToList();
                    Console.WriteLine($"Downloading {files.Count} critical-path repository binlogs for jobs {innerOffset + 1}-{innerOffset + innerChunk.Count} of {innerWork.Count}");
                    var fileStatus = new ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    await Parallel.ForEachAsync(files, new ParallelOptions { MaxDegreeOfParallelism = DownloadParallelism }, async (file, _) =>
                    {
                        fileStatus[file.Path] = await GetArtifactFileAsync(file.DownloadUrl, file.SubPath, file.Path);
                    });

                    var entries = new List<JsonMap>();
                    foreach (var innerItem in innerChunk)
                    {
                        if (innerItem.Files.Any(file => fileStatus[file.Path] == "failed"))
                        {
                            Warn($"Critical-path repository binlog downloads for {innerItem.Item.Key} failed transiently; they will be retried next run.");
                            continue;
                        }
                        entries.Add(new JsonMap
                        {
                            ["key"] = innerItem.Item.Key,
                            ["path"] = innerItem.Item.Path,
                            ["resourcePath"] = innerItem.Item.ResourcePath,
                            ["innerBinlogs"] = innerItem.Files
                                .Where(file => fileStatus[file.Path] == "downloaded")
                                .Select(file => (object?)new JsonMap
                                {
                                    ["repository"] = file.Repository,
                                    ["file"] = file.File,
                                    ["path"] = file.Path,
                                })
                                .ToList(),
                        });
                    }

                    if (entries.Count > 0)
                    {
                        Console.WriteLine($"Attributing underused critical-path windows for {entries.Count} jobs");
                        var insightResults = await RunExtractorAsync(entries, tempRoot);
                        foreach (var innerItem in innerChunk)
                        {
                            if (insightResults.Get(innerItem.Item.Key) is not JsonMap result || result.ContainsKey("error") ||
                                result.Get("criticalPathInsights") is not JsonMap insights)
                            {
                                continue;
                            }
                            foreach (var missing in innerItem.Files.Where(file => fileStatus[file.Path] == "missing"))
                            {
                                insights["innerBinlogs"] = new List<object?>(Ps.Items(insights.Get("innerBinlogs")))
                                {
                                    new JsonMap
                                    {
                                        ["repository"] = missing.Repository,
                                        ["file"] = missing.File,
                                        ["error"] = "Not found in the BuildLogs artifact.",
                                    },
                                };
                            }
                            innerItem.Item.Job["criticalPathInsights"] = insights;
                        }
                    }
                    foreach (var file in files)
                    {
                        TryDeleteFile(file.Path);
                    }
                }
                foreach (var file in Directory.EnumerateFiles(tempRoot))
                {
                    TryDeleteFile(file);
                }
            }
        }
        finally
        {
            try
            {
                Directory.Delete(tempRoot, recursive: true);
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }

    async Task<JsonMap> GetComparisonBuildAsync(int id, Dictionary<string, JsonMap> existingById, JsonMap? build = null)
    {
        if (existingById.TryGetValue(id.ToString(CultureInfo.InvariantCulture), out var existing))
        {
            return existing;
        }

        build ??= await GetDefinitionBuildAsync(id);
        Console.WriteLine($"Collecting build {id} ({Ps.Str(build.Get("buildNumber"))}, {Ps.Str(build.Get("reason"))} on {Ps.Str(build.Get("sourceBranch"))})");
        var record = (await GetBuildRecordAsync(build, anyResult: true))!;
        record["sourceBranch"] = Ps.Str(build.Get("sourceBranch"));
        if (GetTargetBranch(build) is { } targetBranch)
        {
            record["targetBranch"] = targetBranch;
        }
        // Comparisons only need the root binlogs; the inner binlogs would add about 250 MB per job.
        await AddRepoTimelinesAsync([record], [id.ToString(CultureInfo.InvariantCulture)], []);
        return record;
    }

    async Task<JsonMap> GetDefinitionBuildAsync(int id)
    {
        var build = await GetJsonAsync($"{apiRoot}/build/builds/{id}?api-version=7.1");
        AssertDefinition(build, id);
        AssertCompleted(build, id);
        return build;
    }

    // A PR build's queue parameters name its target branch.
    static string? GetTargetBranch(JsonMap build)
    {
        try
        {
            var targetBranch = (Json.Parse(Ps.Str(build.Get("parameters"))) as JsonMap)?.Get("system.pullRequest.targetBranch");
            return Ps.Truthy(targetBranch) ? Ps.Str(targetBranch) : null;
        }
        catch (System.Text.Json.JsonException)
        {
            return null;
        }
    }

    async Task CompareBuildsAsync()
    {
        var node = FindOnPath("node") ?? throw new InvalidOperationException("Comparison mode needs Node.js (node) on PATH to run comparison.js.");

        var buildId = options.BuildId;
        var selectedBuild = await GetDefinitionBuildAsync(buildId);
        // The selected build is compared with the history of the branch it ran on or targets.
        var branchRef = GetTargetBranch(selectedBuild) ?? Ps.Str(selectedBuild.Get("sourceBranch"));
        var branch = selectedBranch ?? pipeline.FindBranch(branchRef) ?? pipeline.DefaultBranch;
        var dataDirectory = branch.DataDirectory;
        Console.WriteLine($"Comparing with the {branch.Name} history in {dataDirectory}");
        var data = ReadExistingData(dataDirectory);
        var existingById = new Dictionary<string, JsonMap>(StringComparer.OrdinalIgnoreCase);
        foreach (var build in data.Builds)
        {
            existingById[Ps.Str(build.Get("buildId"))] = build;
        }

        var selected = await GetComparisonBuildAsync(buildId, existingById, selectedBuild);
        var baselineId = options.BaselineBuildId;
        if (baselineId == 0)
        {
            // The latest collected build that did not fail and finished before the compared one, or simply
            // the latest such build for a build that has not been collected.
            var selectedFinishTime = Ps.Str(selected.Get("finishTime"));
            var selectedIsCollected = existingById.ContainsKey(buildId.ToString(CultureInfo.InvariantCulture));
            var candidates = data.Builds.Where(build =>
                Ps.Int(build.Get("buildId")) != buildId &&
                !Ps.Eq(build.Get("result"), "failed") &&
                (string.Compare(Ps.Str(build.Get("finishTime")), selectedFinishTime, CultureInfo.InvariantCulture, CompareOptions.IgnoreCase) <= 0 ||
                    !selectedIsCollected));
            var baselineBuild = SortByFinishTime(candidates, descending: true).FirstOrDefault()
                ?? throw new InvalidOperationException($"No baseline build found in {dataDirectory}; pass --baseline-build-id.");
            baselineId = Ps.Int(baselineBuild.Get("buildId"));
        }
        var baseline = await GetComparisonBuildAsync(baselineId, existingById);

        Directory.CreateDirectory(outputDirectory);
        var selectedPath = Path.Combine(outputDirectory, $"build-{buildId}.json");
        var baselinePath = Path.Combine(outputDirectory, $"build-{baselineId}.json");
        File.WriteAllText(selectedPath, Json.Serialize(selected, indented: true, Environment.NewLine) + Environment.NewLine, Utf8NoBom);
        File.WriteAllText(baselinePath, Json.Serialize(baseline, indented: true, Environment.NewLine) + Environment.NewLine, Utf8NoBom);
        var markdownPath = Path.Combine(outputDirectory, $"comparison-{buildId}-vs-{baselineId}.md");
        var jsonPath = Path.Combine(outputDirectory, $"comparison-{buildId}-vs-{baselineId}.json");

        var startInfo = new ProcessStartInfo(node) { UseShellExecute = false };
        foreach (var argument in new[]
        {
            Path.Combine(repoRoot, "site", "comparison.js"),
            "--data", dataDirectory,
            "--selected", selectedPath,
            "--baseline", baselinePath,
            "--markdown", markdownPath,
            "--json", jsonPath,
        })
        {
            startInfo.ArgumentList.Add(argument);
        }
        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("Unable to start node.");
        await process.WaitForExitAsync();
        if (process.ExitCode != 0)
        {
            throw new InvalidOperationException($"comparison.js failed with exit code {process.ExitCode}.");
        }

        Console.WriteLine(File.ReadAllText(markdownPath));
        Console.WriteLine($"Wrote {markdownPath} and {jsonPath}");
    }

    static string? FindOnPath(string command)
    {
        var extensions = OperatingSystem.IsWindows()
            ? (Environment.GetEnvironmentVariable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").Split(';', StringSplitOptions.RemoveEmptyEntries)
            : [""];
        foreach (var directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            foreach (var extension in extensions)
            {
                var candidate = Path.Combine(directory.Trim('"'), command + extension);
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }
        }
        return null;
    }
}
