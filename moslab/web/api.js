/* Minimal REST helper with unified error unwrapping. */

export async function apiGet(path, params = {}) {
  const url = new URL(path, location.origin);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) url.searchParams.set(k, v);
  });
  const res = await fetch(url, { headers: { accept: "application/json" } });
  return unwrap(res);
}

export async function apiPost(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return unwrap(res);
}

export async function apiUpload(path, file) {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(path, { method: "POST", body: form });
  return unwrap(res);
}

export async function apiSend(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return unwrap(res);
}

/** Native file/folder picker dialog (server-side; the server and the browser
 * share one machine, so this is the user's own dialog). Returns the picked
 * full path, or null on cancel. The caller disables its trigger button while
 * the dialog is open (the request blocks until the dialog closes). */
export async function pickPath(kind = "file") {
  const r = await apiPost("/api/fs/pick", { kind });
  return r.path ?? null;
}

async function unwrap(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = data?.error ?? {};
    const e = new Error(err.message || `HTTP ${res.status}`);
    e.code = err.code || "http_error";
    e.detail = err.detail || {};
    throw e;
  }
  return data;
}
