using System.Net.Http;
using System.Text.Json;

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

    public async Task<string> PostJsonAsync(string path, string json)
    {
        using var content = new StringContent(json, System.Text.Encoding.UTF8, "application/json");
        using var resp = await _http.PostAsync(path, content);
        return await EnsureBodyAsync(resp);
    }

    private static async Task<string> EnsureBodyAsync(HttpResponseMessage resp)
    {
        var body = await resp.Content.ReadAsStringAsync();
        if (resp.IsSuccessStatusCode)
        {
            return body;
        }
        // FastAPI MoslabError shape: {"error": {"code": ..., "message": ...}}
        string msg = body;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("error", out var err))
            {
                var code = err.TryGetProperty("code", out var c) ? c.GetString() : null;
                var message = err.TryGetProperty("message", out var m) ? m.GetString() : null;
                msg = $"{code}: {message}";
            }
        }
        catch
        {
            // keep raw body
        }
        throw new HttpRequestException($"HTTP {(int)resp.StatusCode} — {msg}");
    }
}
