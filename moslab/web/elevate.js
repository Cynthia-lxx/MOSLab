/* elevate — admin-needed markers and the UAC restart entry.
 *
 * Features that open physical-drive or volume handles (diskio storage health,
 * fsbench boot/extents, fswatch USN) are limited without an admin token. This
 * module renders the marker chip on those sections and owns the restart flow:
 * POST /api/system/elevate asks Windows for elevation (UAC prompt), the server
 * exits and an elevated replacement binds the same port after the handshake;
 * the page polls /api/system/info until the admin instance answers, then
 * reloads. A declined UAC prompt maps to a neutral inline status.
 */
import { apiGet, apiPost } from "./api.js";
import { t as translate } from "./i18n.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

let adminCache = null;

export async function isAdmin() {
  if (adminCache === null) {
    try {
      adminCache = !!(await apiGet("/api/system/info")).admin;
    } catch {
      adminCache = false;
    }
  }
  return adminCache;
}

/* marker chip for sections whose feature needs the admin token */
export function adminTag() {
  return `<span class="ev-tag" title="${esc(translate("该功能需要管理员令牌"))}">${esc(translate("管理员"))}</span>`;
}

/* restart entry (button + status line); pages place it inside a .ev-box */
export function restartEntry() {
  return `<button type="button" class="as-btn ev-restart">${esc(translate("以管理员重启"))}</button>` +
    `<span class="ev-status"></span>`;
}

const ERR_TEXT = {
  elevation_declined: "未确认提权",
  elevation_failed: "提权启动失败",
};

export function wireRestart(root) {
  const btn = root.querySelector(".ev-restart");
  const status = root.querySelector(".ev-status");
  if (!btn || btn.dataset.evWired) return;   // one listener per entry
  btn.dataset.evWired = "1";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    status.textContent = "";
    try {
      const r = await apiPost("/api/system/elevate", {});
      if (r.admin) {
        status.textContent = translate("已是管理员实例");
        btn.disabled = false;
        return;
      }
      status.textContent = translate("正在等待管理员实例");
      const ok = await pollAdmin(90);
      if (ok) {
        location.reload();
      } else {
        status.textContent = translate("管理员实例未就绪");
        btn.disabled = false;
      }
    } catch (e) {
      status.textContent = translate(ERR_TEXT[e?.code] || "重启未完成");
      btn.disabled = false;
    }
  });
}

async function pollAdmin(attempts) {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const info = await apiGet("/api/system/info");
      if (info.admin) return true;
    } catch {
      /* the old instance is leaving; keep polling */
    }
  }
  return false;
}

/* Explicit inline status under the sidebar controls: elevate outcomes land here
   as visible text, never only in the chip tooltip. */
function adminStatus(text) {
  const el = document.getElementById("admin-status");
  if (!el) return;
  if (text) {
    el.textContent = text;
    el.hidden = false;
    el.style.animation = "none";
    void el.offsetWidth;          // restart the entrance animation on each update
    el.style.animation = "";
  } else {
    el.textContent = "";
    el.hidden = true;
  }
}

/* Global entry in the sidebar footer: the 管理员 chip, visible while this is
   a non-admin instance. Click = UAC restart; the outcome (waiting / error /
   timeout) lands in the inline status line; confirmed restart reloads the
   page into the elevated instance. Hidden when already admin. */
export async function initAdminButton() {
  const btn = document.getElementById("admin-btn");
  if (!btn) return;
  if (await isAdmin()) return;
  const syncLabel = () => {
    btn.textContent = translate("管理员");
    if (!btn.disabled) btn.title = translate("以管理员重启");
  };
  syncLabel();
  document.addEventListener("ui-i18n-change", syncLabel);
  btn.hidden = false;
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.title = translate("正在等待管理员实例");
    adminStatus(translate("正在等待管理员实例"));
    try {
      const r = await apiPost("/api/system/elevate", {});
      if (r.admin) {
        btn.title = translate("已是管理员实例");
        adminStatus(translate("已是管理员实例"));
        btn.disabled = false;
        return;
      }
      const ok = await pollAdmin(90);
      if (ok) {
        location.reload();
      } else {
        btn.title = translate("管理员实例未就绪");
        adminStatus(translate("管理员实例未就绪"));
        btn.disabled = false;
      }
    } catch (e) {
      const text = translate(ERR_TEXT[e?.code] || "重启未完成");
      btn.title = text;
      adminStatus(text);
      btn.disabled = false;
    }
  });
}
