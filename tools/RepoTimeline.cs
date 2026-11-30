#:package MSBuild.StructuredLogger@2.3.71
#:property PublishAot=false

// Extracts VMR repository build intervals and the dependency-constrained critical path
// from root orchestration binlogs (artifacts/log/<Configuration>/Build.binlog).
//
// Usage: dotnet run tools/RepoTimeline.cs -- <manifest.json> <output.json>
// The manifest is a JSON array of { "key": "...", "path": "..." } entries. The output is a JSON
// object keyed by manifest key containing either a timeline or an error message.

using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Build.Logging.StructuredLogger;

if (args.Length != 2)
{
    Console.Error.WriteLine("Usage: RepoTimeline <manifest.json> <output.json>");
    return 2;
}

var manifest = JsonNode.Parse(File.ReadAllText(args[0]))!.AsArray()
    .Select(entry => (Key: (string)entry!["key"]!, Path: (string)entry["path"]!))
    .ToList();
var analyzed = new System.Collections.Concurrent.ConcurrentDictionary<string, JsonObject>();
Parallel.ForEach(
    manifest,
    new ParallelOptions { MaxDegreeOfParallelism = Math.Max(1, Environment.ProcessorCount / 2) },
    entry =>
    {
        try
        {
            analyzed[entry.Key] = Analyze(entry.Path);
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

static JsonObject Analyze(string binlogPath)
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

    return new JsonObject
    {
        ["wallMinutes"] = Minutes(last.Value.End - origin),
        ["repos"] = repos,
        ["criticalPath"] = new JsonArray(criticalPath.Select(name => (JsonNode)JsonValue.Create(name)!).ToArray()),
    };
}

static bool IsRepoProject(string? projectFile) =>
    projectFile != null &&
    projectFile.Replace('\\', '/').Contains("/repo-projects/", StringComparison.OrdinalIgnoreCase);

static double Minutes(TimeSpan value) => Math.Round(value.TotalMinutes, 3);
