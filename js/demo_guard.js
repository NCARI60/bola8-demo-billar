(function (global) {
  "use strict";

  const DEMO_KEY = "bola8_demo_quota_v1";
  const MAX_ACTIONS = 10;
  const MAX_MINUTES = 15;
  const MAX_TABLES_ALLOWED = 3;
  const VENDOR_RESET_CODE = "RESET-DEMO-2026";

  function loadQuota() {
    try {
      const raw = localStorage.getItem(DEMO_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.usedActions === "number") return parsed;
      }
    } catch (_e) {}
    const init = {
      usedActions: 0,
      startedAt: Date.now(),
      locked: false,
      lockReason: ""
    };
    saveQuota(init);
    return init;
  }

  function saveQuota(q) {
    try {
      localStorage.setItem(DEMO_KEY, JSON.stringify(q));
    } catch (_e) {}
  }

  function getRemainingMinutes(q) {
    const elapsedMin = (Date.now() - q.startedAt) / 60000;
    return Math.max(0, Math.ceil(MAX_MINUTES - elapsedMin));
  }

  function checkAndLock(q) {
    if (q.locked) return true;
    if (q.usedActions >= MAX_ACTIONS) {
      q.locked = true;
      q.lockReason = `Has alcanzado el límite de ${MAX_ACTIONS} operaciones de prueba de la versión Demo.`;
      saveQuota(q);
      return true;
    }
    if ((Date.now() - q.startedAt) >= MAX_MINUTES * 60000) {
      q.locked = true;
      q.lockReason = `Ha finalizado el tiempo límite de ${MAX_MINUTES} minutos de la sesión Demo.`;
      saveQuota(q);
      return true;
    }
    return false;
  }

  function renderDemoBanner(q) {
    let banner = document.getElementById("demoTopBanner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "demoTopBanner";
      banner.style.cssText =
        "position:fixed;bottom:10px;left:50%;transform:translateX(-50%);z-index:9990;" +
        "background:rgba(15,23,42,0.95);border:1px solid #f59e0b;color:#fef3c7;" +
        "padding:7px 16px;border-radius:999px;font-size:0.8rem;font-weight:600;" +
        "box-shadow:0 8px 24px rgba(0,0,0,0.5);display:flex;align-items:center;gap:10px;";
      document.body.appendChild(banner);
    }
    const remActions = Math.max(0, MAX_ACTIONS - q.usedActions);
    const remMin = getRemainingMinutes(q);
    banner.innerHTML =
      `<span>🧪 MODO DEMO LIMITADO</span>` +
      `<span>· Pruebas restantes: <strong style="color:#10b981">${remActions}/${MAX_ACTIONS}</strong></span>` +
      `<span>· Tiempo: <strong>${remMin} min</strong></span>` +
      `<span>· Máx. ${MAX_TABLES_ALLOWED} mesas</span>`;
  }

  function showLockOverlay(reason) {
    let ov = document.getElementById("demoLockOverlay");
    if (!ov) {
      ov = document.createElement("div");
      ov.id = "demoLockOverlay";
      ov.style.cssText =
        "position:fixed;inset:0;z-index:99999;background:rgba(2,6,23,0.94);" +
        "display:flex;align-items:center;justify-content:center;padding:20px;";
      ov.innerHTML = `
        <div style="background:#0f172a;border:2px solid #ef4444;border-radius:16px;max-width:460px;width:100%;padding:28px;text-align:center;color:#f8fafc;box-shadow:0 20px 50px rgba(0,0,0,0.7);">
          <div style="font-size:3rem;margin-bottom:10px;">🔒</div>
          <h2 style="margin:0 0 10px;color:#f87171;">Versión Demo Bloqueada</h2>
          <p id="demoLockReasonText" style="color:#cbd5e1;font-size:0.92rem;line-height:1.5;margin-bottom:18px;"></p>
          <div style="background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.35);border-radius:10px;padding:12px;margin-bottom:16px;font-size:0.84rem;color:#a7f3d0;">
            Adquiere la <strong>Versión Completa BOLA 8 PRO</strong> para desbloquear mesas ilimitadas, respaldo en la nube, exportación CSV, grabación CCTV y servidor Multi-Caja Wi-Fi + Android TV APK.
          </div>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <input type="password" id="demoVendorResetInput" placeholder="Código de vendedor para reiniciar" style="background:#1e293b;border:1px solid #334155;color:#fff;padding:8px 12px;border-radius:8px;font-size:0.82rem;" />
            <button type="button" id="btnDemoVendorReset" style="background:#f59e0b;color:#111827;border:none;padding:8px 14px;border-radius:8px;font-weight:700;cursor:pointer;">Reiniciar Demo</button>
          </div>
        </div>
      `;
      document.body.appendChild(ov);
      document.getElementById("btnDemoVendorReset").addEventListener("click", () => {
        const code = (document.getElementById("demoVendorResetInput").value || "").trim();
        if (code === VENDOR_RESET_CODE) {
          localStorage.removeItem(DEMO_KEY);
          window.location.reload();
        } else {
          alert("Código de reinicio incorrecto.");
        }
      });
    }
    document.getElementById("demoLockReasonText").textContent = reason || "Período de prueba finalizado.";
  }

  function blockFeature(msg) {
    const el = document.createElement("div");
    el.className = "toast danger";
    el.textContent = "🔒 Demo Limitada: " + msg;
    const tc = document.getElementById("toastContainer");
    if (tc) {
      tc.appendChild(el);
      setTimeout(() => el.remove(), 3500);
    } else {
      alert("🔒 Demo Limitada: " + msg);
    }
  }

  function applyDemoRestrictions() {
    // Bloquear botones exclusivos de la versión completa
    const disabledIds = [
      "btnExportCashCsv",
      "btnExportInvCsv",
      "btnExportAuditReport",
      "btnAddTableFromView",
      "btnAdminAddTable",
      "btnNewUser",
      "btnRemoteCloudConnect",
      "btnCloudPush",
      "btnCloudPull",
      "btnExportBackup"
    ];
    disabledIds.forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopImmediatePropagation();
          blockFeature("Esta función está disponible solo en la versión completa.");
        }, true);
        btn.title = "Disponible solo en la versión completa";
      }
    });

    // Limitar mesas operables a las primeras 3 en el DOM
    const observer = new MutationObserver(() => {
      const cards = document.querySelectorAll("#tablesGrid .billiard-card");
      cards.forEach((card, idx) => {
        if (idx >= MAX_TABLES_ALLOWED && !card.dataset.demoLocked) {
          card.dataset.demoLocked = "1";
          card.style.opacity = "0.52";
          card.querySelectorAll("button").forEach((b) => {
            b.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopImmediatePropagation();
              blockFeature(`La demo solo permite operar las primeras ${MAX_TABLES_ALLOWED} mesas.`);
            }, true);
          });
          const badge = card.querySelector(".badge");
          if (badge) badge.textContent = "🔒 SOLO PRO";
        }
      });

      // Bloquear grabación CCTV en demo
      document.querySelectorAll("[data-cam-rec]").forEach((b) => {
        if (!b.dataset.demoBound) {
          b.dataset.demoBound = "1";
          b.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            blockFeature("La grabación de video CCTV .webm es exclusiva de la versión completa.");
          }, true);
        }
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // Contabilizar acciones clave de prueba (abrir/cobrar mesa, venta POS, nueva reserva)
    document.addEventListener("click", (e) => {
      const target = e.target.closest("button");
      if (!target) return;
      const q = loadQuota();
      if (checkAndLock(q)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        showLockOverlay(q.lockReason);
        return;
      }

      const isCountedAction =
        target.id === "btnCompletePosSale" ||
        target.matches('[data-table-act="open"]') ||
        target.matches('[data-table-act="close"]') ||
        target.id === "btnNewReservation";

      if (isCountedAction) {
        q.usedActions += 1;
        saveQuota(q);
        renderDemoBanner(q);
        if (checkAndLock(q)) {
          setTimeout(() => showLockOverlay(q.lockReason), 400);
        }
      }
    }, true);
  }

  window.addEventListener("DOMContentLoaded", () => {
    const q = loadQuota();
    renderDemoBanner(q);
    if (checkAndLock(q)) {
      showLockOverlay(q.lockReason);
      return;
    }
    applyDemoRestrictions();
    setInterval(() => {
      const cur = loadQuota();
      renderDemoBanner(cur);
      if (checkAndLock(cur)) {
        showLockOverlay(cur.lockReason);
      }
    }, 5000);
  });
})(window);
