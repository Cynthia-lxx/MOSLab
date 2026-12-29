using System.Net.Http;
using System.Text;
using System.Text.Json;
using MosLab.Gui.Helpers;

namespace MosLab.Gui.Services;

/// <summary>Loopback client for the existing MOSLab FastAPI backend (contract read-only).</summary>
public sealed class MosLabApi
{
    public static MosLabApi Instance { get; } = new();

    // MVP: fixed port; the WinUI client never owns the backend process yet.
    private readonly HttpClient _http;

    private MosLabApi()
    {
        _http = new HttpClient { BaseAddress = new Uri("http://127.0.0.1:9108/") };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("MOSLab-Gui-MVP/0.1");
    }

    public async Task<string> GetStringAsync(string path)
    {
        using var resp = await _http.GetAsync(path);
        return await EnsureBodyAsync(resp);
    }

    /// <summary>JSON GET with read progress (web/progress.js apiGetProgress):
    /// reports loaded/total through the progress callback (total 0 when unknown),
    /// throws MoslabError with the backend error code for kind-map resolution.</summary>
    public async Task<JsonDocument> GetJsonWithProgressAsync(string path, IProgress<double>? progress = null)
    {
        using var resp = await _http.GetAsync(path, HttpCompletionOption.ResponseHeadersRead);
        if (!resp.IsSuccessStatusCode)
        {
            var errBody = await resp.Content.ReadAsStringAsync();
            throw ParseError(errBody, resp.StatusCode);
        }
        var total = resp.Content.Headers.ContentLength ?? 0;
        using var stream = await resp.Content.ReadAsStreamAsync();
        using var ms = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while ((read = await stream.ReadAsync(buffer)) > 0)
        {
            await ms.WriteAsync(buffer.AsMemory(0, read));
            progress?.Report(total > 0 ? ms.Length / total : 0);
        }
        progress?.Report(1);
        return JsonDocument.Parse(Encoding.UTF8.GetString(ms.ToArray()));
    }

    public async Task<string> PostJsonAsync(string path, string json)
    {
        using var content = new StringContent(json, Encoding.UTF8, "application/json");
        using var resp = await _http.PostAsync(path, content);
        return await EnsureBodyAsync(resp);
    }

    public async Task<string> DeleteAsync(string path)
    {
        using var resp = await _http.DeleteAsync(path);
        return await EnsureBodyAsync(resp);
    }

    private static async Task<string> EnsureBodyAsync(HttpResponseMessage resp)
    {
        var body = await resp.Content.ReadAsStringAsync();
        if (resp.IsSuccessStatusCode)
        {
            return body;
        }
        throw ParseError(body, resp.StatusCode);
    }

    /// <summary>FastAPI MoslabError shape: {"error": {"code": ..., "message": ...}}.</summary>
    private static MoslabError ParseError(string body, System.Net.HttpStatusCode status)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("error", out var err))
            {
                var code = err.TryGetProperty("code", out var c) ? c.GetString() ?? "http_error" : "http_error";
                var message = err.TryGetProperty("message", out var m) ? m.GetString() ?? body : body;
                return new MoslabError(code, message);
            }
        }
        catch
        {
            // keep raw body
        }
        return new MoslabError("http_error", $"HTTP {(int)status} — {body}");
    }
}
