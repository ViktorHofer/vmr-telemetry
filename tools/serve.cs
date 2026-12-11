#!/usr/bin/env dotnet
#:sdk Microsoft.NET.Sdk.Web
#:property PublishAot=false

// Serves the dashboard locally with the layout of the published site: the files in site/ at the root,
// next to the pipeline registry (pipelines.json) and the data directory of each registered branch.
//
// Usage: dotnet tools/serve.cs [--registry <pipelines.json>] [--port <port>]
// A private repository that includes this one as a submodule passes its own registry.

using System.Text.Json;
using Microsoft.Extensions.FileProviders;

var repoRoot = Path.GetDirectoryName((string)AppContext.GetData("EntryPointFileDirectoryPath")!)!;
var registryPath = Path.Combine(repoRoot, "pipelines.json");
var port = 8080;
for (var index = 0; index < args.Length; index++)
{
    var value = index + 1 < args.Length ? args[index + 1] : null;
    switch (args[index])
    {
        case "--registry" when value is not null:
            registryPath = Path.GetFullPath(value);
            index++;
            break;
        case "--port" when int.TryParse(value, out port):
            index++;
            break;
        default:
            Console.Error.WriteLine("Usage: dotnet tools/serve.cs [--registry <pipelines.json>] [--port <port>]");
            return 2;
    }
}

if (!File.Exists(registryPath))
{
    Console.Error.WriteLine($"Pipeline registry {registryPath} does not exist.");
    return 1;
}

var registryDirectory = Path.GetDirectoryName(registryPath)!;
var dataDirectories = new List<(string RequestPath, string Directory)>();
using (var registry = JsonDocument.Parse(File.ReadAllText(registryPath)))
{
    foreach (var pipeline in registry.RootElement.GetProperty("pipelines").EnumerateArray())
    {
        var pipelineId = pipeline.TryGetProperty("id", out var id) ? id.GetString() : "?";
        if (!pipeline.TryGetProperty("branches", out var branches) || branches.ValueKind != JsonValueKind.Array)
        {
            Console.Error.WriteLine($"Pipeline {pipelineId} has no branches.");
            return 1;
        }

        foreach (var branch in branches.EnumerateArray())
        {
            var dataPath = branch.GetProperty("dataPath").GetString()!.Replace('\\', '/').Trim('/');
            // The dashboard resolves dataPath relative to pipelines.json, so it must stay below the registry.
            if (Path.IsPathRooted(dataPath) || dataPath.Split('/').Contains(".."))
            {
                Console.Error.WriteLine($"Pipeline {pipelineId} branch {branch.GetProperty("name").GetString()} has dataPath '{dataPath}' outside the registry directory.");
                return 1;
            }

            var directory = Path.Combine(registryDirectory, dataPath);
            if (Directory.Exists(directory))
            {
                dataDirectories.Add(("/" + dataPath, directory));
            }
            else
            {
                Console.Error.WriteLine($"Warning: data directory {directory} does not exist.");
            }
        }
    }
}

var siteDirectory = Path.Combine(repoRoot, "site");
var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions
{
    ContentRootPath = siteDirectory,
    WebRootPath = siteDirectory,
});
builder.WebHost.UseUrls($"http://localhost:{port}");
builder.Logging.SetMinimumLevel(LogLevel.Warning);
var app = builder.Build();

// Revalidate every request so that refreshed data and edited site files show up on reload.
static void NoCache(Microsoft.AspNetCore.StaticFiles.StaticFileResponseContext context) =>
    context.Context.Response.Headers.CacheControl = "no-cache";

app.MapGet("/pipelines.json", () => TypedResults.PhysicalFile(registryPath, "application/json"));
foreach (var (requestPath, directory) in dataDirectories)
{
    app.UseStaticFiles(new StaticFileOptions
    {
        FileProvider = new PhysicalFileProvider(directory),
        RequestPath = requestPath,
        OnPrepareResponse = NoCache,
    });
}
app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions { OnPrepareResponse = NoCache });

Console.WriteLine($"Serving {siteDirectory} with {registryPath} at http://localhost:{port}/ (Ctrl+C to stop)");
await app.RunAsync();
return 0;
