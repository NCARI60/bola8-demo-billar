(function (global) {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const VIEW_META = {
    dashboard: { title: "Panel General", sub: "Resumen operativo del salón en tiempo real" },
    tables: { title: "Control de Mesas", sub: "Cronómetros, consumos y cobro de mesas de billar" },
    reception: { title: "Recepción y Reservas", sub: "Agenda, lista de espera y clientes frecuentes" },
    pos: { title: "Caja y Ventas POS", sub: "Punto de venta, movimientos y arqueo de turno" },
    inventory: { title: "Control de Inventarios", sub: "Stock de bar, accesorios y kardex de movimientos" },
    cameras: { title: "Cámaras CCTV y Auditoría", sub: "Monitoreo en vivo por mesa, evidencias y detección de discrepancias" },
    admin: { title: "Administración", sub: "Configuración del salón, usuarios, tarifas y respaldos" }
  };

  const STATUS_LABELS = {
    available: "Disponible",
    occupied: "Ocupada",
    paused: "Pausada",
    reserved: "Reservada",
    maintenance: "Mantenimiento"
  };

  let currentUser = null;
  let currentView = "dashboard";
  let tableFilter = "all";
  let tableZoneFilter = "all";
  let camLayout = "grid";
  let posCart = []; // [{ productId, name, price, qty }]
  let lastPrintedTxId = null;
  let loginFailCount = 0;
  let loginLockedUntil = 0;
  const alertedPrepaidSessions = new Set();
  const alertedReservationIds = new Set();

  function applyClubBranding() {
    if (!AppStore.state || !AppStore.state.settings) return;
    const cfg = AppStore.state.settings;
    const logo = cfg.clubLogoDataUrl || "";
    const applyImg = (imgId, badgeId) => {
      const img = document.getElementById(imgId);
      const badge = document.getElementById(badgeId);
      if (img) {
        if (logo) {
          img.src = logo;
          img.classList.remove("hidden");
        } else {
          img.removeAttribute("src");
          img.classList.add("hidden");
        }
      }
      if (badge) badge.classList.toggle("hidden", Boolean(logo));
    };
    applyImg("loginClubLogo", "loginDefaultBadge");
    applyImg("sidebarClubLogo", "sidebarDefaultBadge");
    const prev = document.getElementById("cfgLogoPreview");
    if (prev) {
      if (logo) {
        prev.src = logo;
        prev.classList.remove("hidden");
      } else {
        prev.removeAttribute("src");
        prev.classList.add("hidden");
      }
    }
    const ln = document.getElementById("loginClubName");
    if (ln) ln.textContent = cfg.clubName || "BOLA 8 CLUB & BILLAR";
    const sn = document.getElementById("sidebarClubName");
    if (sn) sn.textContent = cfg.clubName || "BOLA 8 PRO";
  }

  function updateLanStatusUI() {
    const pill = $("#lanStatusPill");
    const txt = $("#lanStatusText");
    if (!pill || !txt) return;
    const on = typeof LanSync !== "undefined" && LanSync.enabled;
    pill.classList.toggle("ok", on);
    txt.textContent = on ? "LAN Multi-Caja ON" : "Solo Local";
  }

  // ---------- SOUND ENGINE (WEB AUDIO API V2.0) ----------
  const SoundEngine = {
    ctx: null,
    getCtx() {
      if (!this.ctx && (window.AudioContext || window.webkitAudioContext)) {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC();
      }
      if (this.ctx && this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    },
    isEnabled() {
      return !AppStore.state || !AppStore.state.settings || AppStore.state.settings.soundEnabled !== false;
    },
    beep(freq, durMs, type, delayMs) {
      if (!this.isEnabled()) return;
      const ctx = this.getCtx();
      if (!ctx) return;
      try {
        const start = ctx.currentTime + (delayMs || 0) / 1000;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type || "sine";
        osc.frequency.setValueAtTime(freq || 660, start);
        gain.gain.setValueAtTime(0.12, start);
        gain.gain.exponentialRampToValueAtTime(0.001, start + (durMs || 160) / 1000);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + (durMs || 160) / 1000);
      } catch (_e) {}
    },
    playAlert(kind) {
      if (kind === "prepaid") {
        this.beep(880, 180, "triangle", 0);
        this.beep(660, 180, "triangle", 200);
        this.beep(880, 240, "triangle", 400);
      } else if (kind === "cctv") {
        this.beep(520, 220, "sawtooth", 0);
        this.beep(420, 260, "sawtooth", 240);
      } else if (kind === "order") {
        this.beep(784, 130, "sine", 0);
        this.beep(1046, 200, "sine", 140);
      } else {
        this.beep(720, 110, "sine", 0);
      }
    }
  };

  function saveSessionState() {
    try {
      if (currentUser) sessionStorage.setItem("bola8_v2_user_id", currentUser.id);
      else sessionStorage.removeItem("bola8_v2_user_id");
      sessionStorage.setItem("bola8_v2_pos_cart", JSON.stringify(posCart || []));
    } catch (_e) {}
  }

  function updateSoundToggleUI() {
    const btn = $("#btnSoundToggle");
    if (!btn) return;
    const on = SoundEngine.isEnabled();
    btn.textContent = on ? "🔊 Sonido ON" : "🔇 Silencio";
  }

  function updateTableOrdersBadge() {
    const badge = $("#btnTableOrdersBadge");
    const cntEl = $("#tableOrdersCount");
    if (!badge || !cntEl || !AppStore.state) return;
    const pending = (AppStore.state.tableOrders || []).filter((o) => o.status === "pending");
    cntEl.textContent = String(pending.length);
    badge.classList.toggle("hidden", pending.length === 0 || !hasRole(["admin", "cajero"]));
  }

  // ---------- INIT ----------
  function init() {
    AppStore.load();
    global.onStorageQuotaError = () => {
      toast("⚠️ Memoria local llena (5MB). Exporta respaldo o limpia evidencias antiguas.", "danger");
    };

    const urlParams = new URLSearchParams(window.location.search);
    const syncParam = urlParams.get("sync");
    if (syncParam && syncParam.startsWith("http")) {
      AppStore.state.settings.appsScriptUrl = syncParam.trim();
      AppStore.saveRawOnly();
    }

    populateLoginUsers();
    bindStaticEvents();
    startClockAndTimers();
    CameraEngine.startLoop();

    // Restaurar carrito y sesión tras recarga (F5)
    try {
      const savedCart = sessionStorage.getItem("bola8_v2_pos_cart");
      if (savedCart) posCart = JSON.parse(savedCart);
      const savedUid = sessionStorage.getItem("bola8_v2_user_id");
      if (savedUid) {
        const u = AppStore.state.users.find((x) => x.id === savedUid && x.active);
        if (u) loginAs(u, true);
      }
    } catch (_e) {}

    // Sincronización multi-pestaña en vivo (V3.0)
    const syncFromOtherTab = () => {
      const prevPending = (AppStore.state.tableOrders || []).filter((o) => o.status === "pending").length;
      AppStore.load();
      applyClubBranding();
      const newPending = (AppStore.state.tableOrders || []).filter((o) => o.status === "pending").length;
      if (newPending > prevPending && currentUser && hasRole(["admin", "cajero"])) {
        SoundEngine.playAlert("order");
        toast("🛎️ Nuevo pedido recibido desde TV / QR de mesa", "warn");
      }
      if (currentUser) {
        updateTableOrdersBadge();
        renderCurrentView();
      }
    };
    window.addEventListener("storage", syncFromOtherTab);
    if (typeof BroadcastChannel !== "undefined") {
      try {
        const ch = new BroadcastChannel("bola8_v3_sync");
        ch.onmessage = syncFromOtherTab;
      } catch (_e) {}
    }

    if (typeof LanSync !== "undefined") {
      let devId = sessionStorage.getItem("bola8_dev_id");
      if (!devId) {
        devId = AppStore.uid("dev");
        sessionStorage.setItem("bola8_dev_id", devId);
      }
      const ua = navigator.userAgent || "";
      const devKind = /ipad|tablet|android(?!.*mobile)/i.test(ua) ? "tablet" : (/mobile/i.test(ua) ? "mobile" : "pc");
      const registerSelf = () => {
        LanSync.registerDevice({
          clientId: devId,
          kind: devKind,
          name: (currentUser ? currentUser.name : "Terminal") + ` (${devKind.toUpperCase()})`,
          tableId: ""
        });
      };
      LanSync.init(() => {
        applyClubBranding();
        populateLoginUsers();
        if (currentUser) {
          updateTableOrdersBadge();
          renderCurrentView();
        }
        updateLanStatusUI();
      }).then(() => {
        updateLanStatusUI();
        if (LanSync.enabled) {
          registerSelf();
          setInterval(registerSelf, 15000);
        }
      });
    }

    applyClubBranding();
    updateSoundToggleUI();
    updateLanStatusUI();
    CloudSync.onStatusChange(updateSyncStatusUI);
    updateSyncStatusUI(CloudSync.getStatus());

    if (AppStore.state.settings.appsScriptUrl && navigator.onLine) {
      CloudSync.pullFromCloud().then((res) => {
        if (res && res.ok && !res.empty) {
          populateLoginUsers();
          if (currentUser) {
            applyRolePermissions();
            renderAll();
          }
          toast("Datos sincronizados automáticamente desde Google Sheets");
        }
      });
    }
  }

  function toast(msg, kind) {
    const el = document.createElement("div");
    el.className = "toast" + (kind ? " " + kind : "");
    el.textContent = msg;
    $("#toastContainer").appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function hasRole(allowedRoles) {
    if (!currentUser) return false;
    if (!allowedRoles || allowedRoles.length === 0) return true;
    return allowedRoles.includes(currentUser.role);
  }

  function requireOpenShiftForCash() {
    const shift = AppStore.getActiveShift(currentUser ? currentUser.id : null);
    if (!shift) {
      toast("Debes abrir un turno de caja antes de registrar cobros.", "warn");
      openShiftModal();
      return null;
    }
    return shift;
  }

  // ---------- AUTH / LOGIN ----------
  function populateLoginUsers() {
    const sel = $("#loginUser");
    sel.innerHTML = "";
    AppStore.state.users
      .filter((u) => u.active)
      .forEach((u) => {
        const opt = document.createElement("option");
        opt.value = u.username;
        opt.textContent = `${u.name} (${u.role.toUpperCase()})`;
        sel.appendChild(opt);
      });
    $("#loginClubName").textContent = AppStore.state.settings.clubName;
  }

  function handleLoginSubmit(e) {
    e.preventDefault();
    const now = Date.now();
    if (now < loginLockedUntil) {
      const sec = Math.ceil((loginLockedUntil - now) / 1000);
      $("#loginError").textContent = `Demasiados intentos fallidos. Espera ${sec}s.`;
      $("#loginError").classList.remove("hidden");
      return;
    }
    const username = $("#loginUser").value;
    const pin = $("#loginPin").value.trim();
    const user = AppStore.state.users.find((u) => u.username === username && u.active);
    const ok = user && (typeof verifyPin === "function" ? verifyPin(user, pin) : user.pin === pin);
    if (!ok) {
      loginFailCount++;
      if (loginFailCount >= 5) {
        loginLockedUntil = now + 30000;
        loginFailCount = 0;
      }
      $("#loginError").textContent = "Usuario o PIN incorrecto.";
      $("#loginError").classList.remove("hidden");
      return;
    }
    loginFailCount = 0;
    // Migrar PIN antiguo a hash seguro automáticamente
    if (typeof hashPin === "function" && !String(user.pin || "").startsWith("h3:")) {
      user.pin = hashPin(pin);
      AppStore.saveRawOnly();
    }
    $("#loginError").classList.add("hidden");
    loginAs(user);
  }

  function lockScreen() {
    currentUser = null;
    try { sessionStorage.removeItem("bola8_v2_user_id"); } catch (_e) {}
    $("#appShell").classList.add("hidden");
    $("#loginScreen").classList.remove("hidden");
    populateLoginUsers();
    toast("Pantalla bloqueada. Tu turno y carrito siguen intactos.");
  }

  function loginAs(user, isRestore) {
    currentUser = user;
    saveSessionState();
    $("#loginScreen").classList.add("hidden");
    $("#appShell").classList.remove("hidden");
    $("#loginPin").value = "";

    if (!isRestore) {
      AppStore.addAudit({
        type: "AUTH",
        userId: user.id,
        userName: user.name,
        message: `Inicio de sesión (${user.role.toUpperCase()})`
      });
    }

    applyRolePermissions();
    updateTableOrdersBadge();
    updateSoundToggleUI();
    switchView("dashboard");
    renderAll();

    // Si es cajero y no hay turno abierto, ofrecer apertura inmediata
    if (!isRestore && user.role === "cajero" && !AppStore.getActiveShift(user.id)) {
      toast("No hay caja abierta. Registra el fondo inicial de tu turno.", "warn");
      openShiftModal();
    } else if (!isRestore) {
      toast(`Bienvenido, ${user.name}`);
    }
  }

  function logout() {
    if (currentUser) {
      AppStore.addAudit({
        type: "AUTH",
        userId: currentUser.id,
        userName: currentUser.name,
        message: "Cierre de sesión / cambio de usuario"
      });
    }
    currentUser = null;
    posCart = [];
    saveSessionState();
    $("#appShell").classList.add("hidden");
    $("#loginScreen").classList.remove("hidden");
    populateLoginUsers();
  }

  function applyRolePermissions() {
    $("#sidebarClubName").textContent = AppStore.state.settings.clubName;
    $("#sidebarRoleBadge").textContent = currentUser.role.toUpperCase();
    $("#currentUserName").textContent = currentUser.name;
    $("#currentUserAvatar").textContent = currentUser.name.slice(0, 1).toUpperCase();

    $$("[data-roles]").forEach((el) => {
      const roles = el.getAttribute("data-roles").split(",");
      el.classList.toggle("hidden", !roles.includes(currentUser.role));
    });
  }

  // ---------- NAVIGATION ----------
  function switchView(viewId) {
    const navBtn = $(`.nav-item[data-view="${viewId}"]`);
    if (navBtn) {
      const rolesAttr = navBtn.getAttribute("data-roles");
      if (rolesAttr && !hasRole(rolesAttr.split(","))) {
        toast("Acceso restringido: función exclusiva de Administrador.", "danger");
        viewId = "dashboard";
      }
    }
    currentView = viewId;
    $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === viewId));
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + viewId));
    const meta = VIEW_META[viewId] || VIEW_META.dashboard;
    $("#viewTitle").textContent = meta.title;
    $("#viewSubtitle").textContent = meta.sub;
    $("#sidebar").classList.remove("open");
    window.scrollTo(0, 0);
    renderCurrentView();
  }

  function renderCurrentView() {
    updateTopBadges();
    if (currentView === "dashboard") renderDashboard();
    else if (currentView === "tables") renderTables();
    else if (currentView === "reception") renderReception();
    else if (currentView === "pos") renderPOS();
    else if (currentView === "inventory") renderInventory();
    else if (currentView === "cameras") renderCameras();
    else if (currentView === "admin") renderAdmin();
  }

  function renderAll() {
    updateTopBadges();
    renderDashboard();
    renderTables();
    renderReception();
    renderPOS();
    renderInventory();
    renderCameras();
    renderAdmin();
  }

  function updateTopBadges() {
    const occupiedCount = AppStore.state.tables.filter((t) => t.status === "occupied" || t.status === "paused").length;
    $("#badgeTablesActive").textContent = occupiedCount;
    $("#badgeWaitlist").textContent = AppStore.state.waitlist.length;

    const lowCount = AppStore.state.inventory.filter((p) => p.stock <= p.minStock).length;
    const lowBadge = $("#badgeLowStock");
    lowBadge.textContent = lowCount;
    lowBadge.classList.toggle("hidden", lowCount === 0);

    const camAlerts = AppStore.state.cameras.filter((c) => c.unauthorizedActivity).length;
    const camBadge = $("#badgeCamAlerts");
    camBadge.textContent = camAlerts;
    camBadge.classList.toggle("hidden", camAlerts === 0);

    const shift = AppStore.getActiveShift();
    const pill = $("#cashStatusPill");
    pill.classList.toggle("open", Boolean(shift));
    $("#cashStatusText").textContent = shift
      ? `Caja Abierta (${shift.userName.split(" ")[0]})`
      : "Caja Cerrada";
    $("#currentUserShift").textContent = shift ? "Turno caja abierto" : "Sin turno abierto";
  }

  // ---------- LIVE CLOCK & TABLE TIMERS ----------
  function startClockAndTimers() {
    setInterval(() => {
      $("#liveClockText").textContent = new Date().toLocaleTimeString("es-ES");
      if (!currentUser) return;

      const now = Date.now();
      // Verificar vencimiento de tiempo prepagado en todas las mesas activas
      AppStore.state.tables.forEach((t) => {
        if ((t.status === "occupied" || t.status === "paused") && t.session) {
          const calc = AppStore.calculateTableCharge(t, now);
          const isExpired = t.session.mode === "prepaid" && t.session.limitMinutes > 0 && (calc.elapsedMs >= t.session.limitMinutes * 60000);
          if (isExpired && !alertedPrepaidSessions.has(t.session.id)) {
            alertedPrepaidSessions.add(t.session.id);
            SoundEngine.playAlert("prepaid");
            toast(`⏰ Tiempo prepagado vencido en ${t.name} (${t.session.clientName})`, "danger");
            if (currentView === "tables") renderTables();
          }
          if (currentView === "tables") {
            const clockEl = document.getElementById("timerClock_" + t.id);
            const amtEl = document.getElementById("timerAmt_" + t.id);
            if (clockEl && amtEl) {
              clockEl.textContent = AppStore.formatDuration(calc.elapsedMs);
              amtEl.textContent = AppStore.formatMoney(calc.subtotal);
            }
          }
        }
      });

      // Aviso de reservas próximas (<= 10 min)
      const todayStr = new Date(now).toISOString().slice(0, 10);
      (AppStore.state.reservations || []).forEach((r) => {
        if (r.status === "pending" && r.date === todayStr && r.time && !alertedReservationIds.has(r.id)) {
          const [hh, mm] = r.time.split(":").map((x) => parseInt(x || "0", 10));
          const resDate = new Date();
          resDate.setHours(hh, mm, 0, 0);
          const diffMin = (resDate.getTime() - now) / 60000;
          if (diffMin <= 10 && diffMin >= -15) {
            alertedReservationIds.add(r.id);
            SoundEngine.playAlert("order");
            toast(`📅 Reserva próxima: ${r.clientName} a las ${r.time}`, "warn");
          }
        }
      });

      if (currentView === "cameras") {
        AppStore.state.cameras.forEach((c) => {
          const hudTime = document.getElementById("camTime_" + c.id);
          if (hudTime) hudTime.textContent = new Date().toLocaleTimeString("es-ES");
        });
      }
    }, 1000);
  }

  // ---------- DASHBOARD ----------
  function renderDashboard() {
    const s = AppStore.state;
    const isAdmin = hasRole(["admin"]);
    const activeShift = AppStore.getActiveShift();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const todayTx = s.transactions.filter((tx) => tx.createdAt >= todayStart.getTime());
    const todaySales = todayTx
      .filter((tx) => tx.type === "table_sale" || tx.type === "pos_sale")
      .reduce((acc, tx) => acc + Number(tx.amount), 0);

    const occupied = s.tables.filter((t) => t.status === "occupied").length;
    const totalPlayable = s.tables.filter((t) => t.status !== "maintenance").length;
    const runningEstimate = s.tables
      .filter((t) => t.status === "occupied" || t.status === "paused")
      .reduce((acc, t) => acc + AppStore.calculateTableCharge(t).subtotal, 0);

    const lowStock = s.inventory.filter((p) => p.stock <= p.minStock);
    const camAlerts = s.cameras.filter((c) => c.unauthorizedActivity);

    if (isAdmin) {
      $("#dashboardKpis").innerHTML = `
        <div class="kpi-card">
          <span class="kpi-label">Ventas del Día (Cobradas)</span>
          <strong class="kpi-value">${AppStore.formatMoney(todaySales)}</strong>
          <span class="kpi-sub">${todayTx.length} operaciones hoy</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Mesas Ocupadas</span>
          <strong class="kpi-value">${occupied} / ${totalPlayable}</strong>
          <span class="kpi-sub">Consumo vivo estimado: ${AppStore.formatMoney(runningEstimate)}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Reservas y Espera</span>
          <strong class="kpi-value">${s.reservations.filter((r) => r.status === "pending").length} / ${s.waitlist.length}</strong>
          <span class="kpi-sub">${activeShift ? "Turno de " + AppStore.escHtml(activeShift.userName) : "Caja cerrada"}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Alertas Stock / Cámaras</span>
          <strong class="kpi-value">${lowStock.length + camAlerts.length}</strong>
          <span class="kpi-sub ${camAlerts.length ? "danger" : (lowStock.length ? "warn" : "")}">
            ${camAlerts.length} alertas CCTV · ${lowStock.length} stock bajo
          </span>
        </div>
      `;
    } else if (currentUser && currentUser.role === "cajero") {
      const shiftTxs = activeShift ? s.transactions.filter((tx) => tx.shiftId === activeShift.id && (tx.type === "table_sale" || tx.type === "pos_sale")) : [];
      const shiftTotal = shiftTxs.reduce((acc, tx) => acc + Number(tx.amount), 0);
      $("#dashboardKpis").innerHTML = `
        <div class="kpi-card">
          <span class="kpi-label">Mesas Ocupadas</span>
          <strong class="kpi-value">${occupied} / ${totalPlayable}</strong>
          <span class="kpi-sub">Consumo activo en mesas: ${AppStore.formatMoney(runningEstimate)}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Tu Turno de Caja</span>
          <strong class="kpi-value">${activeShift ? AppStore.formatMoney(shiftTotal) : "Cerrada"}</strong>
          <span class="kpi-sub">${activeShift ? shiftTxs.length + " ventas en tu turno" : "Abre turno para cobrar"}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Reservas y Lista de Espera</span>
          <strong class="kpi-value">${s.reservations.filter((r) => r.status === "pending").length} / ${s.waitlist.length}</strong>
          <span class="kpi-sub">Pendientes de atención</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Avisos de Reposición</span>
          <strong class="kpi-value">${lowStock.length}</strong>
          <span class="kpi-sub ${lowStock.length ? "warn" : ""}">${lowStock.length} productos por reponer</span>
        </div>
      `;
    } else {
      $("#dashboardKpis").innerHTML = `
        <div class="kpi-card">
          <span class="kpi-label">Mesas Ocupadas</span>
          <strong class="kpi-value">${occupied} / ${totalPlayable}</strong>
          <span class="kpi-sub">${totalPlayable - occupied} disponibles ahora</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Reservas Pendientes</span>
          <strong class="kpi-value">${s.reservations.filter((r) => r.status === "pending").length}</strong>
          <span class="kpi-sub">Revisa la agenda en Recepción</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Clientes en Espera</span>
          <strong class="kpi-value">${s.waitlist.length}</strong>
          <span class="kpi-sub">Cola de asignación</span>
        </div>
      `;
    }

    $("#dashTablesSummary").innerHTML = s.tables.map((t) => {
      const calc = (t.status === "occupied" || t.status === "paused") ? AppStore.calculateTableCharge(t) : null;
      return `
        <div class="dash-table-mini ${t.status}" data-jump-table="${t.id}">
          <strong style="font-size:0.84rem;display:block">${AppStore.escHtml(t.name.split(" - ")[0])}</strong>
          <span class="badge ${t.status}" style="margin:4px 0">${STATUS_LABELS[t.status]}</span>
          <div style="font-size:0.78rem;color:var(--text-muted)">
            ${calc ? AppStore.formatMoney(calc.subtotal) : AppStore.formatMoney(t.ratePerHour) + "/h"}
          </div>
        </div>
      `;
    }).join("");

    $$("[data-jump-table]").forEach((el) => {
      el.addEventListener("click", () => switchView("tables"));
    });

    // Draw revenue & top products charts on canvas (admin only)
    if (isAdmin) {
      drawDashboardChart(todayTx);
      drawTopProductsChart();

      const alertItems = [];
      camAlerts.forEach((c) => {
        alertItems.push(`<div class="feed-item alert"><div><strong>⚠ Discrepancia CCTV (${AppStore.escHtml(c.name)})</strong><div style="color:var(--text-muted);font-size:0.78rem">Actividad detectada en mesa sin cobro activo</div></div><button class="btn btn-xs btn-danger" onclick="window._appJump('cameras')">Auditar</button></div>`);
      });
      lowStock.forEach((p) => {
        alertItems.push(`<div class="feed-item warn"><div><strong>📦 Stock bajo: ${AppStore.escHtml(p.name)}</strong><div style="color:var(--text-muted);font-size:0.78rem">Quedan ${p.stock} ${AppStore.escHtml(p.unit)} (mín. ${p.minStock})</div></div><button class="btn btn-xs btn-ghost" onclick="window._appJump('inventory')">Reponer</button></div>`);
      });
      $("#dashAlertsList").innerHTML = alertItems.length ? alertItems.join("") : `<div class="muted-text">Sin alertas críticas en este momento.</div>`;

      $("#dashActivityList").innerHTML = s.auditLogs.slice(0, 8).map((a) => `
        <div class="feed-item info">
          <div>
            <strong>[${AppStore.escHtml(a.type)}] ${AppStore.escHtml(a.message)}</strong>
            <div style="color:var(--text-muted);font-size:0.75rem">${AppStore.escHtml(a.userName)} · ${AppStore.formatTime(a.createdAt)}</div>
          </div>
        </div>
      `).join("");
    }
  }

  function drawDashboardChart(todayTx) {
    const canvas = $("#dashRevenueChart");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const tableRev = todayTx.filter((t) => t.type === "table_sale").reduce((a, b) => a + b.amount, 0);
    const posRev = todayTx.filter((t) => t.type === "pos_sale").reduce((a, b) => a + b.amount, 0);
    const inRev = todayTx.filter((t) => t.type === "cash_in").reduce((a, b) => a + b.amount, 0);
    const outRev = todayTx.filter((t) => t.type === "cash_out").reduce((a, b) => a + b.amount, 0);

    const bars = [
      { label: "Mesas", value: tableRev, color: "#10b981" },
      { label: "Bar / POS", value: posRev, color: "#3b82f6" },
      { label: "Ingresos", value: inRev, color: "#f59e0b" },
      { label: "Egresos", value: outRev, color: "#ef4444" }
    ];

    const maxVal = Math.max(10, ...bars.map((b) => b.value));
    const chartH = h - 52;
    const barW = 68;
    const gap = 36;
    const startX = 36;

    ctx.strokeStyle = "#273244";
    ctx.beginPath();
    ctx.moveTo(20, chartH + 14);
    ctx.lineTo(w - 20, chartH + 14);
    ctx.stroke();

    bars.forEach((b, i) => {
      const x = startX + i * (barW + gap);
      const bh = Math.round((b.value / maxVal) * (chartH - 22));
      const y = chartH + 14 - bh;
      ctx.fillStyle = b.color;
      ctx.fillRect(x, y, barW, bh);

      ctx.fillStyle = "#eef2f7";
      ctx.font = "bold 12px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(AppStore.formatMoney(b.value), x + barW / 2, y - 6);

      ctx.fillStyle = "#93a1b5";
      ctx.font = "12px Segoe UI, sans-serif";
      ctx.fillText(b.label, x + barW / 2, chartH + 34);
    });
  }

  function drawTopProductsChart() {
    const canvas = $("#dashTopProductsChart");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Calcular movimientos de salida/venta por producto (Kardex + transacciones)
    const movedMap = {};
    (AppStore.state.kardex || []).forEach((k) => {
      if (k.qty < 0 && (k.type === "Venta POS" || k.type === "Salida Mesa" || k.type === "Salida Mesa (TV)")) {
        movedMap[k.productId] = (movedMap[k.productId] || 0) + Math.abs(Number(k.qty || 0));
      }
    });
    if (Object.keys(movedMap).length === 0) {
      (AppStore.state.transactions || []).forEach((tx) => {
        (tx.items || []).forEach((it) => {
          if (it.productId) {
            movedMap[it.productId] = (movedMap[it.productId] || 0) + Number(it.qty || 0);
          }
        });
      });
    }

    const ranked = AppStore.state.inventory
      .map((p) => ({
        id: p.id,
        name: p.name,
        moved: movedMap[p.id] || 0,
        stock: Number(p.stock || 0),
        minStock: Number(p.minStock || 5)
      }))
      .sort((a, b) => b.moved - a.moved || a.stock - b.stock)
      .slice(0, 6);

    if (!ranked.length || ranked.every((r) => r.moved === 0)) {
      ctx.fillStyle = "#93a1b5";
      ctx.font = "13px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Aún no hay movimientos de ventas/consumos suficientes para proyectar abastecimiento.", w / 2, h / 2);
      return;
    }

    const maxMoved = Math.max(5, ...ranked.map((r) => r.moved));
    const leftPad = 210;
    const rightPad = 140;
    const barAreaW = w - leftPad - rightPad;
    const rowH = 30;
    const topPad = 18;

    ranked.forEach((item, idx) => {
      const y = topPad + idx * (rowH + 6);
      const bw = Math.max(6, Math.round((item.moved / maxMoved) * barAreaW));
      const low = item.stock <= item.minStock;

      ctx.fillStyle = "#e2e8f0";
      ctx.font = "12px Segoe UI, sans-serif";
      ctx.textAlign = "right";
      const shortName = item.name.length > 26 ? item.name.slice(0, 24) + "…" : item.name;
      ctx.fillText(shortName, leftPad - 12, y + 18);

      ctx.fillStyle = "rgba(30, 41, 59, 0.7)";
      ctx.fillRect(leftPad, y + 4, barAreaW, 20);

      ctx.fillStyle = low ? "#ef4444" : "#3b82f6";
      ctx.fillRect(leftPad, y + 4, bw, 20);

      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 11px Segoe UI, sans-serif";
      ctx.textAlign = "left";
      const statusTxt = low ? ` · ⚠️ Stock ${item.stock} (Reponer)` : ` · Stock ${item.stock}`;
      ctx.fillText(`${item.moved} mov.${statusTxt}`, leftPad + bw + 8, y + 18);
    });
  }

  // ---------- CONTROL DE MESAS ----------
  function renderTables() {
    const zoneSel = $("#tableZoneFilter");
    if (zoneSel) {
      const zones = Array.from(new Set(AppStore.state.tables.map((t) => t.zone || "Salón Principal")));
      const prevZ = tableZoneFilter;
      zoneSel.innerHTML = `<option value="all">Todas las Zonas</option>` +
        zones.map((z) => `<option value="${AppStore.escHtml(z)}">${AppStore.escHtml(z)}</option>`).join("");
      zoneSel.value = zones.includes(prevZ) ? prevZ : "all";
      tableZoneFilter = zoneSel.value;
    }

    const grid = $("#tablesGrid");
    const list = AppStore.state.tables.filter((t) =>
      (tableFilter === "all" || t.status === tableFilter) &&
      (tableZoneFilter === "all" || (t.zone || "Salón Principal") === tableZoneFilter)
    );

    grid.innerHTML = list.map((t) => {
      const calc = (t.status === "occupied" || t.status === "paused") ? AppStore.calculateTableCharge(t) : null;
      const s = t.session;
      const typeLabel = t.type === "carambola" ? "Carambola 3 Bandas" : (t.type === "snooker" ? "Snooker" : "Pool Bola 8/9");
      const itemsCount = s && s.items ? s.items.reduce((acc, i) => acc + i.qty, 0) : 0;

      const isAdmin = hasRole(["admin"]);
      let actionsHtml = "";
      if (t.status === "available" || t.status === "reserved") {
        actionsHtml = `
          <button class="btn btn-primary full" data-table-act="open" data-id="${t.id}">▶ Abrir Mesa</button>
          <button class="btn btn-ghost" data-table-act="tv" data-id="${t.id}">📺 TV Mesa</button>
          ${isAdmin
            ? `<button class="btn btn-ghost" data-table-act="cam" data-id="${t.id}">📹 Ver Cámara</button>`
            : `<button class="btn btn-ghost" data-table-act="maint" data-id="${t.id}">🔧 Mantenimiento</button>`}
          ${isAdmin ? `<button class="btn btn-ghost full" data-table-act="maint" data-id="${t.id}">🔧 Mantenimiento</button>` : ""}
        `;
      } else if (t.status === "occupied") {
        actionsHtml = `
          ${hasRole(["admin", "cajero"]) ? `<button class="btn btn-secondary" data-table-act="consume" data-id="${t.id}">🍺 + Consumo (${itemsCount})</button>` : ""}
          <button class="btn btn-warning" data-table-act="pause" data-id="${t.id}">⏸ Pausar</button>
          ${hasRole(["admin", "cajero"]) ? `<button class="btn btn-ghost" data-table-act="move" data-id="${t.id}">⇄ Cambiar Mesa</button>` : ""}
          <button class="btn btn-ghost" data-table-act="tv" data-id="${t.id}">📺 TV Mesa</button>
          ${hasRole(["admin", "cajero"]) ? `<button class="btn btn-primary full" data-table-act="close" data-id="${t.id}">💵 Cobrar y Cerrar</button>` : ""}
        `;
      } else if (t.status === "paused") {
        actionsHtml = `
          <button class="btn btn-secondary" data-table-act="resume" data-id="${t.id}">▶ Reanudar</button>
          ${hasRole(["admin", "cajero"]) ? `<button class="btn btn-ghost" data-table-act="move" data-id="${t.id}">⇄ Cambiar Mesa</button>` : ""}
          ${hasRole(["admin", "cajero"]) ? `<button class="btn btn-primary" data-table-act="close" data-id="${t.id}">💵 Cobrar y Cerrar</button>` : ""}
          <button class="btn btn-ghost ${isAdmin ? "" : "full"}" data-table-act="tv" data-id="${t.id}">📺 TV Mesa</button>
          ${isAdmin ? `<button class="btn btn-ghost" data-table-act="cam" data-id="${t.id}">📹 Auditar Cámara</button>` : ""}
        `;
      } else if (t.status === "maintenance") {
        actionsHtml = `
          ${hasRole(["admin", "cajero"]) ? `<button class="btn btn-primary full" data-table-act="enable" data-id="${t.id}">✓ Habilitar Mesa</button>` : ""}
        `;
      }

      const isPrepaidExpired = s && s.mode === "prepaid" && s.limitMinutes > 0 && calc && (calc.elapsedMs >= s.limitMinutes * 60000);

      return `
        <article class="billiard-card ${t.status} ${t.type} ${isPrepaidExpired ? "prepaid-expired" : ""}">
          <div class="table-felt-header">
            <div class="table-title-block">
              <h4>${AppStore.escHtml(t.name)}${isPrepaidExpired ? `<span class="badge-expired">⏰ TIEMPO VENCIDO</span>` : ""}</h4>
              <span>${typeLabel} · ${AppStore.formatMoney(t.ratePerHour)}/hora <span class="zone-pill">${AppStore.escHtml(t.zone || "Salón Principal")}</span></span>
            </div>
            <span class="badge ${t.status}">${STATUS_LABELS[t.status]}</span>
          </div>
          <div class="table-body">
            ${calc ? `
              <div class="table-timer-box">
                <div>
                  <div style="font-size:0.72rem;color:var(--text-muted)">Tiempo activo</div>
                  <div class="timer-clock" id="timerClock_${t.id}">${AppStore.formatDuration(calc.elapsedMs)}</div>
                </div>
                <div class="timer-amount">
                  <strong id="timerAmt_${t.id}">${AppStore.formatMoney(calc.subtotal)}</strong>
                  <small>Mesa ${AppStore.formatMoney(calc.timeCharge)} + Bar ${AppStore.formatMoney(calc.itemsCharge)}</small>
                </div>
              </div>
              <div class="table-meta-list">
                <span>Cliente: <strong>${AppStore.escHtml(s.clientName)}</strong></span>
                <span>Modalidad: <strong>${s.mode === "prepaid" ? `Límite ${s.limitMinutes} min` : "Tiempo Libre"}</strong></span>
                <span>TV Asignado: <strong>${AppStore.escHtml((t.tvConfig && t.tvConfig.tvName) || "TV")} (${AppStore.escHtml((t.tvConfig && t.tvConfig.layout) || "split-left")})</strong></span>
              </div>
            ` : `
              <div class="table-meta-list">
                <span>TV Asignado: <strong>${AppStore.escHtml((t.tvConfig && t.tvConfig.tvName) || "TV")}</strong></span>
                ${hasRole(["admin"]) ? `<span>Cámara vinculada: <strong>${AppStore.escHtml(t.cameraId.toUpperCase())}</strong></span>` : ""}
                <span>Estado actual: <strong>${STATUS_LABELS[t.status]}</strong></span>
              </div>
            `}
            <div class="table-actions">${actionsHtml}</div>
          </div>
        </article>
      `;
    }).join("");

    $$("[data-table-act]").forEach((btn) => {
      btn.addEventListener("click", () => handleTableAction(btn.dataset.tableAct, btn.dataset.id));
    });
  }

  function handleTableAction(act, tableId) {
    const table = AppStore.state.tables.find((t) => t.id === tableId);
    if (!table) return;

    if (act === "open") return openTableModal(table);
    if (act === "consume") {
      if (!hasRole(["admin", "cajero"])) return toast("Solo Cajero o Administrador pueden cargar consumos.", "warn");
      return openAddTableConsumeModal(table);
    }
    if (act === "pause") {
      table.status = "paused";
      table.session.pauseStartedAt = Date.now();
      if (typeof LanSync !== "undefined") LanSync.triggerRelay(table.relayOffUrl);
      AppStore.addAudit({ type: "TABLE", tableId: table.id, cameraId: table.cameraId, userId: currentUser.id, userName: currentUser.name, message: `Pausa en ${table.name}` });
      toast(`${table.name} pausada`);
      renderCurrentView();
      return;
    }
    if (act === "resume") {
      if (table.session && table.session.pauseStartedAt) {
        table.session.pausedAccumMs = (table.session.pausedAccumMs || 0) + (Date.now() - table.session.pauseStartedAt);
        table.session.pauseStartedAt = null;
      }
      table.status = "occupied";
      if (typeof LanSync !== "undefined") LanSync.triggerRelay(table.relayOnUrl);
      AppStore.addAudit({ type: "TABLE", tableId: table.id, cameraId: table.cameraId, userId: currentUser.id, userName: currentUser.name, message: `Reanudación de ${table.name}` });
      toast(`${table.name} reanudada`);
      renderCurrentView();
      return;
    }
    if (act === "move") {
      if (!hasRole(["admin", "cajero"])) return toast("Solo Cajero o Administrador pueden trasladar mesas.", "warn");
      return openMoveTableModal(table);
    }
    if (act === "close") return openCloseTableModal(table);
    if (act === "maint") {
      if (!hasRole(["admin", "cajero"])) return toast("Sin permisos para cambiar mantenimiento.", "warn");
      table.status = "maintenance";
      AppStore.addAudit({ type: "TABLE", tableId: table.id, userId: currentUser.id, userName: currentUser.name, message: `${table.name} puesta en mantenimiento` });
      renderCurrentView();
      return;
    }
    if (act === "enable") {
      if (!hasRole(["admin", "cajero"])) return toast("Sin permisos para habilitar mesa.", "warn");
      table.status = "available";
      AppStore.addAudit({ type: "TABLE", tableId: table.id, userId: currentUser.id, userName: currentUser.name, message: `${table.name} habilitada` });
      renderCurrentView();
      return;
    }
    if (act === "tv") return openTableTvModal(table);
    if (act === "cam") {
      if (!hasRole(["admin"])) {
        toast("Solo el Administrador puede acceder a cámaras de auditoría.", "danger");
        return;
      }
      switchView("cameras");
      return;
    }
  }

  function openTableModal(preselectedTable) {
    const freeTables = AppStore.state.tables.filter((t) => t.status === "available" || t.status === "reserved");
    if (!freeTables.length) {
      toast("No hay mesas disponibles en este momento.", "warn");
      return;
    }
    const targetId = preselectedTable ? preselectedTable.id : freeTables[0].id;
    const customerOpts = [`<option value="">-- Cliente de paso --</option>`]
      .concat(AppStore.state.customers.map((c) => `<option value="${AppStore.escHtml(c.name)}">${AppStore.escHtml(c.name)} (${c.discountPct}% dto)</option>`))
      .join("");

    showModal("🎱 Abrir Mesa de Billar", `
      <form id="formOpenTable">
        <div class="form-group">
          <label>Mesa a Iniciar</label>
          <select id="otTableId">${freeTables.map((t) => `<option value="${t.id}" ${t.id === targetId ? "selected" : ""}>${AppStore.escHtml(t.name)} (${AppStore.formatMoney(t.ratePerHour)}/h)</option>`).join("")}</select>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Cliente / Grupo</label>
            <input type="text" id="otClient" placeholder="Ej. Grupo Juan" required />
          </div>
          <div class="form-group">
            <label>O elegir Socio</label>
            <select id="otCustomerPick">${customerOpts}</select>
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Modalidad</label>
            <select id="otMode">
              <option value="free">Tiempo Libre</option>
              <option value="prepaid">Tiempo Fijo / Límite</option>
            </select>
          </div>
          <div class="form-group">
            <label>Minutos Límite (si aplica)</label>
            <input type="number" id="otLimit" value="60" min="15" step="15" />
          </div>
        </div>
        <div class="form-group">
          <label>Notas</label>
          <input type="text" id="otNotes" placeholder="Opcional: tacos especiales, bola 9..." />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Iniciar Cronómetro de Mesa</button>
      </form>
    `);

    $("#otCustomerPick").addEventListener("change", (e) => {
      if (e.target.value) $("#otClient").value = e.target.value;
    });

    $("#formOpenTable").addEventListener("submit", (e) => {
      e.preventDefault();
      const t = AppStore.state.tables.find((x) => x.id === $("#otTableId").value);
      if (!t) return;
      const clientStr = $("#otClient").value.trim() || "Cliente Salón";
      const matchedCust = AppStore.state.customers.find((c) => c.name.toLowerCase() === clientStr.toLowerCase());
      t.status = "occupied";
      t.session = {
        id: AppStore.uid("ses"),
        clientName: clientStr,
        customerId: matchedCust ? matchedCust.id : null,
        discountPct: matchedCust ? Number(matchedCust.discountPct || 0) : 0,
        depositAmount: 0,
        mode: $("#otMode").value,
        limitMinutes: parseInt($("#otLimit").value || "60", 10),
        startTime: Date.now(),
        pausedAccumMs: 0,
        pauseStartedAt: null,
        ratePerHour: t.ratePerHour,
        openedBy: currentUser.name,
        notes: $("#otNotes").value.trim(),
        items: []
      };
      // Limpiar alerta previa de cámara si la había y encender luz si hay relé
      const cam = AppStore.state.cameras.find((c) => c.id === t.cameraId);
      if (cam) cam.unauthorizedActivity = false;
      if (typeof LanSync !== "undefined") LanSync.triggerRelay(t.relayOnUrl);

      AppStore.addAudit({
        type: "TABLE",
        tableId: t.id,
        cameraId: t.cameraId,
        userId: currentUser.id,
        userName: currentUser.name,
        message: `Apertura de ${t.name} para ${t.session.clientName}`
      });
      closeModal();
      toast(`${t.name} iniciada`);
      renderCurrentView();
    });
  }

  function openAddTableConsumeModal(table) {
    const products = AppStore.state.inventory.filter((p) => p.stock > 0);
    showModal(`🍺 Cargar Consumo a ${table.name}`, `
      <form id="formTableConsume">
        <div class="form-group">
          <label>Producto del Inventario</label>
          <select id="tcProduct">
            ${products.map((p) => `<option value="${p.id}">${AppStore.escHtml(p.name)} — ${AppStore.formatMoney(p.price)} (Stock: ${p.stock})</option>`).join("")}
          </select>
        </div>
        <div class="form-group">
          <label>Cantidad</label>
          <input type="number" id="tcQty" value="1" min="1" max="50" required />
        </div>
        <div style="margin-bottom:12px">
          <strong style="font-size:0.84rem">Consumos actuales en mesa:</strong>
          <div style="margin-top:6px;font-size:0.82rem;color:var(--text-muted)">
            ${(table.session.items || []).length
              ? table.session.items.map((it) => `${it.qty}x ${AppStore.escHtml(it.name)} (${AppStore.formatMoney(it.price * it.qty)})`).join("<br>")
              : "Ninguno todavía"}
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Cargar a la Mesa y Descontar Stock</button>
      </form>
    `);

    $("#formTableConsume").addEventListener("submit", (e) => {
      e.preventDefault();
      const prod = AppStore.state.inventory.find((p) => p.id === $("#tcProduct").value);
      const qty = parseInt($("#tcQty").value, 10);
      if (!prod || qty <= 0 || prod.stock < qty) {
        toast("Stock insuficiente para este producto.", "danger");
        return;
      }
      prod.stock -= qty;
      const existing = table.session.items.find((i) => i.productId === prod.id);
      if (existing) existing.qty += qty;
      else table.session.items.push({ productId: prod.id, name: prod.name, price: prod.price, qty });

      AppStore.state.kardex.unshift({
        id: AppStore.uid("kar"),
        productId: prod.id,
        productName: prod.name,
        type: "Salida Mesa",
        qty: -qty,
        stockAfter: prod.stock,
        note: `Cargo a ${table.name}`,
        userName: currentUser.name,
        createdAt: Date.now()
      });
      AppStore.addAudit({
        type: "TABLE",
        tableId: table.id,
        userId: currentUser.id,
        userName: currentUser.name,
        message: `Cargo en ${table.name}: ${qty}x ${prod.name}`
      });
      closeModal();
      toast(`Cargado ${qty}x ${prod.name} a ${table.name}`);
      renderCurrentView();
    });
  }

  function openMoveTableModal(table) {
    const free = AppStore.state.tables.filter((t) => t.status === "available");
    if (!free.length) {
      toast("No hay otras mesas libres para trasladar la cuenta.", "warn");
      return;
    }
    showModal(`⇄ Cambiar de Mesa (${table.name})`, `
      <form id="formMoveTable">
        <div class="form-group">
          <label>Mesa Destino Disponible</label>
          <select id="mtTarget">${free.map((t) => `<option value="${t.id}">${AppStore.escHtml(t.name)} (${AppStore.formatMoney(t.ratePerHour)}/h)</option>`).join("")}</select>
        </div>
        <div class="form-group">
          <label>Tarifa por Hora al Trasladar</label>
          <select id="mtRateMode">
            <option value="dest">Adoptar tarifa de la mesa destino</option>
            <option value="keep">Mantener tarifa anterior (${AppStore.formatMoney(table.session.ratePerHour)}/h)</option>
          </select>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Trasladar Sesión y Consumos</button>
      </form>
    `);
    $("#formMoveTable").addEventListener("submit", (e) => {
      e.preventDefault();
      const dest = AppStore.state.tables.find((t) => t.id === $("#mtTarget").value);
      if (!dest) return;
      const rateMode = $("#mtRateMode").value;
      dest.session = table.session;
      if (rateMode === "dest") dest.session.ratePerHour = dest.ratePerHour;
      dest.status = table.status;
      table.session = null;
      table.status = "available";
      const destCam = AppStore.state.cameras.find((c) => c.id === dest.cameraId);
      if (destCam) destCam.unauthorizedActivity = false;
      AppStore.addAudit({ type: "TABLE", tableId: dest.id, userId: currentUser.id, userName: currentUser.name, message: `Traslado de sesión desde ${table.name} hacia ${dest.name}` });
      closeModal();
      toast(`Cuenta trasladada a ${dest.name}`);
      renderCurrentView();
    });
  }

  function openCloseTableModal(table) {
    if (!hasRole(["admin", "cajero"])) {
      toast("Solo Cajero o Administrador pueden cobrar y cerrar mesas.", "warn");
      return;
    }
    const shift = requireOpenShiftForCash();
    if (!shift) return;

    const calc = AppStore.calculateTableCharge(table);
    const depositAmt = Number(table.session.depositAmount || 0);
    const defaultDisc = Number(table.session.discountPct || 0);
    const maxAllowedDisc = currentUser.role === "cajero" ? Number(AppStore.state.settings.maxCashierDiscount || 15) : 100;
    const initialDisc = Math.min(defaultDisc, maxAllowedDisc);
    const initialAfterDisc = AppStore.roundHalf(calc.subtotal * (1 - initialDisc / 100));
    const initialFinal = AppStore.roundHalf(Math.max(0, initialAfterDisc - depositAmt));

    const itemsRows = (table.session.items || []).map((it) => `
      <div class="summary-row"><span>${it.qty}x ${AppStore.escHtml(it.name)}</span><span>${AppStore.formatMoney(it.price * it.qty)}</span></div>
    `).join("");

    showModal(`💵 Cobrar y Cerrar — ${table.name}`, `
      <div style="background:var(--bg-elevated);padding:12px;border-radius:10px;margin-bottom:14px">
        <div class="summary-row"><span>Cliente</span><strong>${AppStore.escHtml(table.session.clientName)}</strong></div>
        <div class="summary-row"><span>Tiempo jugado (${calc.billedMinutes} min cobrados)</span><strong>${AppStore.formatMoney(calc.timeCharge)}</strong></div>
        ${calc.happyHourDiscountPct > 0 ? `<div class="summary-row" style="color:var(--emerald)"><span>Happy Hour (-${calc.happyHourDiscountPct}%)</span><strong>-${AppStore.formatMoney(calc.happyHourSavings)}</strong></div>` : ""}
        ${itemsRows}
        <div class="summary-row" style="border-top:1px solid var(--border);margin-top:8px;padding-top:8px">
          <span>Subtotal</span><strong>${AppStore.formatMoney(calc.subtotal)}</strong>
        </div>
        ${depositAmt > 0 ? `<div class="summary-row" style="color:var(--emerald)"><span>Anticipo de Reserva Pagado</span><strong>-${AppStore.formatMoney(depositAmt)}</strong></div>` : ""}
      </div>
      <form id="formCloseTable">
        <div class="form-row-2">
          <div class="form-group">
            <label>Descuento (%)</label>
            <input type="number" id="ctDiscount" value="${initialDisc}" min="0" max="100" />
          </div>
          <div class="form-group">
            <label>Método de Pago</label>
            <select id="ctMethod">
              <option value="Efectivo">Efectivo</option>
              <option value="Tarjeta">Tarjeta</option>
              <option value="Transferencia">Transferencia / QR</option>
              <option value="Mixto">Pago Mixto (Dividido)</option>
              ${table.session.customerId ? `<option value="Credito">Crédito / Cuenta Socio</option>` : ""}
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Dividir entre jugadores</label>
            <input type="number" id="ctSplitPlayers" value="1" min="1" max="20" />
          </div>
          ${AppStore.state.settings.enableTips !== false ? `
            <div class="form-group">
              <label>Propina Mesero (opcional)</label>
              <input type="number" id="ctTipInput" value="0" min="0" step="0.5" />
            </div>
          ` : `<input type="hidden" id="ctTipInput" value="0" />`}
        </div>
        <div id="ctMixedBox" class="mixed-pay-box hidden">
          <div class="form-row-3">
            <div class="form-group"><label>Efectivo</label><input type="number" id="ctMixCash" min="0" step="0.01" value="0" /></div>
            <div class="form-group"><label>Tarjeta</label><input type="number" id="ctMixCard" min="0" step="0.01" value="0" /></div>
            <div class="form-group"><label>Transf./QR</label><input type="number" id="ctMixTransfer" min="0" step="0.01" value="0" /></div>
          </div>
        </div>
        <div class="summary-row total" style="margin-bottom:6px">
          <span>TOTAL A COBRAR</span>
          <strong id="ctFinalTotal">${AppStore.formatMoney(initialFinal)}</strong>
        </div>
        <div class="summary-row muted hidden" id="ctSplitRow" style="margin-bottom:12px">
          <span>Por jugador (<span id="ctSplitCount">1</span>):</span>
          <strong id="ctPerPlayer">${AppStore.formatMoney(initialFinal)}</strong>
        </div>
        <button type="submit" class="btn btn-primary btn-block btn-lg">Confirmar Cobro e Imprimir Ticket</button>
      </form>
    `);

    const recomputeCloseTotal = () => {
      const pct = Math.max(0, Math.min(100, Number($("#ctDiscount").value || 0)));
      const tip = Math.max(0, Number($("#ctTipInput") ? $("#ctTipInput").value || 0 : 0));
      const afterDisc = calc.subtotal * (1 - pct / 100);
      const finalAmt = AppStore.roundHalf(Math.max(0, afterDisc - depositAmt) + tip);
      $("#ctFinalTotal").textContent = AppStore.formatMoney(finalAmt);
      const players = Math.max(1, parseInt($("#ctSplitPlayers").value || "1", 10));
      $("#ctSplitRow").classList.toggle("hidden", players <= 1);
      $("#ctSplitCount").textContent = String(players);
      $("#ctPerPlayer").textContent = AppStore.formatMoney(AppStore.roundHalf(finalAmt / players));
      return finalAmt;
    };

    $("#ctDiscount").addEventListener("input", recomputeCloseTotal);
    $("#ctSplitPlayers").addEventListener("input", recomputeCloseTotal);
    if ($("#ctTipInput")) $("#ctTipInput").addEventListener("input", recomputeCloseTotal);
    $("#ctMethod").addEventListener("change", () => {
      $("#ctMixedBox").classList.toggle("hidden", $("#ctMethod").value !== "Mixto");
    });

    $("#formCloseTable").addEventListener("submit", (e) => {
      e.preventDefault();
      const pct = Math.max(0, Math.min(100, Number($("#ctDiscount").value || 0)));
      if (currentUser.role === "cajero" && pct > Number(AppStore.state.settings.maxCashierDiscount || 15)) {
        toast(`Descuento máximo permitido para cajero es ${AppStore.state.settings.maxCashierDiscount}%.`, "danger");
        return;
      }
      const discountAmt = Number((calc.subtotal * (pct / 100)).toFixed(2));
      const finalTotal = recomputeCloseTotal();
      const method = $("#ctMethod").value;
      let split = null;
      if (method === "Mixto") {
        const mc = Number($("#ctMixCash").value || 0);
        const mk = Number($("#ctMixCard").value || 0);
        const mt = Number($("#ctMixTransfer").value || 0);
        if (Math.abs((mc + mk + mt) - finalTotal) > 0.05) {
          toast(`La suma del pago mixto (${AppStore.formatMoney(mc + mk + mt)}) debe coincidir con el total (${AppStore.formatMoney(finalTotal)}).`, "danger");
          return;
        }
        split = { Efectivo: mc, Tarjeta: mk, Transferencia: mt };
      }

      const taxPct = Number(AppStore.state.settings.taxRatePct || 0);
      const taxAmt = taxPct > 0 ? Number((finalTotal - (finalTotal / (1 + taxPct / 100))).toFixed(2)) : 0;
      const tipAmt = Math.max(0, Number($("#ctTipInput") ? $("#ctTipInput").value || 0 : 0));

      if (method === "Credito") {
        const custObj = AppStore.state.customers.find((c) => c.id === table.session.customerId);
        if (!custObj) return toast("Socio no encontrado para crédito.", "danger");
        if ((Number(custObj.creditBalance || 0) + finalTotal) > Number(custObj.creditLimit || 100)) {
          return toast(`Límite de crédito excedido para ${custObj.name} (Límite: ${AppStore.formatMoney(custObj.creditLimit)}).`, "danger");
        }
        custObj.creditBalance = Number((Number(custObj.creditBalance || 0) + finalTotal).toFixed(2));
      }

      const tx = {
        id: AppStore.uid("tx"),
        shiftId: shift.id,
        type: "table_sale",
        concept: `${table.name} (${calc.billedMinutes} min · ${table.session.clientName})`,
        method,
        split,
        amount: finalTotal,
        taxAmount: taxAmt,
        tipAmount: tipAmt,
        discountAmount: discountAmt,
        depositApplied: depositAmt,
        items: [
          { name: `Tiempo Mesa (${calc.billedMinutes} min)`, qty: 1, price: calc.timeCharge },
          ...(table.session.items || [])
        ],
        tableId: table.id,
        userId: currentUser.id,
        userName: currentUser.name,
        createdAt: Date.now()
      };
      AppStore.state.transactions.unshift(tx);
      lastPrintedTxId = tx.id;

      // Update customer stats if matched
      const cust = AppStore.state.customers.find((c) => c.id === table.session.customerId || c.name.toLowerCase() === table.session.clientName.toLowerCase());
      if (cust) {
        cust.visits += 1;
        cust.totalSpent = Number((cust.totalSpent + finalTotal).toFixed(2));
      }

      AppStore.addAudit({
        type: pct > 0 ? "CASH" : "TABLE",
        tableId: table.id,
        cameraId: table.cameraId,
        userId: currentUser.id,
        userName: currentUser.name,
        message: `Cierre y cobro ${table.name}: ${AppStore.formatMoney(finalTotal)} (${method})${pct > 0 ? ` [Dto ${pct}%]` : ""}${depositAmt > 0 ? ` [Anticipo -${AppStore.formatMoney(depositAmt)}]` : ""}`
      });

      if (typeof LanSync !== "undefined") LanSync.triggerRelay(table.relayOffUrl);
      alertedPrepaidSessions.delete(table.session.id);
      table.session = null;
      table.status = "available";
      closeModal();
      SoundEngine.playAlert("sale");
      toast(`Mesa cobrada: ${AppStore.formatMoney(finalTotal)}`);
      renderCurrentView();
      printTicket(tx);
    });
  }

  // ---------- RECEPCIÓN & RESERVAS ----------
  function renderReception() {
    const tbody = $("#reservationsTableBody");
    tbody.innerHTML = AppStore.state.reservations.map((r) => {
      const tbl = AppStore.state.tables.find((t) => t.id === r.tableId);
      const badgeCls = r.status === "pending" ? "reserved" : (r.status === "checked_in" ? "available" : "maintenance");
      const label = r.status === "pending" ? "Pendiente" : (r.status === "checked_in" ? "En Mesa" : "Cancelada");
      return `
        <tr>
          <td><strong>${AppStore.escHtml(r.date)}</strong><br><small>${AppStore.escHtml(r.time)}</small></td>
          <td><strong>${AppStore.escHtml(r.clientName)}</strong><br><small>${AppStore.escHtml(r.phone)}</small></td>
          <td>${tbl ? AppStore.escHtml(tbl.name) : "Cualquiera"}</td>
          <td>${r.players}</td>
          <td>${AppStore.formatMoney(r.deposit)}</td>
          <td><span class="badge ${badgeCls}">${label}</span></td>
          <td>
            ${r.status === "pending" ? `
              <button class="btn btn-xs btn-primary" data-res-checkin="${r.id}">Check-In</button>
              <button class="btn btn-xs btn-ghost" data-res-cancel="${r.id}">Cancelar</button>
            ` : "--"}
          </td>
        </tr>
      `;
    }).join("");

    $$("[data-res-checkin]").forEach((b) => b.addEventListener("click", () => checkInReservation(b.dataset.resCheckin)));
    $$("[data-res-cancel]").forEach((b) => b.addEventListener("click", () => {
      const r = AppStore.state.reservations.find((x) => x.id === b.dataset.resCancel);
      if (r) {
        r.status = "cancelled";
        const tbl = AppStore.state.tables.find((t) => t.id === r.tableId);
        if (tbl && tbl.status === "reserved") tbl.status = "available";
        AppStore.save();
        renderCurrentView();
      }
    }));

    // Waitlist
    $("#waitlistContainer").innerHTML = AppStore.state.waitlist.length
      ? AppStore.state.waitlist.map((w) => `
        <div class="feed-item">
          <div>
            <strong>${AppStore.escHtml(w.clientName)}</strong> (${w.players} jug.)
            <div style="font-size:0.75rem;color:var(--text-muted)">Pref: ${AppStore.escHtml(w.tableType.toUpperCase())} · ${AppStore.escHtml(w.phone)}</div>
          </div>
          <div class="btn-group">
            <button class="btn btn-xs btn-primary" data-wl-assign="${w.id}">Asignar</button>
            <button class="btn btn-xs btn-ghost" data-wl-del="${w.id}">✕</button>
          </div>
        </div>
      `).join("")
      : `<div class="muted-text">No hay clientes en lista de espera.</div>`;

    $$("[data-wl-assign]").forEach((b) => b.addEventListener("click", () => assignWaitlistEntry(b.dataset.wlAssign)));
    $$("[data-wl-del]").forEach((b) => b.addEventListener("click", () => {
      AppStore.state.waitlist = AppStore.state.waitlist.filter((x) => x.id !== b.dataset.wlDel);
      AppStore.save();
      renderCurrentView();
    }));

    // Customers
    const q = ($("#customerSearch").value || "").toLowerCase();
    const custs = AppStore.state.customers.filter((c) =>
      c.name.toLowerCase().includes(q) || (c.phone || "").toLowerCase().includes(q)
    );
    const isAdmin = hasRole(["admin"]);
    $("#customersList").innerHTML = custs.map((c) => `
      <div class="feed-item">
        <div>
          <strong>${AppStore.escHtml(c.name)}</strong>
          <div style="font-size:0.75rem;color:var(--text-muted)">${AppStore.escHtml(c.phone)} · Visitas: ${c.visits}${isAdmin ? " · " + AppStore.formatMoney(c.totalSpent) : ""}</div>
        </div>
        <span class="tag">${c.discountPct}% dto</span>
      </div>
    `).join("");
  }

  function checkInReservation(resId) {
    const r = AppStore.state.reservations.find((x) => x.id === resId);
    if (!r) return;
    const tbl = AppStore.state.tables.find((t) => t.id === r.tableId) || AppStore.state.tables.find((t) => t.status === "available");
    if (!tbl || (tbl.status !== "available" && tbl.status !== "reserved")) {
      toast("La mesa reservada está ocupada actualmente.", "warn");
      return;
    }
    r.status = "checked_in";
    tbl.status = "occupied";
    tbl.session = {
      id: AppStore.uid("ses"),
      clientName: r.clientName,
      depositAmount: Number(r.deposit || 0),
      discountPct: 0,
      mode: "free",
      limitMinutes: 0,
      startTime: Date.now(),
      pausedAccumMs: 0,
      pauseStartedAt: null,
      ratePerHour: tbl.ratePerHour,
      openedBy: currentUser.name,
      notes: "Check-in desde reserva. Anticipo descontable: " + AppStore.formatMoney(r.deposit),
      items: []
    };
    AppStore.addAudit({ type: "TABLE", tableId: tbl.id, userId: currentUser.id, userName: currentUser.name, message: `Check-in reserva de ${r.clientName} en ${tbl.name}` });
    toast(`Reserva iniciada en ${tbl.name}`);
    renderCurrentView();
  }

  function assignWaitlistEntry(wlId) {
    const entry = AppStore.state.waitlist.find((w) => w.id === wlId);
    const free = AppStore.state.tables.find((t) => t.status === "available" && t.type === entry.tableType) ||
                 AppStore.state.tables.find((t) => t.status === "available");
    if (!free) {
      toast("No hay mesas libres en este momento.", "warn");
      return;
    }
    free.status = "occupied";
    free.session = {
      id: AppStore.uid("ses"),
      clientName: entry.clientName,
      mode: "free",
      limitMinutes: 0,
      startTime: Date.now(),
      pausedAccumMs: 0,
      pauseStartedAt: null,
      ratePerHour: free.ratePerHour,
      openedBy: currentUser.name,
      notes: "Asignado desde lista de espera",
      items: []
    };
    AppStore.state.waitlist = AppStore.state.waitlist.filter((w) => w.id !== wlId);
    AppStore.addAudit({ type: "TABLE", tableId: free.id, userId: currentUser.id, userName: currentUser.name, message: `Asignación de lista de espera: ${entry.clientName} -> ${free.name}` });
    toast(`${entry.clientName} asignado a ${free.name}`);
    renderCurrentView();
  }

  function openNewReservationModal() {
    const today = new Date().toISOString().slice(0, 10);
    showModal("📅 Nueva Reserva de Mesa", `
      <form id="formNewRes">
        <div class="form-row-2">
          <div class="form-group"><label>Fecha</label><input type="date" id="nrDate" value="${today}" required /></div>
          <div class="form-group"><label>Hora</label><input type="time" id="nrTime" value="20:00" required /></div>
        </div>
        <div class="form-row-2">
          <div class="form-group"><label>Cliente</label><input type="text" id="nrClient" required /></div>
          <div class="form-group"><label>Teléfono</label><input type="text" id="nrPhone" required /></div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Mesa</label>
            <select id="nrTable">${AppStore.state.tables.map((t) => `<option value="${t.id}">${AppStore.escHtml(t.name)}</option>`).join("")}</select>
          </div>
          <div class="form-group"><label>Jugadores</label><input type="number" id="nrPlayers" value="2" min="1" max="12" /></div>
        </div>
        <div class="form-row-2">
          <div class="form-group"><label>Anticipo / Seña</label><input type="number" id="nrDeposit" value="0" min="0" step="0.01" /></div>
          <div class="form-group"><label>Notas</label><input type="text" id="nrNotes" /></div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Guardar Reserva</button>
      </form>
    `);
    $("#formNewRes").addEventListener("submit", (e) => {
      e.preventDefault();
      const depositVal = Number($("#nrDeposit").value || 0);
      let shift = null;
      if (depositVal > 0) {
        if (!hasRole(["admin", "cajero"])) {
          toast("Solo Cajero o Administrador pueden recibir anticipos en efectivo.", "warn");
          return;
        }
        shift = requireOpenShiftForCash();
        if (!shift) return;
      }

      const tblId = $("#nrTable").value;
      const tbl = AppStore.state.tables.find((t) => t.id === tblId);
      const clientName = $("#nrClient").value.trim();
      if (tbl && tbl.status === "available") tbl.status = "reserved";
      AppStore.state.reservations.unshift({
        id: AppStore.uid("res"),
        date: $("#nrDate").value,
        time: $("#nrTime").value,
        clientName,
        phone: $("#nrPhone").value.trim(),
        tableId: tblId,
        players: parseInt($("#nrPlayers").value || "2", 10),
        deposit: depositVal,
        depositPaid: depositVal > 0,
        notes: $("#nrNotes").value.trim(),
        status: "pending"
      });
      if (depositVal > 0 && shift) {
        AppStore.state.transactions.unshift({
          id: AppStore.uid("tx"),
          shiftId: shift.id,
          type: "cash_in",
          concept: `Anticipo Reserva: ${clientName}`,
          method: "Efectivo",
          amount: depositVal,
          discountAmount: 0,
          items: [],
          tableId: tblId,
          userId: currentUser.id,
          userName: currentUser.name,
          createdAt: Date.now()
        });
      }
      AppStore.save();
      closeModal();
      toast(depositVal > 0 ? `Reserva y anticipo (${AppStore.formatMoney(depositVal)}) registrados` : "Reserva registrada");
      renderCurrentView();
    });
  }

  function openAddWaitlistModal() {
    showModal("⏳ Agregar a Lista de Espera", `
      <form id="formWaitlist">
        <div class="form-group"><label>Cliente / Grupo</label><input type="text" id="wlClient" required /></div>
        <div class="form-row-2">
          <div class="form-group"><label>Teléfono</label><input type="text" id="wlPhone" /></div>
          <div class="form-group"><label>Jugadores</label><input type="number" id="wlPlayers" value="2" min="1" /></div>
        </div>
        <div class="form-group">
          <label>Tipo de Mesa Preferida</label>
          <select id="wlType">
            <option value="pool">Pool Bola 8 / 9</option>
            <option value="carambola">Carambola</option>
            <option value="snooker">Snooker</option>
          </select>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Anotar en Espera</button>
      </form>
    `);
    $("#formWaitlist").addEventListener("submit", (e) => {
      e.preventDefault();
      AppStore.state.waitlist.push({
        id: AppStore.uid("wl"),
        clientName: $("#wlClient").value.trim(),
        phone: $("#wlPhone").value.trim(),
        players: parseInt($("#wlPlayers").value || "2", 10),
        tableType: $("#wlType").value,
        addedAt: Date.now()
      });
      AppStore.save();
      closeModal();
      toast("Agregado a lista de espera");
      renderCurrentView();
    });
  }

  function openNewCustomerModal() {
    showModal("👥 Registrar Cliente Frecuente", `
      <form id="formCustomer">
        <div class="form-group"><label>Nombre Completo</label><input type="text" id="ncName" required /></div>
        <div class="form-row-2">
          <div class="form-group"><label>Teléfono</label><input type="text" id="ncPhone" /></div>
          <div class="form-group"><label>Descuento Socio (%)</label><input type="number" id="ncDto" value="5" min="0" max="50" /></div>
        </div>
        <div class="form-group"><label>Notas</label><input type="text" id="ncNotes" /></div>
        <button type="submit" class="btn btn-primary btn-block">Guardar Cliente</button>
      </form>
    `);
    $("#formCustomer").addEventListener("submit", (e) => {
      e.preventDefault();
      AppStore.state.customers.unshift({
        id: AppStore.uid("cust"),
        name: $("#ncName").value.trim(),
        phone: $("#ncPhone").value.trim(),
        discountPct: Number($("#ncDto").value || 0),
        visits: 0,
        totalSpent: 0,
        notes: $("#ncNotes").value.trim()
      });
      AppStore.save();
      closeModal();
      toast("Cliente registrado");
      renderCurrentView();
    });
  }

  // ---------- POS & CAJA ----------
  function renderPOS() {
    if (!hasRole(["admin", "cajero"])) return;

    // Categories filter
    const cats = [...new Set(AppStore.state.inventory.map((p) => p.category))];
    const catSel = $("#posCategoryFilter");
    const prevCat = catSel.value;
    catSel.innerHTML = `<option value="all">Todas las categorías</option>` +
      cats.map((c) => `<option value="${AppStore.escHtml(c)}">${AppStore.escHtml(c)}</option>`).join("");
    if (cats.includes(prevCat)) catSel.value = prevCat;

    // Target select (Direct or occupied tables)
    const tgtSel = $("#posTargetSelect");
    const prevTgt = tgtSel.value;
    const occupied = AppStore.state.tables.filter((t) => t.status === "occupied" || t.status === "paused");
    tgtSel.innerHTML = `<option value="direct">Venta Directa en Caja (Mostrador)</option>` +
      occupied.map((t) => `<option value="${t.id}">Cargar a ${AppStore.escHtml(t.name)} (${AppStore.escHtml(t.session.clientName)})</option>`).join("");
    if (occupied.some((t) => t.id === prevTgt)) tgtSel.value = prevTgt;
    $("#posDirectPaymentBox").classList.toggle("hidden", tgtSel.value !== "direct");

    // Product grid
    const q = ($("#posSearch").value || "").toLowerCase();
    const catFilter = catSel.value;
    const filtered = AppStore.state.inventory.filter((p) =>
      (catFilter === "all" || p.category === catFilter) &&
      (p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q))
    );

    $("#posProductGrid").innerHTML = filtered.map((p) => `
      <button class="pos-item-btn" data-pos-add="${p.id}" ${p.stock <= 0 ? "disabled" : ""}>
        <span class="cat">${AppStore.escHtml(p.category)}</span>
        <span class="name">${AppStore.escHtml(p.name)}</span>
        <div class="bottom">
          <span class="price">${AppStore.formatMoney(p.price)}</span>
          <span class="stock">Stock: ${p.stock}</span>
        </div>
      </button>
    `).join("");

    $$("[data-pos-add]").forEach((b) => b.addEventListener("click", () => addToCart(b.dataset.posAdd)));

    renderPosCart();
    renderCashShiftSummary();
  }

  function addToCart(productId) {
    const prod = AppStore.state.inventory.find((p) => p.id === productId);
    if (!prod || prod.stock <= 0) return;
    const existing = posCart.find((i) => i.productId === prod.id);
    if (existing) {
      if (existing.qty >= prod.stock) {
        toast("Stock máximo alcanzado para este producto.", "warn");
        return;
      }
      existing.qty += 1;
    } else {
      posCart.push({ productId: prod.id, name: prod.name, price: prod.price, qty: 1 });
    }
    renderPosCart();
  }

  function renderPosCart() {
    const container = $("#posCartItems");
    if (!posCart.length) {
      container.innerHTML = `<div class="muted-text" style="text-align:center;padding:24px 0">Selecciona productos del catálogo para agregar al ticket.</div>`;
    } else {
      container.innerHTML = posCart.map((it) => `
        <div class="cart-row">
          <div>
            <strong>${AppStore.escHtml(it.name)}</strong>
            <div style="font-size:0.76rem;color:var(--text-muted)">${AppStore.formatMoney(it.price)} c/u</div>
          </div>
          <div class="cart-qty">
            <button data-cart-dec="${it.productId}">-</button>
            <strong>${it.qty}</strong>
            <button data-cart-inc="${it.productId}">+</button>
            <strong style="margin-left:6px;min-width:56px;text-align:right">${AppStore.formatMoney(it.price * it.qty)}</strong>
          </div>
        </div>
      `).join("");

      $$("[data-cart-dec]").forEach((b) => b.addEventListener("click", () => {
        const it = posCart.find((x) => x.productId === b.dataset.cartDec);
        if (!it) return;
        it.qty -= 1;
        if (it.qty <= 0) posCart = posCart.filter((x) => x.productId !== it.productId);
        renderPosCart();
      }));

      $$("[data-cart-inc]").forEach((b) => b.addEventListener("click", () => addToCart(b.dataset.cartInc)));
    }

    const subtotal = posCart.reduce((acc, it) => acc + it.price * it.qty, 0);
    const pct = Math.max(0, Math.min(100, Number($("#posDiscountInput").value || 0)));
    const total = subtotal * (1 - pct / 100);
    $("#posSubtotal").textContent = AppStore.formatMoney(subtotal);
    $("#posDiscountLabel").textContent = pct + "%";
    $("#posTotal").textContent = AppStore.formatMoney(total);

    const isCash = $("#posPayMethod").value === "Efectivo";
    const isMixed = $("#posPayMethod").value === "Mixto";
    $("#posCashReceivedGroup").classList.toggle("hidden", !isCash);
    $("#posChangeRow").classList.toggle("hidden", !isCash);
    $("#posMixedBox").classList.toggle("hidden", !isMixed);
    const received = Number($("#posCashReceived").value || 0);
    const change = Math.max(0, received - total);
    $("#posChangeText").textContent = AppStore.formatMoney(change);
    saveSessionState();
  }

  function completePosSale() {
    if (!hasRole(["admin", "cajero"])) {
      toast("Solo Cajero o Administrador pueden registrar ventas.", "danger");
      return;
    }
    if (!posCart.length) {
      toast("El carrito está vacío.", "warn");
      return;
    }
    const target = $("#posTargetSelect").value;
    if (target !== "direct") {
      // Cargar a mesa con validación de stock previa
      const table = AppStore.state.tables.find((t) => t.id === target);
      if (!table || !table.session) return;
      for (const it of posCart) {
        const prod = AppStore.state.inventory.find((p) => p.id === it.productId);
        if (!prod || prod.stock < it.qty) {
          toast(`Stock insuficiente para "${it.name}" (disp: ${prod ? prod.stock : 0}).`, "danger");
          return;
        }
      }
      posCart.forEach((it) => {
        const prod = AppStore.state.inventory.find((p) => p.id === it.productId);
        prod.stock -= it.qty;
        const ex = table.session.items.find((x) => x.productId === prod.id);
        if (ex) ex.qty += it.qty;
        else table.session.items.push({ ...it });
        AppStore.state.kardex.unshift({
          id: AppStore.uid("kar"),
          productId: prod.id,
          productName: prod.name,
          type: "Salida Mesa",
          qty: -it.qty,
          stockAfter: prod.stock,
          note: `POS -> ${table.name}`,
          userName: currentUser.name,
          createdAt: Date.now()
        });
      });
      AppStore.addAudit({ type: "TABLE", tableId: table.id, userId: currentUser.id, userName: currentUser.name, message: `Consumo cargado desde POS a ${table.name}` });
      posCart = [];
      saveSessionState();
      SoundEngine.playAlert("sale");
      toast(`Productos cargados a ${table.name}`);
      renderCurrentView();
      return;
    }

    const shift = requireOpenShiftForCash();
    if (!shift) return;

    for (const it of posCart) {
      const prod = AppStore.state.inventory.find((p) => p.id === it.productId);
      if (!prod || prod.stock < it.qty) {
        toast(`Stock insuficiente para "${it.name}" (disp: ${prod ? prod.stock : 0}).`, "danger");
        return;
      }
    }

    const pct = Math.max(0, Math.min(100, Number($("#posDiscountInput").value || 0)));
    if (currentUser.role === "cajero" && pct > Number(AppStore.state.settings.maxCashierDiscount || 15)) {
      toast(`Descuento máximo para cajero: ${AppStore.state.settings.maxCashierDiscount}%.`, "danger");
      return;
    }
    const subtotal = posCart.reduce((acc, it) => acc + it.price * it.qty, 0);
    const discountAmount = Number((subtotal * (pct / 100)).toFixed(2));
    const total = Number((subtotal - discountAmount).toFixed(2));
    const method = $("#posPayMethod").value;

    let split = null;
    if (method === "Mixto") {
      const mc = Number($("#posMixCash").value || 0);
      const mk = Number($("#posMixCard").value || 0);
      const mt = Number($("#posMixTransfer").value || 0);
      if (Math.abs((mc + mk + mt) - total) > 0.05) {
        toast(`La suma del pago mixto (${AppStore.formatMoney(mc + mk + mt)}) debe coincidir con el total (${AppStore.formatMoney(total)}).`, "danger");
        return;
      }
      split = { Efectivo: mc, Tarjeta: mk, Transferencia: mt };
    }

    // Descontar inventario y registrar kardex
    const soldNames = [];
    posCart.forEach((it) => {
      const prod = AppStore.state.inventory.find((p) => p.id === it.productId);
      if (prod) {
        prod.stock = Math.max(0, prod.stock - it.qty);
        AppStore.state.kardex.unshift({
          id: AppStore.uid("kar"),
          productId: prod.id,
          productName: prod.name,
          type: "Venta POS",
          qty: -it.qty,
          stockAfter: prod.stock,
          note: "Venta Mostrador",
          userName: currentUser.name,
          createdAt: Date.now()
        });
      }
      soldNames.push(`${it.qty}x ${it.name}`);
    });

    const tx = {
      id: AppStore.uid("tx"),
      shiftId: shift.id,
      type: "pos_sale",
      concept: "POS: " + soldNames.join(", "),
      method,
      split,
      amount: total,
      discountAmount,
      items: posCart.map((x) => ({ ...x })),
      tableId: null,
      userId: currentUser.id,
      userName: currentUser.name,
      createdAt: Date.now()
    };
    AppStore.state.transactions.unshift(tx);
    lastPrintedTxId = tx.id;
    if (pct > 0) {
      AppStore.addAudit({ type: "CASH", userId: currentUser.id, userName: currentUser.name, message: `Venta POS con descuento ${pct}%: ${AppStore.formatMoney(total)}` });
    }
    AppStore.save();

    posCart = [];
    saveSessionState();
    $("#posDiscountInput").value = 0;
    $("#posCashReceived").value = "";
    SoundEngine.playAlert("sale");
    toast(`Venta registrada: ${AppStore.formatMoney(total)}`);
    renderCurrentView();
    printTicket(tx);
  }

  function computeShiftTotals(shift) {
    const txs = AppStore.state.transactions.filter((tx) => tx.shiftId === shift.id);
    let cashSales = 0;
    let cardSales = 0;
    let transferSales = 0;
    let cashIn = 0;
    let cashOut = 0;

    txs.forEach((t) => {
      if (t.type === "table_sale" || t.type === "pos_sale") {
        if (t.method === "Mixto" && t.split) {
          cashSales += Number(t.split.Efectivo || 0);
          cardSales += Number(t.split.Tarjeta || 0);
          transferSales += Number(t.split.Transferencia || 0);
        } else if (t.method === "Efectivo") {
          cashSales += Number(t.amount || 0);
        } else if (t.method === "Tarjeta") {
          cardSales += Number(t.amount || 0);
        } else if (t.method === "Transferencia") {
          transferSales += Number(t.amount || 0);
        }
      } else if (t.type === "cash_in") {
        cashIn += Number(t.amount || 0);
      } else if (t.type === "cash_out") {
        cashOut += Number(t.amount || 0);
      }
    });

    cashSales = Number(cashSales.toFixed(2));
    cardSales = Number(cardSales.toFixed(2));
    transferSales = Number(transferSales.toFixed(2));
    cashIn = Number(cashIn.toFixed(2));
    cashOut = Number(cashOut.toFixed(2));
    const expectedCash = Number((Number(shift.openingCash) + cashSales + cashIn - cashOut).toFixed(2));
    const totalSales = Number((cashSales + cardSales + transferSales).toFixed(2));
    return { cashSales, cardSales, transferSales, cashIn, cashOut, expectedCash, totalSales };
  }

  function renderCashShiftSummary() {
    const shift = AppStore.getActiveShift();
    const box = $("#cashShiftSummary");
    if (!shift) {
      box.innerHTML = `
        <div class="cash-stat" style="grid-column:span 2">
          <span>Estado del Turno</span>
          <strong>Caja Cerrada</strong>
          <button class="btn btn-primary btn-sm" style="margin-top:8px" onclick="window._appOpenShift()">Abrir Turno de Caja</button>
        </div>
      `;
    } else {
      const m = computeShiftTotals(shift);
      box.innerHTML = `
        <div class="cash-stat"><span>Fondo Inicial (${AppStore.escHtml(shift.userName.split(" ")[0])})</span><strong>${AppStore.formatMoney(shift.openingCash)}</strong></div>
        <div class="cash-stat"><span>Ventas Totales Turno</span><strong style="color:var(--emerald)">${AppStore.formatMoney(m.totalSales)}</strong></div>
        <div class="cash-stat"><span>Efectivo Esperado en Caja</span><strong style="color:var(--gold)">${AppStore.formatMoney(m.expectedCash)}</strong></div>
        <div class="cash-stat"><span>Tarjeta / Transferencia</span><strong>${AppStore.formatMoney(m.cardSales + m.transferSales)}</strong></div>
        <div class="cash-stat"><span>Ingresos Extra</span><strong>${AppStore.formatMoney(m.cashIn)}</strong></div>
        <div class="cash-stat"><span>Egresos / Retiros</span><strong style="color:var(--danger)">${AppStore.formatMoney(m.cashOut)}</strong></div>
      `;
    }

    const isAdmin = hasRole(["admin"]);
    const visibleTx = isAdmin
      ? AppStore.state.transactions.slice(0, 25)
      : (shift ? AppStore.state.transactions.filter((tx) => tx.shiftId === shift.id).slice(0, 25) : []);

    $("#cashTransactionsBody").innerHTML = visibleTx.length ? visibleTx.map((tx) => {
      const sign = tx.type === "cash_out" ? "-" : "";
      const color = tx.type === "cash_out" ? "var(--danger)" : "var(--emerald)";
      return `
        <tr>
          <td>${AppStore.formatTime(tx.createdAt)}</td>
          <td>${AppStore.escHtml(tx.concept)}</td>
          <td>${AppStore.escHtml(tx.method)}</td>
          <td>${AppStore.escHtml(tx.userName)}</td>
          <td style="color:${color};font-weight:700">${sign}${AppStore.formatMoney(tx.amount)}</td>
          <td><button class="btn btn-xs btn-ghost" data-print-tx="${tx.id}">🖨️</button></td>
        </tr>
      `;
    }).join("") : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">Sin movimientos en el turno actual.</td></tr>`;

    $$("[data-print-tx]").forEach((b) => b.addEventListener("click", () => {
      const tx = AppStore.state.transactions.find((t) => t.id === b.dataset.printTx);
      if (tx) printTicket(tx);
    }));
  }

  function openCombosModal() {
    if (!hasRole(["admin", "cajero"])) return toast("Sin permisos de POS.", "danger");
    const combos = (AppStore.state.combos || []).filter((c) => c.active !== false);
    showModal("🎁 Combos y Promociones de Barra", `
      <div style="display:grid;gap:10px;margin-bottom:14px;">
        ${combos.length ? combos.map((c) => {
          const detail = (c.items || []).map((ci) => {
            const p = AppStore.state.inventory.find((x) => x.id === ci.productId);
            return p ? `${ci.qty}x ${AppStore.escHtml(p.name)}` : "";
          }).filter(Boolean).join(" + ");
          return `
            <div class="order-card-v2">
              <div>
                <strong>${AppStore.escHtml(c.name)}</strong>
                <div style="font-size:0.8rem;color:var(--text-muted)">${detail}</div>
                <div style="font-weight:700;color:var(--emerald);margin-top:2px">${AppStore.formatMoney(c.price)}</div>
              </div>
              <button class="btn btn-sm btn-primary" data-add-combo="${c.id}">+ Agregar al Ticket</button>
            </div>
          `;
        }).join("") : `<div class="muted-text">No hay combos configurados.</div>`}
      </div>
    `);

    $$("[data-add-combo]").forEach((b) => b.addEventListener("click", () => {
      const c = (AppStore.state.combos || []).find((x) => x.id === b.dataset.addCombo);
      if (!c) return;
      for (const ci of (c.items || [])) {
        const p = AppStore.state.inventory.find((x) => x.id === ci.productId);
        if (!p || p.stock < ci.qty) {
          return toast(`Stock insuficiente de ${p ? p.name : "producto"} para armar el combo.`, "danger");
        }
      }
      (c.items || []).forEach((ci) => {
        const p = AppStore.state.inventory.find((x) => x.id === ci.productId);
        if (p) {
          for (let i = 0; i < ci.qty; i++) addToCart(p.id);
        }
      });
      closeModal();
      toast(`Combo "${c.name}" agregado al ticket`);
    }));
  }

  function openQrCenterModal() {
    let base = "";
    if (typeof LanSync !== "undefined" && LanSync.serverInfo && LanSync.serverInfo.serverIp) {
      base = `${LanSync.serverInfo.tvProto || "http"}://${LanSync.serverInfo.serverIp}:${LanSync.serverInfo.tvPort || 8129}/`;
    } else if (window.location.protocol.startsWith("http")) {
      base = window.location.href.replace(/index_v3\.html.*$/i, "");
    } else {
      base = AppStore.state.settings.lanServerUrl || "http://localhost:8128/";
    }
    const cleanBase = base.endsWith("/") ? base : base + "/";
    showModal("📱 Códigos QR para Pedidos desde Mesa (Celular)", `
      <p class="muted-text" style="margin-bottom:12px;">Imprime o coloca estos códigos QR en cada mesa. Al escanearlos en la red Wi-Fi del salón, el cliente abre el menú de pedidos directo de su mesa.</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px;">
        ${AppStore.state.tables.map((t) => {
          const url = `${cleanBase}tv_v3.html?mesa=${encodeURIComponent(t.id)}&menu=1`;
          return `
            <div style="background:var(--bg-elevated);padding:12px;border-radius:10px;text-align:center;border:1px solid var(--border);">
              <strong style="display:block;margin-bottom:6px;">${AppStore.escHtml(t.name)}</strong>
              <img src="https://api.qrserver.com/v1/create-qr-code/?size=140x140&data=${encodeURIComponent(url)}" alt="QR ${AppStore.escHtml(t.name)}" style="background:#fff;padding:6px;border-radius:8px;margin-bottom:6px;" onerror="this.style.display='none'" />
              <div style="font-size:0.7rem;word-break:break-all;color:var(--text-muted)">${AppStore.escHtml(url)}</div>
            </div>
          `;
        }).join("")}
      </div>
    `, true);
  }

  function openShiftModal() {
    const active = AppStore.getActiveShift();
    if (active) {
      return openCashCloseModal();
    }
    showModal("💵 Apertura de Turno de Caja (Ingreso de Cajero)", `
      <form id="formOpenShift">
        <div class="form-group">
          <label>Cajero Responsable</label>
          <input type="text" value="${AppStore.escHtml(currentUser.name)}" disabled />
        </div>
        <div class="form-group">
          <label>Fondo Inicial en Efectivo</label>
          <input type="number" id="osCash" value="100" min="0" step="0.5" required />
        </div>
        <div class="form-group">
          <label>Observaciones de Apertura</label>
          <input type="text" id="osNotes" placeholder="Ej. Turno tarde/noche" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Abrir Caja e Iniciar Turno</button>
      </form>
    `);
    $("#formOpenShift").addEventListener("submit", (e) => {
      e.preventDefault();
      const openingCash = Number($("#osCash").value || 0);
      AppStore.state.shifts.unshift({
        id: AppStore.uid("shift"),
        userId: currentUser.id,
        userName: currentUser.name,
        openedAt: Date.now(),
        closedAt: null,
        openingCash,
        expectedCash: openingCash,
        countedCash: null,
        difference: null,
        status: "open",
        notes: $("#osNotes").value.trim()
      });
      AppStore.addAudit({
        type: "AUTH",
        userId: currentUser.id,
        userName: currentUser.name,
        message: `Apertura de caja con fondo inicial ${AppStore.formatMoney(openingCash)}`
      });
      closeModal();
      toast("Turno de caja abierto");
      renderCurrentView();
    });
  }

  function openCashMovementModal() {
    const shift = requireOpenShiftForCash();
    if (!shift) return;
    showModal("💸 Registrar Ingreso / Egreso de Caja", `
      <form id="formCashMove">
        <div class="form-row-2">
          <div class="form-group">
            <label>Tipo de Movimiento</label>
            <select id="cmType">
              <option value="cash_in">Ingreso a Caja (+)</option>
              <option value="cash_out">Egreso / Retiro (-)</option>
            </select>
          </div>
          <div class="form-group">
            <label>Monto</label>
            <input type="number" id="cmAmount" min="0.5" step="0.5" required />
          </div>
        </div>
        <div class="form-group">
          <label>Motivo / Concepto</label>
          <input type="text" id="cmConcept" placeholder="Ej. Pago proveedor hielo / cambio" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Registrar Movimiento</button>
      </form>
    `);
    $("#formCashMove").addEventListener("submit", (e) => {
      e.preventDefault();
      const type = $("#cmType").value;
      const amount = Number($("#cmAmount").value || 0);
      const concept = $("#cmConcept").value.trim();
      const tx = {
        id: AppStore.uid("tx"),
        shiftId: shift.id,
        type,
        concept: (type === "cash_in" ? "Ingreso: " : "Egreso: ") + concept,
        method: "Efectivo",
        amount,
        discountAmount: 0,
        items: [],
        tableId: null,
        userId: currentUser.id,
        userName: currentUser.name,
        createdAt: Date.now()
      };
      AppStore.state.transactions.unshift(tx);
      AppStore.addAudit({
        type: "CASH",
        userId: currentUser.id,
        userName: currentUser.name,
        message: `${tx.concept} (${AppStore.formatMoney(amount)})`
      });
      closeModal();
      toast("Movimiento registrado en caja");
      renderCurrentView();
    });
  }

  function openTableOrdersModal() {
    if (!hasRole(["admin", "cajero"])) return toast("Solo Cajero o Administrador gestionan pedidos.", "danger");
    const pending = (AppStore.state.tableOrders || []).filter((o) => o.status === "pending");
    showModal("🛎️ Pedidos Entrantes desde TV / QR", pending.length
      ? pending.map((ord) => `
        <div class="order-card-v2">
          <div>
            <strong>${AppStore.escHtml(ord.tableName)}</strong>
            <div style="font-size:0.82rem;color:var(--text-muted)">${ord.items.map((i) => `${i.qty}x ${AppStore.escHtml(i.name)}`).join(", ")}</div>
            <div style="font-size:0.74rem;color:var(--text-muted)">${AppStore.formatTime(ord.createdAt)}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-xs btn-primary" data-ord-accept="${ord.id}">✓ Cargar a Mesa</button>
            <button class="btn btn-xs btn-ghost" data-ord-reject="${ord.id}">✕</button>
          </div>
        </div>
      `).join("")
      : `<div class="muted-text">No hay pedidos pendientes desde las TVs de mesas.</div>`
    );

    $$("[data-ord-accept]").forEach((b) => b.addEventListener("click", () => {
      const ord = (AppStore.state.tableOrders || []).find((x) => x.id === b.dataset.ordAccept);
      if (!ord) return;
      const tbl = AppStore.state.tables.find((t) => t.id === ord.tableId);
      if (!tbl || !tbl.session) {
        toast(`La mesa ${ord.tableName} no tiene sesión abierta actualmente.`, "warn");
        return;
      }
      for (const it of ord.items) {
        const prod = AppStore.state.inventory.find((p) => p.id === it.productId);
        if (!prod || prod.stock < it.qty) {
          toast(`Stock insuficiente para ${it.name}.`, "danger");
          return;
        }
      }
      ord.items.forEach((it) => {
        const prod = AppStore.state.inventory.find((p) => p.id === it.productId);
        prod.stock -= it.qty;
        const ex = tbl.session.items.find((x) => x.productId === prod.id);
        if (ex) ex.qty += it.qty;
        else tbl.session.items.push({ ...it });
        AppStore.state.kardex.unshift({
          id: AppStore.uid("kar"),
          productId: prod.id,
          productName: prod.name,
          type: "Salida Mesa (TV)",
          qty: -it.qty,
          stockAfter: prod.stock,
          note: `Pedido TV -> ${tbl.name}`,
          userName: currentUser.name,
          createdAt: Date.now()
        });
      });
      ord.status = "accepted";
      AppStore.addAudit({ type: "TABLE", tableId: tbl.id, userId: currentUser.id, userName: currentUser.name, message: `Pedido TV cargado a ${tbl.name}` });
      closeModal();
      updateTableOrdersBadge();
      toast(`Pedido cargado a ${tbl.name}`);
      renderCurrentView();
    }));

    $$("[data-ord-reject]").forEach((b) => b.addEventListener("click", () => {
      const ord = (AppStore.state.tableOrders || []).find((x) => x.id === b.dataset.ordReject);
      if (ord) ord.status = "rejected";
      AppStore.save();
      updateTableOrdersBadge();
      openTableOrdersModal();
    }));
  }

  function openCashPartialXModal() {
    if (!hasRole(["admin", "cajero"])) return toast("Sin permisos de caja.", "danger");
    const shift = AppStore.getActiveShift(currentUser ? currentUser.id : null);
    if (!shift) return toast("No hay un turno de caja abierto.", "warn");
    const m = computeShiftTotals(shift);
    showModal("📊 Corte X — Arqueo Parcial (Sin Cerrar Turno)", `
      <div style="background:var(--bg-elevated);padding:12px;border-radius:10px;margin-bottom:14px">
        <div class="summary-row"><span>Cajero</span><strong>${AppStore.escHtml(shift.userName)}</strong></div>
        <div class="summary-row"><span>Apertura</span><span>${AppStore.formatDateTime(shift.openedAt)}</span></div>
        <div class="summary-row"><span>Fondo Inicial</span><span>${AppStore.formatMoney(shift.openingCash)}</span></div>
        <div class="summary-row"><span>Ventas Efectivo</span><span>${AppStore.formatMoney(m.cashSales)}</span></div>
        <div class="summary-row"><span>Tarjeta</span><span>${AppStore.formatMoney(m.cardSales)}</span></div>
        <div class="summary-row"><span>Transferencia / QR</span><span>${AppStore.formatMoney(m.transferSales)}</span></div>
        <div class="summary-row"><span>Ingresos / Egresos</span><span>+${AppStore.formatMoney(m.cashIn)} / -${AppStore.formatMoney(m.cashOut)}</span></div>
        <div class="summary-row total" style="margin-top:8px"><span>Efectivo Esperado en Caja</span><strong>${AppStore.formatMoney(m.expectedCash)}</strong></div>
      </div>
      <button type="button" id="btnPrintPartialX" class="btn btn-primary btn-block">🖨️ Imprimir Corte X</button>
    `);
    $("#btnPrintPartialX").addEventListener("click", () => {
      printShiftReport({ ...shift, closedAt: Date.now(), countedCash: m.expectedCash, difference: 0, notes: "CORTE X PARCIAL (TURNO ABIERTO)" }, m);
    });
  }

  function openCashCloseModal() {
    if (!hasRole(["admin", "cajero"])) return toast("Sin permisos para cerrar caja.", "danger");
    const shift = AppStore.getActiveShift(currentUser ? currentUser.id : null);
    if (!shift) {
      toast("No hay un turno de caja abierto.", "warn");
      return;
    }
    const activeTables = AppStore.state.tables.filter((t) => t.status === "occupied" || t.status === "paused");
    const m = computeShiftTotals(shift);
    showModal("🧾 Corte / Arqueo y Cierre de Caja", `
      ${activeTables.length ? `
        <div style="background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.45);padding:10px;border-radius:8px;margin-bottom:12px;font-size:0.86rem;">
          ⚠️ <strong>Atención:</strong> Hay <strong>${activeTables.length}</strong> mesa(s) activa(s) sin cobrar (${activeTables.map((t) => AppStore.escHtml(t.name)).join(", ")}).
        </div>
      ` : ""}
      <div style="background:var(--bg-elevated);padding:12px;border-radius:10px;margin-bottom:14px">
        <div class="summary-row"><span>Cajero</span><strong>${AppStore.escHtml(shift.userName)}</strong></div>
        <div class="summary-row"><span>Apertura</span><span>${AppStore.formatDateTime(shift.openedAt)}</span></div>
        <div class="summary-row"><span>Fondo Inicial</span><span>${AppStore.formatMoney(shift.openingCash)}</span></div>
        <div class="summary-row"><span>Ventas en Efectivo</span><span>${AppStore.formatMoney(m.cashSales)}</span></div>
        <div class="summary-row"><span>Tarjeta / Transferencia</span><span>${AppStore.formatMoney(m.cardSales + m.transferSales)}</span></div>
        <div class="summary-row"><span>Ingresos / Egresos</span><span>+${AppStore.formatMoney(m.cashIn)} / -${AppStore.formatMoney(m.cashOut)}</span></div>
        <div class="summary-row total" style="margin-top:8px"><span>Efectivo Esperado</span><strong>${AppStore.formatMoney(m.expectedCash)}</strong></div>
      </div>
      <form id="formCloseShift">
        <div class="form-group">
          <label>Efectivo Contado Físicamente</label>
          <input type="number" id="csCounted" value="${m.expectedCash}" step="0.01" min="0" required />
        </div>
        <div class="summary-row" style="margin-bottom:12px">
          <span>Diferencia (Sobrante / Faltante):</span>
          <strong id="csDiff">${AppStore.formatMoney(0)}</strong>
        </div>
        <div class="form-group">
          <label>Notas del Cierre</label>
          <input type="text" id="csNotes" placeholder="Opcional" />
        </div>
        ${activeTables.length ? `
          <label style="display:flex;align-items:center;gap:8px;font-size:0.84rem;margin-bottom:12px;cursor:pointer;">
            <input type="checkbox" id="csConfirmActiveTables" required />
            Confirmo cerrar mi turno dejando mesas activas para el siguiente cajero
          </label>
        ` : ""}
        <button type="submit" class="btn btn-warning btn-block btn-lg">Cerrar Turno e Imprimir Reporte Z</button>
      </form>
    `);

    $("#csCounted").addEventListener("input", () => {
      const counted = Number($("#csCounted").value || 0);
      const diff = Number((counted - m.expectedCash).toFixed(2));
      const diffEl = $("#csDiff");
      diffEl.textContent = (diff >= 0 ? "+" : "") + AppStore.formatMoney(diff);
      diffEl.style.color = diff === 0 ? "var(--emerald)" : (diff > 0 ? "var(--info)" : "var(--danger)");
    });

    $("#formCloseShift").addEventListener("submit", (e) => {
      e.preventDefault();
      const counted = Number($("#csCounted").value || 0);
      const diff = Number((counted - m.expectedCash).toFixed(2));
      shift.closedAt = Date.now();
      shift.expectedCash = m.expectedCash;
      shift.countedCash = counted;
      shift.difference = diff;
      shift.status = "closed";
      shift.notes = $("#csNotes").value.trim() || shift.notes;

      AppStore.addAudit({
        type: "CASH",
        userId: currentUser.id,
        userName: currentUser.name,
        message: `Cierre de caja. Esperado: ${AppStore.formatMoney(m.expectedCash)}, Contado: ${AppStore.formatMoney(counted)}, Dif: ${AppStore.formatMoney(diff)}`
      });
      closeModal();
      toast("Turno cerrado correctamente");
      renderCurrentView();
      printShiftReport(shift, m);
    });
  }

  // ---------- INVENTARIO ----------
  function renderInventory() {
    if (!hasRole(["admin", "cajero"])) return;

    const cats = [...new Set(AppStore.state.inventory.map((p) => p.category))];
    const catSel = $("#invCatFilter");
    const prev = catSel.value;
    catSel.innerHTML = `<option value="all">Todas las categorías</option>` +
      cats.map((c) => `<option value="${AppStore.escHtml(c)}">${AppStore.escHtml(c)}</option>`).join("");
    if (cats.includes(prev)) catSel.value = prev;

    const q = ($("#invSearch").value || "").toLowerCase();
    const cat = catSel.value;
    const onlyLow = $("#invOnlyLowStock").checked;

    const items = AppStore.state.inventory.filter((p) =>
      (cat === "all" || p.category === cat) &&
      (!onlyLow || p.stock <= p.minStock) &&
      (p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q))
    );

    const isAdmin = hasRole(["admin"]);
    $("#inventoryTableBody").innerHTML = items.map((p) => {
      const badgeCls = p.stock <= 0 ? "out" : (p.stock <= p.minStock ? "low" : "ok");
      const badgeTxt = p.stock <= 0 ? "Agotado" : (p.stock <= p.minStock ? "Stock Bajo" : "Óptimo");
      return `
        <tr>
          <td><code>${AppStore.escHtml(p.sku)}</code></td>
          <td><strong>${AppStore.escHtml(p.name)}</strong></td>
          <td>${AppStore.escHtml(p.category)}</td>
          ${isAdmin ? `<td>${AppStore.formatMoney(p.cost)}</td>` : ""}
          <td><strong>${AppStore.formatMoney(p.price)}</strong></td>
          <td><strong>${p.stock}</strong> ${AppStore.escHtml(p.unit)}</td>
          <td>${p.minStock}</td>
          <td><span class="badge ${badgeCls}">${badgeTxt}</span></td>
          ${isAdmin ? `<td>
            <button class="btn btn-xs btn-secondary" data-inv-restock="${p.id}">+ Entrada</button>
            <button class="btn btn-xs btn-ghost" data-inv-edit="${p.id}">Editar</button>
          </td>` : ""}
        </tr>
      `;
    }).join("");

    if (isAdmin) {
      $$("[data-inv-restock]").forEach((b) => b.addEventListener("click", () => openInventoryMoveModal(b.dataset.invRestock)));
      $$("[data-inv-edit]").forEach((b) => b.addEventListener("click", () => openProductModal(b.dataset.invEdit)));
    }

    $("#kardexTableBody").innerHTML = AppStore.state.kardex.slice(0, 35).map((k) => `
      <tr>
        <td>${AppStore.formatDateTime(k.createdAt)}</td>
        <td><strong>${AppStore.escHtml(k.productName)}</strong></td>
        <td>${AppStore.escHtml(k.type)}</td>
        <td style="color:${k.qty >= 0 ? "var(--emerald)" : "var(--danger)"};font-weight:700">${k.qty >= 0 ? "+" : ""}${k.qty}</td>
        <td>${k.stockAfter}</td>
        <td>${AppStore.escHtml(k.note)}</td>
        <td>${AppStore.escHtml(k.userName)}</td>
      </tr>
    `).join("");
  }

  function openProductModal(productId) {
    if (!hasRole(["admin"])) return toast("Solo Administrador puede crear o editar productos.", "danger");
    const prod = productId ? AppStore.state.inventory.find((p) => p.id === productId) : null;
    showModal(prod ? "✏️ Editar Producto" : "📦 Nuevo Producto", `
      <form id="formProduct">
        <div class="form-row-2">
          <div class="form-group"><label>SKU / Código</label><input type="text" id="npSku" value="${prod ? AppStore.escHtml(prod.sku) : ""}" required /></div>
          <div class="form-group"><label>Categoría</label><input type="text" id="npCat" value="${prod ? AppStore.escHtml(prod.category) : "Bebidas"}" required /></div>
        </div>
        <div class="form-group"><label>Nombre del Producto</label><input type="text" id="npName" value="${prod ? AppStore.escHtml(prod.name) : ""}" required /></div>
        <div class="form-row-2">
          <div class="form-group"><label>Costo Compra</label><input type="number" id="npCost" step="0.1" value="${prod ? prod.cost : 1}" required /></div>
          <div class="form-group"><label>Precio Venta</label><input type="number" id="npPrice" step="0.1" value="${prod ? prod.price : 3}" required /></div>
        </div>
        <div class="form-row-2">
          <div class="form-group"><label>Stock Actual</label><input type="number" id="npStock" value="${prod ? prod.stock : 10}" ${prod ? "disabled" : ""} required /></div>
          <div class="form-group"><label>Stock Mínimo Alerta</label><input type="number" id="npMin" value="${prod ? prod.minStock : 5}" required /></div>
        </div>
        <div class="form-group"><label>Unidad</label><input type="text" id="npUnit" value="${prod ? AppStore.escHtml(prod.unit) : "und"}" required /></div>
        <button type="submit" class="btn btn-primary btn-block">Guardar Producto</button>
      </form>
    `);
    $("#formProduct").addEventListener("submit", (e) => {
      e.preventDefault();
      if (prod) {
        prod.sku = $("#npSku").value.trim();
        prod.category = $("#npCat").value.trim();
        prod.name = $("#npName").value.trim();
        prod.cost = Number($("#npCost").value);
        prod.price = Number($("#npPrice").value);
        prod.minStock = parseInt($("#npMin").value, 10);
        prod.unit = $("#npUnit").value.trim();
        AppStore.addAudit({ type: "INVENTORY", userId: currentUser.id, userName: currentUser.name, message: `Edición producto ${prod.name}` });
      } else {
        const stock = parseInt($("#npStock").value, 10);
        const newP = {
          id: AppStore.uid("p"),
          sku: $("#npSku").value.trim(),
          category: $("#npCat").value.trim(),
          name: $("#npName").value.trim(),
          cost: Number($("#npCost").value),
          price: Number($("#npPrice").value),
          stock,
          minStock: parseInt($("#npMin").value, 10),
          unit: $("#npUnit").value.trim()
        };
        AppStore.state.inventory.push(newP);
        AppStore.state.kardex.unshift({
          id: AppStore.uid("kar"),
          productId: newP.id,
          productName: newP.name,
          type: "Stock Inicial",
          qty: stock,
          stockAfter: stock,
          note: "Alta de producto",
          userName: currentUser.name,
          createdAt: Date.now()
        });
      }
      AppStore.save();
      closeModal();
      toast("Producto guardado");
      renderCurrentView();
    });
  }

  function openInventoryMoveModal(preProductId) {
    showModal("📦 Movimiento / Ajuste de Stock", `
      <form id="formInvMove">
        <div class="form-group">
          <label>Producto</label>
          <select id="imProd">
            ${AppStore.state.inventory.map((p) => `<option value="${p.id}" ${p.id === preProductId ? "selected" : ""}>${AppStore.escHtml(p.name)} (Stock: ${p.stock} · Costo: ${AppStore.formatMoney(p.cost)})</option>`).join("")}
          </select>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Tipo de Movimiento</label>
            <select id="imType">
              <option value="in">Entrada / Compra (+)</option>
              <option value="out">Merma / Ajuste Salida (-)</option>
            </select>
          </div>
          <div class="form-group">
            <label>Cantidad</label>
            <input type="number" id="imQty" min="1" value="10" required />
          </div>
        </div>
        <div id="imCashBox" class="mixed-pay-box">
          <div class="form-row-2">
            <div class="form-group">
              <label>Pago de Recepción</label>
              <select id="imCashMode">
                <option value="none">Ingreso sin descuento de caja</option>
                <option value="cash_out">Descontar de Caja (Egreso)</option>
              </select>
            </div>
            <div class="form-group hidden" id="imPurchaseCostGroup">
              <label>Monto a Descontar de Caja</label>
              <input type="number" id="imPurchaseCost" min="0" step="0.01" value="0" />
            </div>
          </div>
        </div>
        <div class="form-group">
          <label>Motivo / Factura</label>
          <input type="text" id="imNote" placeholder="Ej. Compra proveedor / Rotura" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Aplicar al Inventario</button>
      </form>
    `);

    const syncInvCashUI = () => {
      const isIn = $("#imType").value === "in";
      $("#imCashBox").classList.toggle("hidden", !isIn);
      const useCash = isIn && $("#imCashMode").value === "cash_out";
      $("#imPurchaseCostGroup").classList.toggle("hidden", !useCash);
      const prod = AppStore.state.inventory.find((p) => p.id === $("#imProd").value);
      const qty = Math.max(0, parseInt($("#imQty").value || "0", 10));
      if (prod && useCash) {
        $("#imPurchaseCost").value = Number((prod.cost * qty).toFixed(2));
      }
    };
    $("#imType").addEventListener("change", syncInvCashUI);
    $("#imCashMode").addEventListener("change", syncInvCashUI);
    $("#imProd").addEventListener("change", syncInvCashUI);
    $("#imQty").addEventListener("input", syncInvCashUI);

    $("#formInvMove").addEventListener("submit", (e) => {
      e.preventDefault();
      const prod = AppStore.state.inventory.find((p) => p.id === $("#imProd").value);
      const isIn = $("#imType").value === "in";
      const qty = parseInt($("#imQty").value, 10);
      if (!isIn && currentUser.role !== "admin") {
        toast("Solo el Administrador puede registrar mermas o ajustes negativos.", "danger");
        return;
      }
      if (!prod || qty <= 0) return;

      const useCash = isIn && $("#imCashMode").value === "cash_out";
      const cashAmt = useCash ? Number($("#imPurchaseCost").value || 0) : 0;
      let shift = null;
      if (useCash && cashAmt > 0) {
        shift = requireOpenShiftForCash();
        if (!shift) return;
      }

      const delta = isIn ? qty : -qty;
      prod.stock = Math.max(0, prod.stock + delta);
      const noteTxt = $("#imNote").value.trim();
      AppStore.state.kardex.unshift({
        id: AppStore.uid("kar"),
        productId: prod.id,
        productName: prod.name,
        type: isIn ? (useCash ? "Entrada Compra (Caja)" : "Entrada Sin Descuento") : "Merma / Ajuste",
        qty: delta,
        stockAfter: prod.stock,
        note: noteTxt,
        userName: currentUser.name,
        createdAt: Date.now()
      });

      if (useCash && cashAmt > 0 && shift) {
        AppStore.state.transactions.unshift({
          id: AppStore.uid("tx"),
          shiftId: shift.id,
          type: "cash_out",
          concept: `Compra Stock: ${qty}x ${prod.name} (${noteTxt})`,
          method: "Efectivo",
          amount: cashAmt,
          discountAmount: 0,
          items: [],
          tableId: null,
          userId: currentUser.id,
          userName: currentUser.name,
          createdAt: Date.now()
        });
      }

      AppStore.addAudit({
        type: "INVENTORY",
        userId: currentUser.id,
        userName: currentUser.name,
        message: `${isIn ? "Entrada" : "Ajuste/Merma"} ${delta}x ${prod.name}: ${noteTxt}${useCash && cashAmt > 0 ? ` [Egreso Caja ${AppStore.formatMoney(cashAmt)}]` : ""}`
      });
      closeModal();
      toast(useCash && cashAmt > 0 ? `Stock actualizado y descontado ${AppStore.formatMoney(cashAmt)} de caja` : "Stock actualizado");
      renderCurrentView();
    });
  }

  // ---------- CÁMARAS CCTV & AUDITORÍAS ESPECÍFICAS ----------
  function renderCameras() {
    if (!hasRole(["admin"])) return;

    const grid = $("#camerasGrid");
    grid.className = "cameras-grid layout-" + camLayout;
    grid.innerHTML = AppStore.state.cameras.map((cam) => {
      const table = AppStore.state.tables.find((t) => t.id === cam.tableId);
      const calc = table && (table.status === "occupied" || table.status === "paused") ? AppStore.calculateTableCharge(table) : null;
      const rec = CameraEngine.isRecording(cam.id);
      const sourceLabel = cam.mode === "webcam" ? "Webcam USB" : (cam.mode === "url" ? "IP/HTTP" : (cam.mode === "video" ? "Video Local" : "Simulador CCTV"));

      return `
        <div class="cam-card ${cam.unauthorizedActivity ? "alert-ring" : ""}">
          <div class="cam-viewport">
            <canvas id="camCanvas_${cam.id}" width="420" height="236"></canvas>
            <div class="cam-hud-top">
              <span class="cam-rec-pill"><span class="rec-dot"></span> ${AppStore.escHtml(cam.name)}</span>
              <span class="cam-rec-pill" id="camTime_${cam.id}">${new Date().toLocaleTimeString("es-ES")}</span>
            </div>
            <div class="cam-hud-bottom">
              <span>${table ? AppStore.escHtml(table.name) : "Sin mesa"}</span>
              <span class="badge ${table ? table.status : "maintenance"}">
                ${table ? STATUS_LABELS[table.status] : "N/A"} ${calc ? "· " + AppStore.formatMoney(calc.subtotal) : ""}
              </span>
            </div>
          </div>
          <div class="cam-controls">
            <span class="cam-source-tag">Fuente: <strong>${sourceLabel}</strong></span>
            <div class="btn-group">
              <button class="btn btn-xs btn-secondary" data-cam-snap="${cam.id}" title="Capturar evidencia con sello de agua">📸 Capturar</button>
              <button class="btn btn-xs ${rec ? "btn-danger" : "btn-ghost"}" data-cam-rec="${cam.id}" title="Grabar clip WebM de auditoría">${rec ? "⏹ Detener" : "⏺ Grabar"}</button>
              <button class="btn btn-xs btn-ghost" data-cam-cfg="${cam.id}" title="Conectar Webcam real, URL IP o Video">⚙️ Fuente</button>
              ${cam.unauthorizedActivity ? `<button class="btn btn-xs btn-warning" data-cam-clear="${cam.id}">✓ Validar Alerta</button>` : ""}
            </div>
          </div>
        </div>
      `;
    }).join("");

    $$("[data-cam-snap]").forEach((b) => b.addEventListener("click", () => {
      const camId = b.dataset.camSnap;
      openSnapshotNoteModal(camId);
    }));
    $$("[data-cam-rec]").forEach((b) => b.addEventListener("click", () => {
      const started = CameraEngine.toggleRecording(b.dataset.camRec, currentUser.name, () => renderCameras());
      if (started === null) {
        toast("Este navegador no soporta MediaRecorder sobre canvas.", "warn");
      } else {
        toast(started ? "Grabando clip de auditoría..." : "Grabación finalizada y descargada");
        renderCameras();
      }
    }));
    $$("[data-cam-cfg]").forEach((b) => b.addEventListener("click", () => openCameraSourceModal(b.dataset.camCfg)));
    $$("[data-cam-clear]").forEach((b) => b.addEventListener("click", () => {
      const cam = AppStore.state.cameras.find((c) => c.id === b.dataset.camClear);
      if (cam) {
        cam.unauthorizedActivity = false;
        AppStore.addAudit({
          type: "CAMERA_ALERT",
          tableId: cam.tableId,
          cameraId: cam.id,
          userId: currentUser.id,
          userName: currentUser.name,
          message: `Alerta CCTV en ${cam.name} revisada y validada por ${currentUser.name}`
        });
        renderCurrentView();
      }
    }));

    // Evidence Gallery (con carga desde IndexedDB si aplica)
    const evCount = AppStore.state.evidences.length;
    $("#evidenceCountTag").textContent = evCount + (evCount === 1 ? " evidencia" : " evidencias");
    $("#auditEvidenceGallery").innerHTML = AppStore.state.evidences.length
      ? AppStore.state.evidences.map((ev) => `
        <div class="evidence-card">
          ${ev.dataUrl
            ? `<img src="${ev.dataUrl}" alt="${AppStore.escHtml(ev.cameraName)}" data-view-ev="${ev.id}" />`
            : `<img id="evImg_${ev.id}" src="" alt="${AppStore.escHtml(ev.cameraName)}" data-view-ev="${ev.id}" style="background:#090d12;min-height:90px" />`}
          <div class="evidence-meta">
            <strong>${AppStore.escHtml(ev.tableName)}</strong>
            <span style="color:var(--text-muted)">${AppStore.escHtml(ev.note)}</span>
            <span style="color:var(--text-muted);font-size:0.7rem">${AppStore.formatDateTime(ev.createdAt)}</span>
            <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
              <a id="evDl_${ev.id}" href="${ev.dataUrl || "#"}" download="evidencia_${ev.id}.jpg" class="btn btn-xs btn-ghost ${ev.dataUrl ? "" : "hidden"}">⬇️ Descargar</a>
              ${hasRole(["admin"]) ? `<button type="button" class="btn btn-xs btn-danger" data-del-ev="${ev.id}">🗑️ Eliminar</button>` : ""}
            </div>
          </div>
        </div>
      `).join("")
      : `<div class="muted-text">Aún no hay capturas de evidencia. Usa "📸 Capturar" en cualquier cámara.</div>`;

    if (typeof EvidenceDB !== "undefined") {
      AppStore.state.evidences.forEach((ev) => {
        if (!ev.dataUrl && ev.inIndexedDb) {
          EvidenceDB.get(ev.id).then((url) => {
            if (!url) return;
            const img = document.getElementById("evImg_" + ev.id);
            const dl = document.getElementById("evDl_" + ev.id);
            if (img) img.src = url;
            if (dl) { dl.href = url; dl.classList.remove("hidden"); }
          });
        }
      });
    }

    $$("[data-del-ev]").forEach((btn) => btn.addEventListener("click", async () => {
      if (!hasRole(["admin"])) return toast("Solo Administrador puede eliminar evidencias.", "danger");
      const evId = btn.dataset.delEv;
      const ev = AppStore.state.evidences.find((e) => e.id === evId);
      if (!ev) return;
      AppStore.state.evidences = AppStore.state.evidences.filter((e) => e.id !== evId);
      if (typeof EvidenceDB !== "undefined") {
        await EvidenceDB.del(evId);
      }
      AppStore.addAudit({
        type: "CAMERA_ALERT",
        tableId: ev.tableId,
        cameraId: ev.cameraId,
        userId: currentUser.id,
        userName: currentUser.name,
        message: `Evidencia eliminada por falso positivo (${ev.tableName})`
      });
      toast("Fotografía eliminada de la bóveda");
      renderCameras();
    }));

    $$("[data-view-ev]").forEach((img) => img.addEventListener("click", async () => {
      const ev = AppStore.state.evidences.find((e) => e.id === img.dataset.viewEv);
      if (!ev) return;
      let srcUrl = ev.dataUrl;
      if (!srcUrl && ev.inIndexedDb && typeof EvidenceDB !== "undefined") {
        srcUrl = await EvidenceDB.get(ev.id);
      }
      showModal(`📸 Evidencia CCTV — ${ev.tableName}`, `
        ${srcUrl ? `<img src="${srcUrl}" style="width:100%;border-radius:10px;margin-bottom:10px" />` : `<p class="muted-text">Imagen no disponible en este equipo.</p>`}
        <p><strong>Cámara:</strong> ${AppStore.escHtml(ev.cameraName)}</p>
        <p><strong>Auditor:</strong> ${AppStore.escHtml(ev.capturedBy)}</p>
        <p><strong>Fecha/Hora:</strong> ${AppStore.formatDateTime(ev.createdAt)}</p>
        <p><strong>Observación:</strong> ${AppStore.escHtml(ev.note)}</p>
      `);
    }));

    // Audit Log Filters & Table
    const tblSel = $("#auditFilterTable");
    const prevTbl = tblSel.value;
    tblSel.innerHTML = `<option value="all">Todas las mesas</option>` +
      AppStore.state.tables.map((t) => `<option value="${t.id}">${AppStore.escHtml(t.name)}</option>`).join("");
    if (AppStore.state.tables.some((t) => t.id === prevTbl)) tblSel.value = prevTbl;

    const filterTbl = tblSel.value;
    const filterType = $("#auditFilterType").value;
    const logs = AppStore.state.auditLogs.filter((l) =>
      (filterTbl === "all" || l.tableId === filterTbl) &&
      (filterType === "all" || l.type === filterType)
    );

    $("#auditLogBody").innerHTML = logs.slice(0, 80).map((l) => {
      const tbl = AppStore.state.tables.find((t) => t.id === l.tableId);
      const badgeCls = l.type === "CAMERA_ALERT" ? "out" : (l.type === "CASH" ? "low" : "ok");
      return `
        <tr>
          <td>${AppStore.formatDateTime(l.createdAt)}</td>
          <td><span class="badge ${badgeCls}">${AppStore.escHtml(l.type)}</span></td>
          <td>${tbl ? AppStore.escHtml(tbl.name.split(" - ")[0]) : (l.cameraId || "General")}</td>
          <td>${AppStore.escHtml(l.userName)}</td>
          <td>${AppStore.escHtml(l.message)}</td>
        </tr>
      `;
    }).join("");
  }

  function openSnapshotNoteModal(camId) {
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    showModal(`📸 Capturar Evidencia — ${cam.name}`, `
      <form id="formSnapNote">
        <div class="form-group">
          <label>Motivo / Observación de Auditoría</label>
          <input type="text" id="snNote" value="Inspección visual de mesa y jugadores" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Guardar Captura en Bóveda</button>
      </form>
    `);
    $("#formSnapNote").addEventListener("submit", (e) => {
      e.preventDefault();
      CameraEngine.captureSnapshot(camId, currentUser.name, $("#snNote").value.trim());
      closeModal();
      toast("Evidencia fotográfica guardada en bóveda de auditoría");
      renderCurrentView();
    });
  }

  async function openCameraSourceModal(camId) {
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam) return;

    const hasMediaApi = Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function");
    let webcamOptions = `<option value="">Cámara por defecto del sistema</option>`;
    if (hasMediaApi && navigator.mediaDevices.enumerateDevices) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cams = devices.filter((d) => d.kind === "videoinput");
        webcamOptions += cams.map((d, i) => `<option value="${AppStore.escHtml(d.deviceId)}">${AppStore.escHtml(d.label || "Cámara USB #" + (i + 1))}</option>`).join("");
      } catch (_e) {}
    }

    const isHttpLan = window.location.protocol === "http:" && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1";
    const mediaWarnHtml = !hasMediaApi ? `
      <div style="background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.45);padding:10px;border-radius:8px;margin-bottom:10px;font-size:0.82rem;">
        ⚠️ <strong>Webcam bloqueada por seguridad del navegador</strong> en <code>${AppStore.escHtml(window.location.origin || "file://")}</code>.<br/>
        Para usar cámaras USB, abre la app en <strong><code>http://localhost:8128/index_v3.html</code></strong> en la PC donde está conectada la cámara${isHttpLan ? ` <button type="button" id="btnSwitchLocalhostCam" class="btn btn-xs btn-primary" style="margin-top:6px;">Abrir en localhost</button>` : "."}
      </div>
    ` : "";

    showModal(`⚙️ Configurar Fuente — ${cam.name}`, `
      <div class="form-group">
        <label>Tipo de Fuente de Video</label>
        <select id="csMode">
          <option value="sim" ${cam.mode === "sim" ? "selected" : ""}>Simulador CCTV Mesa de Billar</option>
          <option value="webcam" ${cam.mode === "webcam" ? "selected" : ""}>Cámara Física / Webcam USB (En vivo)</option>
          <option value="url" ${cam.mode === "url" ? "selected" : ""}>Cámara IP (URL Snapshot / MJPEG HTTP)</option>
          <option value="video" ${cam.mode === "video" ? "selected" : ""}>Archivo de Video Local (MP4 / WebM)</option>
        </select>
      </div>
      <div id="csWebcamBox" class="form-group ${cam.mode === "webcam" ? "" : "hidden"}">
        ${mediaWarnHtml}
        <label>Seleccionar Dispositivo de Cámara</label>
        <select id="csDevice">${webcamOptions}</select>
      </div>
      <div id="csUrlBox" class="form-group ${cam.mode === "url" ? "" : "hidden"}">
        <label>URL de Imagen / Stream HTTP</label>
        <input type="url" id="csUrl" value="${AppStore.escHtml(cam.url || "")}" placeholder="http://192.168.1.50:8080/shot.jpg" />
      </div>
      <div id="csVideoBox" class="form-group ${cam.mode === "video" ? "" : "hidden"}">
        <label>Subir Clip de Video de Cámara</label>
        <input type="file" id="csFile" accept="video/*" />
      </div>
      <button id="btnApplyCamSource" class="btn btn-primary btn-block">Aplicar Fuente a Cámara</button>
    `);

    $("#csMode").addEventListener("change", () => {
      const m = $("#csMode").value;
      $("#csWebcamBox").classList.toggle("hidden", m !== "webcam");
      $("#csUrlBox").classList.toggle("hidden", m !== "url");
      $("#csVideoBox").classList.toggle("hidden", m !== "video");
    });
    const switchLocalBtn = document.getElementById("btnSwitchLocalhostCam");
    if (switchLocalBtn) {
      switchLocalBtn.addEventListener("click", () => {
        window.location.href = `http://localhost:${window.location.port || 8128}/index_v3.html`;
      });
    }

    $("#btnApplyCamSource").addEventListener("click", async () => {
      const m = $("#csMode").value;
      try {
        if (m === "sim") {
          CameraEngine.setSimSource(camId);
        } else if (m === "webcam") {
          await CameraEngine.setWebcamSource(camId, $("#csDevice").value);
        } else if (m === "url") {
          const url = $("#csUrl").value.trim();
          if (!url) return toast("Ingresa una URL válida", "warn");
          CameraEngine.setUrlSource(camId, url);
        } else if (m === "video") {
          const file = $("#csFile").files[0];
          if (!file) return toast("Selecciona un archivo de video", "warn");
          CameraEngine.setVideoFileSource(camId, file);
        }
        AppStore.addAudit({ type: "TABLE", tableId: cam.tableId, cameraId: cam.id, userId: currentUser.id, userName: currentUser.name, message: `Fuente de cámara ${cam.name} cambiada a ${m}` });
        closeModal();
        toast("Fuente de cámara actualizada");
        renderCurrentView();
      } catch (err) {
        toast("No se pudo conectar la cámara: " + err.message, "danger");
      }
    });
  }

  function runAuditScan() {
    if (!hasRole(["admin"])) return toast("Solo Administrador puede ejecutar auditoría.", "danger");
    let issues = 0;
    AppStore.state.cameras.forEach((cam) => {
      const table = AppStore.state.tables.find((t) => t.id === cam.tableId);
      if (cam.unauthorizedActivity && table && table.status !== "occupied") {
        issues++;
      }
    });
    if (issues === 0) {
      toast("Escaneo completado: todas las mesas coinciden con sus cámaras.", "ok");
    } else {
      toast(`¡Atención! Se detectaron ${issues} discrepancia(s) entre mesas y cámaras.`, "danger");
    }
    renderCurrentView();
  }

  function simulateUnauthorizedActivity() {
    if (!hasRole(["admin"])) return toast("Solo Administrador puede simular alertas CCTV.", "danger");
    const candidate = AppStore.state.tables.find((t) => t.status === "available" || t.status === "paused");
    if (!candidate) {
      toast("Todas las mesas están ocupadas actualmente.", "warn");
      return;
    }
    const cam = AppStore.state.cameras.find((c) => c.id === candidate.cameraId);
    if (!cam) return;
    cam.unauthorizedActivity = true;
    global.onCameraDiscrepancyDetected(cam, candidate);
    renderCurrentView();
  }

  global.onCameraDiscrepancyDetected = function (cam, table) {
    AppStore.addAudit({
      type: "CAMERA_ALERT",
      tableId: table.id,
      cameraId: cam.id,
      userName: "Auditoría CCTV Automática",
      message: `ALERTA: Movimiento detectado en ${cam.name} mientras ${table.name} figura como ${STATUS_LABELS[table.status].toUpperCase()}`
    });
    // Auto-capturar evidencia tras un breve instante para que el frame muestre la alerta
    setTimeout(() => {
      CameraEngine.captureSnapshot(cam.id, "Auditoría CCTV Automática", `Captura automática por actividad sin cobro en ${table.name}`);
      updateTopBadges();
      if (currentView === "cameras") renderCameras();
    }, 220);
    SoundEngine.playAlert("cctv");
    toast(`⚠ Alerta CCTV en ${table.name}: actividad sin registro de cobro!`, "danger");
  };

  // ---------- ADMINISTRACIÓN ----------
  function renderAdmin() {
    if (!hasRole(["admin"])) return;

    const cfg = AppStore.state.settings;
    $("#cfgClubName").value = cfg.clubName;
    $("#cfgCurrency").value = cfg.currency;
    $("#cfgBillingMode").value = cfg.billingMode;
    $("#cfgMinBillingMinutes").value = cfg.minBillingMinutes || 15;
    $("#cfgMaxCashierDiscount").value = cfg.maxCashierDiscount;
    $("#cfgNightStart").value = cfg.nightStart;
    $("#cfgNightMultiplier").value = cfg.nightMultiplier;
    $("#cfgWeekendRatePct").value = cfg.weekendRatePct || 0;
    $("#cfgTaxLabel").value = cfg.taxLabel || "IVA";
    $("#cfgTaxRatePct").value = cfg.taxRatePct || 0;
    $("#cfgEnableTips").value = cfg.enableTips !== false ? "true" : "false";
    $("#cfgLanServerUrl").value = cfg.lanServerUrl || "";
    $("#cfgHappyHourEnabled").value = cfg.happyHourEnabled ? "true" : "false";
    $("#cfgHappyHourStart").value = cfg.happyHourStart || "16:00";
    $("#cfgHappyHourEnd").value = cfg.happyHourEnd || "19:00";
    $("#cfgHappyHourDiscount").value = cfg.happyHourDiscount || 20;
    applyClubBranding();

    $("#cfgAppsScriptUrl").value = cfg.appsScriptUrl || "";
    $("#cfgSheetUrl").value = cfg.googleSheetUrl || "";
    $("#cfgAutoSync").checked = cfg.autoSync !== false;
    updateSyncStatusUI(CloudSync.getStatus());

    $("#adminUsersBody").innerHTML = AppStore.state.users.map((u) => `
      <tr>
        <td><code>${AppStore.escHtml(u.username)}</code></td>
        <td><strong>${AppStore.escHtml(u.name)}</strong></td>
        <td><span class="badge reserved">${u.role.toUpperCase()}</span></td>
        <td>••••</td>
        <td><span class="badge ${u.active ? "ok" : "out"}">${u.active ? "Activo" : "Inactivo"}</span></td>
        <td>
          <button class="btn btn-xs btn-ghost" data-edit-user="${u.id}">Editar</button>
          ${u.username !== "admin" ? `<button class="btn btn-xs btn-ghost" data-toggle-user="${u.id}">${u.active ? "Desactivar" : "Activar"}</button>` : ""}
        </td>
      </tr>
    `).join("");

    $$("[data-edit-user]").forEach((b) => b.addEventListener("click", () => openUserModal(b.dataset.editUser)));
    $$("[data-toggle-user]").forEach((b) => b.addEventListener("click", () => {
      const u = AppStore.state.users.find((x) => x.id === b.dataset.toggleUser);
      if (u) {
        u.active = !u.active;
        AppStore.save();
        renderAdmin();
      }
    }));

    $("#adminTablesBody").innerHTML = AppStore.state.tables.map((t) => `
      <tr>
        <td><strong>${AppStore.escHtml(t.name)}</strong></td>
        <td>${AppStore.escHtml(t.type.toUpperCase())}</td>
        <td>${AppStore.formatMoney(t.ratePerHour)}</td>
        <td>${AppStore.escHtml(t.cameraId.toUpperCase())}</td>
        <td><span class="badge ${t.status}">${STATUS_LABELS[t.status]}</span></td>
        <td>
          <button class="btn btn-xs btn-ghost" data-edit-tbl="${t.id}">Editar</button>
        </td>
      </tr>
    `).join("");

    $$("[data-edit-tbl]").forEach((b) => b.addEventListener("click", () => openAdminTableModal(b.dataset.editTbl)));
  }

  function openUserModal(userId) {
    const user = userId ? AppStore.state.users.find((u) => u.id === userId) : null;
    showModal(user ? "👤 Editar Usuario" : "👤 Nuevo Usuario", `
      <form id="formAdminUser">
        <div class="form-row-2">
          <div class="form-group"><label>Usuario Login</label><input type="text" id="auUsername" value="${user ? AppStore.escHtml(user.username) : ""}" ${user ? "disabled" : ""} required /></div>
          <div class="form-group"><label>PIN de Acceso</label><input type="text" id="auPin" value="${user ? AppStore.escHtml(user.pin) : ""}" maxlength="8" required /></div>
        </div>
        <div class="form-group"><label>Nombre Completo</label><input type="text" id="auName" value="${user ? AppStore.escHtml(user.name) : ""}" required /></div>
        <div class="form-group">
          <label>Rol y Permisos</label>
          <select id="auRole">
            <option value="cajero" ${user && user.role === "cajero" ? "selected" : ""}>Cajero (Mesas, TVs, Recepción, POS, Caja)</option>
            <option value="recepcion" ${user && user.role === "recepcion" ? "selected" : ""}>Recepción (Mesas, Reservas, Espera, Clientes)</option>
            <option value="admin" ${user && user.role === "admin" ? "selected" : ""}>Administrador (Control Total)</option>
          </select>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Guardar Usuario</button>
      </form>
    `);
    $("#formAdminUser").addEventListener("submit", (e) => {
      e.preventDefault();
      const rawPin = $("#auPin").value.trim();
      const securePin = (typeof hashPin === "function" && !rawPin.startsWith("h3:")) ? hashPin(rawPin) : rawPin;
      if (user) {
        user.name = $("#auName").value.trim();
        if (rawPin && rawPin !== user.pin) user.pin = securePin;
        user.role = $("#auRole").value;
      } else {
        const uname = $("#auUsername").value.trim().toLowerCase();
        if (AppStore.state.users.some((u) => u.username === uname)) {
          toast("Ya existe un usuario con ese identificador.", "danger");
          return;
        }
        AppStore.state.users.push({
          id: AppStore.uid("u"),
          username: uname,
          name: $("#auName").value.trim(),
          pin: securePin,
          role: $("#auRole").value,
          active: true
        });
      }
      AppStore.save();
      closeModal();
      toast("Usuario guardado");
      renderAdmin();
    });
  }

  function openAdminTableModal(tableId) {
    if (!hasRole(["admin"])) return toast("Solo el Administrador puede crear o editar mesas.", "danger");
    const tbl = tableId ? AppStore.state.tables.find((t) => t.id === tableId) : null;
    showModal(tbl ? "🎱 Editar Mesa" : "🎱 Nueva Mesa de Billar", `
      <form id="formAdminTable">
        <div class="form-group"><label>Nombre de Mesa</label><input type="text" id="atName" value="${tbl ? AppStore.escHtml(tbl.name) : "Mesa 09 - Pool"}" required /></div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Zona / Sala</label>
            <input type="text" id="atZone" value="${tbl ? AppStore.escHtml(tbl.zone || "Salón Principal") : "Salón Principal"}" placeholder="Ej. Salón Principal, Zona VIP" required />
          </div>
          <div class="form-group"><label>Tarifa por Hora</label><input type="number" id="atRate" step="0.5" value="${tbl ? tbl.ratePerHour : 12}" required /></div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Tipo</label>
            <select id="atType">
              <option value="pool" ${tbl && tbl.type === "pool" ? "selected" : ""}>Pool Bola 8 / 9</option>
              <option value="carambola" ${tbl && tbl.type === "carambola" ? "selected" : ""}>Carambola 3 Bandas</option>
              <option value="snooker" ${tbl && tbl.type === "snooker" ? "selected" : ""}>Snooker</option>
            </select>
          </div>
          <div class="form-group"><label>Webhook Luz ON (Shelly/Sonoff)</label><input type="text" id="atRelayOn" value="${tbl ? AppStore.escHtml(tbl.relayOnUrl || "") : ""}" placeholder="Opcional http://..." /></div>
        </div>
        <div class="form-group"><label>Webhook Luz OFF (Shelly/Sonoff)</label><input type="text" id="atRelayOff" value="${tbl ? AppStore.escHtml(tbl.relayOffUrl || "") : ""}" placeholder="Opcional http://..." /></div>
        <button type="submit" class="btn btn-primary btn-block">Guardar Mesa</button>
      </form>
    `);
    $("#formAdminTable").addEventListener("submit", (e) => {
      e.preventDefault();
      if (tbl) {
        tbl.name = $("#atName").value.trim();
        tbl.type = $("#atType").value;
        tbl.zone = $("#atZone").value.trim() || "Salón Principal";
        tbl.ratePerHour = Number($("#atRate").value);
        tbl.relayOnUrl = $("#atRelayOn").value.trim();
        tbl.relayOffUrl = $("#atRelayOff").value.trim();
      } else {
        const newTblId = "t" + (AppStore.state.tables.length + 1) + "_" + Date.now().toString(36).slice(-3);
        const newCamId = "cam_" + newTblId;
        AppStore.state.tables.push({
          id: newTblId,
          name: $("#atName").value.trim(),
          type: $("#atType").value,
          zone: $("#atZone").value.trim() || "Salón Principal",
          ratePerHour: Number($("#atRate").value),
          relayOnUrl: $("#atRelayOn").value.trim(),
          relayOffUrl: $("#atRelayOff").value.trim(),
          status: "available",
          cameraId: newCamId,
          tvConfig: AppStore.defaultTvConfig(AppStore.state.tables.length + 1),
          session: null
        });
        AppStore.state.cameras.push({
          id: newCamId,
          name: "CAM-" + String(AppStore.state.cameras.length + 1).padStart(2, "0"),
          tableId: newTblId,
          mode: "sim",
          url: "",
          deviceId: "",
          unauthorizedActivity: false,
          lastMotionAt: null
        });
      }
      AppStore.save();
      closeModal();
      toast("Mesa guardada");
      renderCurrentView();
    });
  }

  // ---------- IMPRESIÓN Y EXPORTACIÓN ----------
  function printTicket(tx) {
    const logo = AppStore.state.settings.clubLogoDataUrl;
    const logoHtml = logo ? `<img src="${logo}" style="max-height:54px;max-width:140px;object-fit:contain;margin-bottom:4px;" /><br/>` : "";
    const itemsHtml = (tx.items || []).map((it) => `
      <div class="ticket-row"><span>${it.qty}x ${AppStore.escHtml(it.name)}</span><span>${AppStore.formatMoney(it.price * it.qty)}</span></div>
    `).join("");

    $("#printArea").innerHTML = `
      <div class="ticket-box">
        <div class="ticket-center">
          ${logoHtml}
          <strong>${AppStore.escHtml(AppStore.state.settings.clubName)}</strong><br/>
          <small>Comprobante de Operación</small><br/>
          <small>${AppStore.formatDateTime(tx.createdAt)}</small>
        </div>
        <div class="ticket-hr"></div>
        <div>Cajero: ${AppStore.escHtml(tx.userName)}</div>
        <div>Concepto: ${AppStore.escHtml(tx.concept)}</div>
        <div>Método: ${AppStore.escHtml(tx.method)}</div>
        <div class="ticket-hr"></div>
        ${itemsHtml}
        ${tx.discountAmount > 0 ? `<div class="ticket-row"><span>Descuento</span><span>-${AppStore.formatMoney(tx.discountAmount)}</span></div>` : ""}
        ${tx.taxAmount > 0 ? `<div class="ticket-row"><span>${AppStore.escHtml(AppStore.state.settings.taxLabel || "IVA")} incluido</span><span>${AppStore.formatMoney(tx.taxAmount)}</span></div>` : ""}
        ${tx.tipAmount > 0 ? `<div class="ticket-row"><span>Propina</span><span>${AppStore.formatMoney(tx.tipAmount)}</span></div>` : ""}
        <div class="ticket-row"><strong>TOTAL</strong><strong>${AppStore.formatMoney(tx.amount)}</strong></div>
        <div class="ticket-hr"></div>
        <div class="ticket-center"><small>¡Gracias por su preferencia!</small></div>
      </div>
    `;
    document.body.classList.remove("printing-full-report");
    window.print();
  }

  function printKitchenOrder(tableName, items) {
    const rows = (items || []).map((it) => `<div class="ticket-row"><strong>${it.qty}x</strong><span>${AppStore.escHtml(it.name)}</span></div>`).join("");
    $("#printArea").innerHTML = `
      <div class="ticket-box">
        <div class="ticket-center">
          <strong>COMANDA DE BARRA / COCINA</strong><br/>
          <strong>${AppStore.escHtml(tableName)}</strong><br/>
          <small>${AppStore.formatDateTime(Date.now())}</small>
        </div>
        <div class="ticket-hr"></div>
        ${rows}
      </div>
    `;
    document.body.classList.remove("printing-full-report");
    window.print();
  }

  function printShiftReport(shift, m) {
    const logo = AppStore.state.settings.clubLogoDataUrl;
    const logoHtml = logo ? `<img src="${logo}" style="max-height:48px;max-width:120px;object-fit:contain;margin-bottom:4px;" /><br/>` : "";
    $("#printArea").innerHTML = `
      <div class="ticket-box">
        <div class="ticket-center">
          ${logoHtml}
          <strong>${AppStore.escHtml(AppStore.state.settings.clubName)}</strong><br/>
          <strong>REPORTE Z — CIERRE DE CAJA</strong><br/>
          <small>${AppStore.formatDateTime(shift.closedAt)}</small>
        </div>
        <div class="ticket-hr"></div>
        <div class="ticket-row"><span>Cajero:</span><span>${AppStore.escHtml(shift.userName)}</span></div>
        <div class="ticket-row"><span>Apertura:</span><span>${AppStore.formatDateTime(shift.openedAt)}</span></div>
        <div class="ticket-hr"></div>
        <div class="ticket-row"><span>Fondo Inicial:</span><span>${AppStore.formatMoney(shift.openingCash)}</span></div>
        <div class="ticket-row"><span>Ventas Efectivo:</span><span>${AppStore.formatMoney(m.cashSales)}</span></div>
        <div class="ticket-row"><span>Tarjeta:</span><span>${AppStore.formatMoney(m.cardSales)}</span></div>
        <div class="ticket-row"><span>Transferencia:</span><span>${AppStore.formatMoney(m.transferSales)}</span></div>
        <div class="ticket-row"><span>Ingresos Extra:</span><span>${AppStore.formatMoney(m.cashIn)}</span></div>
        <div class="ticket-row"><span>Egresos:</span><span>-${AppStore.formatMoney(m.cashOut)}</span></div>
        <div class="ticket-hr"></div>
        <div class="ticket-row"><strong>Efectivo Esperado:</strong><strong>${AppStore.formatMoney(m.expectedCash)}</strong></div>
        <div class="ticket-row"><strong>Efectivo Contado:</strong><strong>${AppStore.formatMoney(shift.countedCash)}</strong></div>
        <div class="ticket-row"><strong>Diferencia:</strong><strong>${AppStore.formatMoney(shift.difference)}</strong></div>
      </div>
    `;
    document.body.classList.remove("printing-full-report");
    window.print();
  }

  function printAuditReport() {
    const rows = AppStore.state.auditLogs.slice(0, 60).map((l) => `
      <tr>
        <td>${AppStore.formatDateTime(l.createdAt)}</td>
        <td>${AppStore.escHtml(l.type)}</td>
        <td>${AppStore.escHtml(l.tableId || l.cameraId || "General")}</td>
        <td>${AppStore.escHtml(l.userName)}</td>
        <td>${AppStore.escHtml(l.message)}</td>
      </tr>
    `).join("");

    $("#printArea").innerHTML = `
      <div>
        <h2>${AppStore.escHtml(AppStore.state.settings.clubName)} — Reporte de Auditoría CCTV y Operaciones</h2>
        <p>Generado por: ${AppStore.escHtml(currentUser.name)} · ${AppStore.formatDateTime(Date.now())}</p>
        <table class="audit-print-table">
          <thead><tr><th>Fecha/Hora</th><th>Tipo</th><th>Mesa/Cam</th><th>Usuario</th><th>Detalle</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
    document.body.classList.add("printing-full-report");
    window.print();
    setTimeout(() => document.body.classList.remove("printing-full-report"), 1000);
  }

  function downloadCsv(filename, rows) {
    const csv = rows.map((r) => r.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // ---------- MODAL HELPERS ----------
  function showModal(title, html, wide) {
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = html;
    $("#modalDialog").classList.toggle("wide", Boolean(wide));
    $("#modalOverlay").classList.remove("hidden");
  }

  function closeModal() {
    $("#modalOverlay").classList.add("hidden");
    $("#modalBody").innerHTML = "";
  }

  // ---------- TELEVISORES POR MESA ----------
  function openTableTvModal(table) {
    const tv = table.tvConfig || AppStore.defaultTvConfig(1);
    const layouts = [
      { id: "split-left", label: "Video Izquierda + Consumo Derecha", cls: "split-left" },
      { id: "split-right", label: "Consumo Izquierda + Video Derecha", cls: "split-right" },
      { id: "top-bottom", label: "Video Arriba + Barra Consumo Abajo", cls: "top-bottom" },
      { id: "pip", label: "Video Completo + Tarjeta Flotante", cls: "pip" }
    ];

    showModal(`📺 Televisor Asignado — ${table.name}`, `
      <form id="formTableTv">
        <div class="form-row-2">
          <div class="form-group">
            <label>Nombre / Identificador del TV</label>
            <input type="text" id="tvNameInput" value="${AppStore.escHtml(tv.tvName || "TV " + table.name)}" required />
          </div>
          <div class="form-group">
            <label>Fuente de Video Musical</label>
            <select id="tvSourceInput">
              <option value="ambient" ${tv.sourceType === "ambient" ? "selected" : ""}>Visualizador Musical Lounge</option>
              <option value="youtube" ${tv.sourceType === "youtube" ? "selected" : ""}>Enlace YouTube / Playlist Musical</option>
              <option value="window" ${tv.sourceType === "window" ? "selected" : ""}>🪟 Ventana / App PC (Chrome, Brave, VLC...)</option>
              <option value="url" ${tv.sourceType === "url" ? "selected" : ""}>Stream / URL Video MP4 directo</option>
              <option value="local" ${tv.sourceType === "local" ? "selected" : ""}>Archivos Locales (elegir en ventana TV)</option>
              <option value="webcam" ${tv.sourceType === "webcam" ? "selected" : ""}>Capturadora HDMI / Entrada USB</option>
            </select>
          </div>
        </div>

        <div class="form-group">
          <label>Elige dónde se reproduce el Video Musical y el Detalle de Consumo:</label>
          <div class="layout-picker-grid" id="tvLayoutPicker">
            ${layouts.map((l) => `
              <button type="button" class="layout-opt ${tv.layout === l.id ? "active" : ""}" data-tv-layout="${l.id}">
                <div class="layout-preview ${l.cls}">
                  ${l.id === "split-right"
                    ? `<div class="lp-info">Consumo</div><div class="lp-video">Video</div>`
                    : `<div class="lp-video">Video Musical</div><div class="lp-info">Consumo</div>`}
                </div>
                <strong style="font-size:0.78rem">${l.label}</strong>
              </button>
            `).join("")}
          </div>
          <input type="hidden" id="tvLayoutHidden" value="${AppStore.escHtml(tv.layout || "split-left")}" />
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>URL de YouTube / Playlist / Video MP4</label>
            <input type="text" id="tvVideoUrlInput" value="${AppStore.escHtml(tv.videoUrl || "")}" placeholder="https://www.youtube.com/watch?v=..." />
          </div>
          <div class="form-group">
            <label>Esquina Tarjeta (si es Flotante)</label>
            <select id="tvPipCornerInput">
              <option value="bottom-right" ${tv.pipCorner === "bottom-right" ? "selected" : ""}>Abajo Derecha</option>
              <option value="bottom-left" ${tv.pipCorner === "bottom-left" ? "selected" : ""}>Abajo Izquierda</option>
              <option value="top-right" ${tv.pipCorner === "top-right" ? "selected" : ""}>Arriba Derecha</option>
              <option value="top-left" ${tv.pipCorner === "top-left" ? "selected" : ""}>Arriba Izquierda</option>
            </select>
          </div>
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Mensaje Promocional en Pantalla</label>
            <input type="text" id="tvPromoInput" value="${AppStore.escHtml(tv.promoText || "")}" />
          </div>
          <div class="form-group">
            <label>Código QR de Pedidos en TV</label>
            <select id="tvShowQrInput">
              <option value="true" ${tv.showQr !== false ? "selected" : ""}>Mostrar QR en pantalla TV</option>
              <option value="false" ${tv.showQr === false ? "selected" : ""}>Ocultar QR en TV</option>
            </select>
          </div>
        </div>

        <div class="form-group">
          <label>Recorte de Interfaz (si la fuente es Ventana / App PC)</label>
          <select id="tvWindowCropInput">
            <option value="auto" ${(tv.windowCropMode || "auto") === "auto" ? "selected" : ""}>✂️ Auto-Detectar Solo Video</option>
            <option value="browser" ${tv.windowCropMode === "browser" ? "selected" : ""}>✂️ Recorte Navegador (Sin Pestañas)</option>
            <option value="full" ${tv.windowCropMode === "full" ? "selected" : ""}>🪟 Ventana Completa</option>
          </select>
        </div>

        <div class="btn-group">
          <button type="submit" class="btn btn-primary" style="flex:1">💾 Guardar Configuración</button>
          <button type="button" id="btnLaunchTvWin" class="btn btn-secondary" style="flex:1">📺 Abrir Pantalla TV Ahora</button>
        </div>
      </form>
    `, true);

    $$("[data-tv-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$("[data-tv-layout]").forEach((x) => x.classList.remove("active"));
        btn.classList.add("active");
        $("#tvLayoutHidden").value = btn.dataset.tvLayout;
      });
    });

    function saveTvForm() {
      table.tvConfig = {
        tvName: $("#tvNameInput").value.trim() || "TV " + table.name,
        sourceType: $("#tvSourceInput").value,
        layout: $("#tvLayoutHidden").value,
        videoUrl: $("#tvVideoUrlInput").value.trim(),
        pipCorner: $("#tvPipCornerInput").value,
        windowCropMode: $("#tvWindowCropInput").value,
        showQr: $("#tvShowQrInput").value === "true",
        promoText: $("#tvPromoInput").value.trim(),
        deviceId: (table.tvConfig && table.tvConfig.deviceId) || ""
      };
      AppStore.save();
    }

    $("#formTableTv").addEventListener("submit", (e) => {
      e.preventDefault();
      saveTvForm();
      closeModal();
      toast(`Configuración TV guardada para ${table.name}`);
      renderCurrentView();
    });

    $("#btnLaunchTvWin").addEventListener("click", () => {
      saveTvForm();
      window.open("tv_v3.html?mesa=" + encodeURIComponent(table.id), "tv_" + table.id, "width=1280,height=720");
      toast(`Ventana TV abierta para ${table.name}`);
      renderCurrentView();
    });
  }

  async function openTvCenterModal() {
    const lanOn = typeof LanSync !== "undefined" && LanSync.enabled;
    showModal("📺 Centro de Televisores y Red Wi-Fi", `
      <div style="background:var(--bg-elevated);padding:12px;border-radius:10px;margin-bottom:14px;border:1px solid var(--border);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <strong>📡 Dispositivos y Smart TVs en Red Wi-Fi</strong>
          <button type="button" class="btn btn-xs btn-primary" id="btnScanWifiDevices">${lanOn ? "🔍 Escanear Red Wi-Fi" : "⚠️ Inicia INICIAR_BOLA8_V3.bat"}</button>
        </div>
        <div id="wifiScanResults" class="muted-text" style="font-size:0.82rem;">
          ${lanOn ? "Pulsa 'Escanear Red Wi-Fi' para detectar Smart TVs, tablets y PCs conectados en el salón y asignar TVs inalámbricamente." : "Para detectar dispositivos Wi-Fi y asignar TVs inalámbricamente, abre el programa con INICIAR_BOLA8_V3.bat."}
        </div>
      </div>

      <p class="muted-text">Cada mesa tiene su pantalla independiente. Puedes abrir la TV local o conectar cualquier Smart TV por Wi-Fi.</p>
      <div class="tv-center-grid">
        ${AppStore.state.tables.map((t) => {
          const tv = t.tvConfig || AppStore.defaultTvConfig(1);
          return `
            <div class="tv-center-item">
              <strong>${AppStore.escHtml(t.name)}</strong>
              <span style="font-size:0.78rem;color:var(--text-muted)">${AppStore.escHtml(tv.tvName)} · ${AppStore.escHtml(tv.layout)}</span>
              <span style="font-size:0.75rem;color:var(--emerald)">Fuente: ${AppStore.escHtml(tv.sourceType)}</span>
              <div class="btn-group" style="margin-top:6px">
                <button class="btn btn-xs btn-primary" data-tvc-open="${t.id}">📺 Abrir TV</button>
                <button class="btn btn-xs btn-ghost" data-tvc-cfg="${t.id}">⚙️ Configurar</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `, true);

    const runWifiScan = async () => {
      const box = document.getElementById("wifiScanResults");
      if (!box) return;
      if (!lanOn) return toast("Ejecuta INICIAR_BOLA8_V3.bat para habilitar el escáner LAN.", "warn");
      box.innerHTML = "Escaneando red Wi-Fi (SSDP / ARP / Clientes activos)...";
      const res = await LanSync.scanNetwork();
      if (!res) {
        box.innerHTML = "No se pudo consultar el servidor LAN.";
        return;
      }
      const activeHtml = (res.activeClients || []).map((d) => {
        if (d.kind === "tv") {
          return `
            <div class="order-card-v2" style="margin-top:6px;">
              <div>
                <strong>📺 ${AppStore.escHtml(d.name)}</strong> <span class="badge ok">${AppStore.escHtml(d.ip)}</span>
                <div style="font-size:0.76rem;color:var(--text-muted)">Conectada inalámbricamente · Mesa actual: ${AppStore.escHtml(d.tableId || "Ninguna")}</div>
              </div>
              <div style="display:flex;gap:6px;align-items:center;">
                <select class="input-sm" data-assign-tv-sel="${AppStore.escHtml(d.clientId)}" style="width:auto;">
                  ${AppStore.state.tables.map((t) => `<option value="${t.id}" ${t.id === d.tableId ? "selected" : ""}>${AppStore.escHtml(t.name)}</option>`).join("")}
                </select>
                <button type="button" class="btn btn-xs btn-primary" data-assign-tv-btn="${AppStore.escHtml(d.clientId)}">Asignar</button>
              </div>
            </div>
          `;
        }
        return `<div style="padding:4px 0;">💻 <strong>${AppStore.escHtml(d.name)}</strong> — <code>${AppStore.escHtml(d.ip)}</code></div>`;
      }).join("");

      const wifiHtml = (res.wifiDevices || []).map((w) => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 0;border-bottom:1px solid rgba(148,163,184,0.12);">
          <span><strong>${AppStore.escHtml(w.kind)}</strong> · <code>${AppStore.escHtml(w.ip)}</code> ${w.info ? `<small style="color:var(--text-muted)">(${AppStore.escHtml(w.info.slice(0, 40))})</small>` : ""}</span>
          <small style="color:var(--emerald)">Abrir en TV: <code>${AppStore.escHtml(res.tvBaseUrl)}</code></small>
        </div>
      `).join("");

      box.innerHTML = `
        <div style="margin-bottom:8px;"><strong>URL Inalámbrica para Smart TVs / Tablets:</strong> <code>${AppStore.escHtml(res.tvBaseUrl)}</code></div>
        ${activeHtml ? `<div style="margin-bottom:8px;"><strong>Conectados ahora al sistema:</strong>${activeHtml}</div>` : `<div style="margin-bottom:8px;">Ninguna Smart TV ha abierto aún <code>${AppStore.escHtml(res.tvBaseUrl)}</code>.</div>`}
        ${wifiHtml ? `<div><strong>Equipos detectados en el router Wi-Fi (${res.wifiDevices.length}):</strong>${wifiHtml}</div>` : ""}
      `;

      box.querySelectorAll("[data-assign-tv-btn]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const cid = btn.dataset.assignTvBtn;
          const sel = box.querySelector(`[data-assign-tv-sel="${cid}"]`);
          if (!sel) return;
          const ok = await LanSync.assignTvDevice(cid, sel.value);
          if (ok) toast("TV asignada inalámbricamente a la mesa seleccionada");
          else toast("No se pudo asignar la TV", "danger");
        });
      });
    };

    const scanBtn = document.getElementById("btnScanWifiDevices");
    if (scanBtn) scanBtn.addEventListener("click", runWifiScan);
    if (lanOn) runWifiScan();

    $$("[data-tvc-open]").forEach((b) => b.addEventListener("click", () => {
      window.open("tv_v3.html?mesa=" + encodeURIComponent(b.dataset.tvcOpen), "tv_" + b.dataset.tvcOpen, "width=1280,height=720");
    }));
    $$("[data-tvc-cfg]").forEach((b) => b.addEventListener("click", () => {
      const tbl = AppStore.state.tables.find((t) => t.id === b.dataset.tvcCfg);
      if (tbl) openTableTvModal(tbl);
    }));
  }

  // ---------- SINCRONIZACIÓN GOOGLE SHEETS (ONLINE / OFFLINE) ----------
  function updateSyncStatusUI(st) {
    const pill = $("#syncStatusPill");
    const txt = $("#syncStatusText");
    const badge = $("#adminSyncBadge");
    if (!pill || !txt) return;

    pill.classList.remove("synced", "pending", "offline");
    let label = "Solo Local";
    if (!st.configured) {
      label = st.online ? "Nube sin vincular" : "Offline (Local)";
      if (!st.online) pill.classList.add("offline");
    } else if (!st.online) {
      label = st.pendingSync ? "Offline · Cambios locales" : "Offline (Respaldo local)";
      pill.classList.add("offline");
    } else if (st.syncing) {
      label = "Sincronizando...";
      pill.classList.add("pending");
    } else if (st.pendingSync) {
      label = "Pendiente de subir";
      pill.classList.add("pending");
    } else {
      label = "Sheets Sincronizado";
      pill.classList.add("synced");
    }
    txt.textContent = label;
    if (badge) {
      badge.textContent = st.lastSyncAt
        ? `${label} (${AppStore.formatTime(st.lastSyncAt)})`
        : label;
    }
  }

  function openAppsScriptModal() {
    showModal("📜 Código Google Apps Script para tu Base de Datos", `
      <p class="muted-text">1. Crea un Google Sheets en tu cuenta.<br>2. Ve a <strong>Extensiones → Apps Script</strong>, pega este código y guárdalo.<br>3. Pulsa <strong>Implementar → Nueva implementación → Aplicación web</strong> (Acceso: <em>Cualquier usuario</em>) y pega la URL generada en el sistema.</p>
      <pre class="code-box" id="appsScriptCodePre">${AppStore.escHtml(CloudSync.APPS_SCRIPT_CODE)}</pre>
      <div class="btn-group">
        <button type="button" id="btnCopyGas" class="btn btn-primary">📋 Copiar Código</button>
        <button type="button" id="btnDownloadGas" class="btn btn-secondary">⬇️ Descargar .gs</button>
      </div>
    `, true);

    $("#btnCopyGas").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(CloudSync.APPS_SCRIPT_CODE);
        toast("Código Apps Script copiado al portapapeles");
      } catch (_e) {
        toast("Selecciona y copia el texto manualmente", "warn");
      }
    });
    $("#btnDownloadGas").addEventListener("click", () => {
      const blob = new Blob([CloudSync.APPS_SCRIPT_CODE], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Bola8_GoogleSheets_Sync.gs";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    });
  }

  function openRemoteCloudLoginModal() {
    showModal("☁️ Conectar Base de Datos Online (Google Sheets)", `
      <p class="muted-text">Si eres Administrador y abres el programa desde otro equipo o celular, pega el link de tu Web App de Google Apps Script para cargar automáticamente todos los datos del salón.</p>
      <form id="formRemotePull">
        <div class="form-group">
          <label>URL del Web App (/exec)</label>
          <input type="url" id="rcUrl" value="${AppStore.escHtml(AppStore.state.settings.appsScriptUrl || "")}" placeholder="https://script.google.com/macros/s/.../exec" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">Conectar y Cargar Todos los Datos</button>
      </form>
    `);

    $("#formRemotePull").addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = $("#rcUrl").value.trim();
      AppStore.state.settings.appsScriptUrl = url;
      AppStore.saveRawOnly();
      toast("Conectando con Google Sheets...");
      const res = await CloudSync.pullFromCloud(url);
      if (res.ok) {
        populateLoginUsers();
        closeModal();
        toast(res.empty ? "Conectado. La hoja aún está vacía." : "¡Base de datos cargada desde Google Sheets!");
      } else {
        toast("Error al conectar: " + res.error, "danger");
      }
    });
  }

  // ---------- EVENTS ----------
  function bindStaticEvents() {
    $("#loginForm").addEventListener("submit", handleLoginSubmit);
    $$(".demo-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        $("#loginUser").value = pill.dataset.user;
        $("#loginPin").value = pill.dataset.pin;
        handleLoginSubmit(new Event("submit"));
      });
    });

    $$(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    $$("[data-jump]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.jump));
    });

    $("#btnToggleSidebar").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
    $("#btnSwitchUser").addEventListener("click", logout);
    $("#btnLockScreen").addEventListener("click", lockScreen);
    $("#btnSoundToggle").addEventListener("click", () => {
      AppStore.state.settings.soundEnabled = !SoundEngine.isEnabled();
      AppStore.saveRawOnly();
      updateSoundToggleUI();
      if (SoundEngine.isEnabled()) SoundEngine.playAlert("sale");
    });
    $("#btnTableOrdersBadge").addEventListener("click", openTableOrdersModal);
    $("#btnShiftAction").addEventListener("click", openShiftModal);
    $("#btnQuickOpenTable").addEventListener("click", () => openTableModal(null));
    $("#btnQuickSale").addEventListener("click", () => switchView("pos"));
    $("#btnRemoteCloudConnect").addEventListener("click", openRemoteCloudLoginModal);

    // Tables filter
    $$("#tableFilterPills .pill").forEach((p) => {
      p.addEventListener("click", () => {
        $$("#tableFilterPills .pill").forEach((x) => x.classList.remove("active"));
        p.classList.add("active");
        tableFilter = p.dataset.filter;
        renderTables();
      });
    });
    $("#tableZoneFilter").addEventListener("change", () => {
      tableZoneFilter = $("#tableZoneFilter").value;
      renderTables();
    });
    $("#btnQrCenter").addEventListener("click", openQrCenterModal);
    $("#btnOpenTvCenter").addEventListener("click", openTvCenterModal);
    $("#btnAddTableFromView").addEventListener("click", () => openAdminTableModal(null));

    // Reception
    $("#btnNewReservation").addEventListener("click", openNewReservationModal);
    $("#btnAddWaitlist").addEventListener("click", openAddWaitlistModal);
    $("#btnNewCustomer").addEventListener("click", openNewCustomerModal);
    $("#customerSearch").addEventListener("input", renderReception);

    // POS
    $("#posBarcodeInput").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const code = $("#posBarcodeInput").value.trim().toLowerCase();
      if (!code) return;
      const prod = AppStore.state.inventory.find((p) => p.sku.toLowerCase() === code || p.name.toLowerCase() === code);
      if (!prod) return toast(`Código "${code}" no encontrado en inventario.`, "warn");
      addToCart(prod.id);
      $("#posBarcodeInput").value = "";
    });
    $("#btnPosCombos").addEventListener("click", openCombosModal);
    $("#posSearch").addEventListener("input", renderPOS);
    $("#posCategoryFilter").addEventListener("change", renderPOS);
    $("#posTargetSelect").addEventListener("change", () => {
      $("#posDirectPaymentBox").classList.toggle("hidden", $("#posTargetSelect").value !== "direct");
    });
    $("#posDiscountInput").addEventListener("input", renderPosCart);
    $("#posPayMethod").addEventListener("change", renderPosCart);
    $("#posCashReceived").addEventListener("input", renderPosCart);
    $("#btnClearCart").addEventListener("click", () => { posCart = []; renderPosCart(); });
    $("#btnCompletePosSale").addEventListener("click", completePosSale);
    $("#btnReprintLastTicket").addEventListener("click", () => {
      const tx = lastPrintedTxId
        ? AppStore.state.transactions.find((t) => t.id === lastPrintedTxId)
        : AppStore.state.transactions.find((t) => t.type === "table_sale" || t.type === "pos_sale");
      if (!tx) return toast("No hay tickets recientes para reimprimir.", "warn");
      printTicket(tx);
    });
    $("#btnCashPartialX").addEventListener("click", openCashPartialXModal);
    $("#btnCashMovement").addEventListener("click", openCashMovementModal);
    $("#btnOpenCashClose").addEventListener("click", openCashCloseModal);
    $("#btnExportCashCsv").addEventListener("click", () => {
      const rows = [["Fecha", "Tipo", "Concepto", "Metodo", "Monto", "Cajero"]];
      AppStore.state.transactions.forEach((t) => rows.push([AppStore.formatDateTime(t.createdAt), t.type, t.concept, t.method, t.amount, t.userName]));
      downloadCsv("caja_movimientos.csv", rows);
    });

    // Inventory
    $("#invSearch").addEventListener("input", renderInventory);
    $("#invCatFilter").addEventListener("change", renderInventory);
    $("#invOnlyLowStock").addEventListener("change", renderInventory);
    $("#btnNewProduct").addEventListener("click", () => openProductModal(null));
    $("#btnNewInventoryMove").addEventListener("click", () => openInventoryMoveModal(null));
    $("#btnExportInvCsv").addEventListener("click", () => {
      const rows = [["SKU", "Producto", "Categoria", "Costo", "Precio", "Stock", "Minimo", "Unidad"]];
      AppStore.state.inventory.forEach((p) => rows.push([p.sku, p.name, p.category, p.cost, p.price, p.stock, p.minStock, p.unit]));
      downloadCsv("inventario_billar.csv", rows);
    });

    // Cameras
    $$("[data-cam-layout]").forEach((p) => {
      p.addEventListener("click", () => {
        $$("[data-cam-layout]").forEach((x) => x.classList.remove("active"));
        p.classList.add("active");
        camLayout = p.dataset.camLayout;
        renderCameras();
      });
    });
    $("#btnRunAuditScan").addEventListener("click", runAuditScan);
    $("#btnSimulateFraud").addEventListener("click", simulateUnauthorizedActivity);
    $("#btnExportAuditReport").addEventListener("click", printAuditReport);
    $("#auditFilterTable").addEventListener("change", renderCameras);
    $("#auditFilterType").addEventListener("change", renderCameras);

    // Admin
    $("#cfgLogoFile").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 240;
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(img.width * scale));
          c.height = Math.max(1, Math.round(img.height * scale));
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          AppStore.state.settings.clubLogoDataUrl = c.toDataURL("image/png");
          AppStore.save();
          applyClubBranding();
          toast("Logo del salón actualizado");
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
    $("#btnClearLogo").addEventListener("click", () => {
      AppStore.state.settings.clubLogoDataUrl = "";
      AppStore.save();
      applyClubBranding();
      toast("Logo eliminado");
    });

    $("#adminSettingsForm").addEventListener("submit", (e) => {
      e.preventDefault();
      if (!hasRole(["admin"])) return toast("Solo Administrador puede guardar configuración.", "danger");
      const cfg = AppStore.state.settings;
      cfg.clubName = $("#cfgClubName").value.trim() || "BOLA 8 CLUB";
      cfg.currency = $("#cfgCurrency").value.trim() || "$";
      cfg.billingMode = $("#cfgBillingMode").value;
      cfg.minBillingMinutes = Math.max(1, Number($("#cfgMinBillingMinutes").value || 15));
      cfg.maxCashierDiscount = Number($("#cfgMaxCashierDiscount").value || 15);
      cfg.nightStart = $("#cfgNightStart").value || "20:00";
      cfg.nightMultiplier = Number($("#cfgNightMultiplier").value || 0);
      cfg.weekendRatePct = Math.max(0, Number($("#cfgWeekendRatePct").value || 0));
      cfg.taxLabel = $("#cfgTaxLabel").value.trim() || "IVA";
      cfg.taxRatePct = Math.max(0, Number($("#cfgTaxRatePct").value || 0));
      cfg.enableTips = $("#cfgEnableTips").value === "true";
      cfg.lanServerUrl = $("#cfgLanServerUrl").value.trim();
      cfg.happyHourEnabled = $("#cfgHappyHourEnabled").value === "true";
      cfg.happyHourStart = $("#cfgHappyHourStart").value || "16:00";
      cfg.happyHourEnd = $("#cfgHappyHourEnd").value || "19:00";
      cfg.happyHourDiscount = Math.max(0, Math.min(90, Number($("#cfgHappyHourDiscount").value || 20)));
      AppStore.addAudit({ type: "AUTH", userId: currentUser.id, userName: currentUser.name, message: "Actualización de configuración del salón" });
      applyClubBranding();
      applyRolePermissions();
      toast("Configuración guardada");
      renderCurrentView();
    });
    $("#btnNewUser").addEventListener("click", () => openUserModal(null));
    $("#btnAdminAddTable").addEventListener("click", () => openAdminTableModal(null));

    // Google Sheets Cloud Sync
    $("#btnShowAppsScript").addEventListener("click", openAppsScriptModal);
    $("#btnOpenGoogleSheet").addEventListener("click", () => {
      const sheetUrl = ($("#cfgSheetUrl").value || AppStore.state.settings.googleSheetUrl || "").trim();
      if (!sheetUrl) return toast("Pega primero el link del archivo Google Sheets.", "warn");
      window.open(sheetUrl, "_blank");
    });
    $("#cfgAutoSync").addEventListener("change", () => {
      AppStore.state.settings.autoSync = $("#cfgAutoSync").checked;
      AppStore.saveRawOnly();
    });
    $("#btnCloudPull").addEventListener("click", async () => {
      const url = $("#cfgAppsScriptUrl").value.trim();
      if (!url) return toast("Ingresa el link del Web App de Google Apps Script.", "warn");
      AppStore.state.settings.appsScriptUrl = url;
      AppStore.state.settings.googleSheetUrl = $("#cfgSheetUrl").value.trim();
      AppStore.state.settings.autoSync = $("#cfgAutoSync").checked;
      AppStore.saveRawOnly();
      toast("Conectando y descargando datos...");
      const res = await CloudSync.pullFromCloud(url);
      if (res.ok) {
        applyRolePermissions();
        renderAll();
        toast(res.empty ? "Conectado (hoja vacía). Usa 'Subir Estado Ahora' para inicializarla." : "¡Datos cargados desde Google Sheets!");
      } else {
        toast("Error al descargar: " + res.error, "danger");
      }
    });
    $("#btnCloudPush").addEventListener("click", async () => {
      const url = $("#cfgAppsScriptUrl").value.trim();
      if (!url) return toast("Ingresa el link del Web App de Google Apps Script.", "warn");
      AppStore.state.settings.appsScriptUrl = url;
      AppStore.state.settings.googleSheetUrl = $("#cfgSheetUrl").value.trim();
      AppStore.state.settings.autoSync = $("#cfgAutoSync").checked;
      AppStore.saveRawOnly();
      toast("Subiendo base de datos a Google Sheets...");
      const res = await CloudSync.pushToCloud(url);
      if (res.ok) {
        toast("Base de datos sincronizada correctamente con Google Sheets");
      } else {
        toast("Guardado localmente. " + res.error, "warn");
      }
    });

    $("#btnExportBackup").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(AppStore.state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `respaldo_bola8_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    });

    $("#inputImportBackup").addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          if (!parsed.tables || !parsed.users || !parsed.inventory) {
            toast("Archivo de respaldo inválido.", "danger");
            return;
          }
          AppStore.state = parsed;
          AppStore.save();
          toast("Respaldo restaurado correctamente");
          renderAll();
        } catch (_err) {
          toast("Error leyendo archivo JSON.", "danger");
        }
      };
      reader.readAsText(file);
    });

    $("#btnResetDemo").addEventListener("click", () => {
      if (confirm("¿Seguro que deseas restaurar todos los datos de demostración iniciales?")) {
        AppStore.resetDemo();
        toast("Datos demo restaurados");
        renderAll();
      }
    });

    // Modal close
    $("#modalCloseBtn").addEventListener("click", closeModal);
    $("#modalOverlay").addEventListener("click", (e) => {
      if (e.target === $("#modalOverlay")) closeModal();
    });

    // Expose safe navigation shortcuts for inline alert buttons
    global._appJump = switchView;
    global._appOpenShift = openShiftModal;
  }

  document.addEventListener("DOMContentLoaded", init);
})(window);
