(function (global) {
  "use strict";

  const STORAGE_KEY = "bola8_pro_state_v3";
  const LEGACY_V2_KEY = "bola8_pro_state_v2";
  const LEGACY_V1_KEY = "bola8_pro_state_v1";
  let tvChannel = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      tvChannel = new BroadcastChannel("bola8_v3_sync");
    }
  } catch (_e) {}

  // ---------- HASH SEGURO DE PIN (COMPATIBLE file:// Y http://) ----------
  function hashPin(rawPin) {
    const s = "bola8_salt_v3::" + String(rawPin || "");
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= (c + i);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return "h3:" + (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  }

  function verifyPin(user, inputPin) {
    if (!user) return false;
    const stored = String(user.pin || "");
    const raw = String(inputPin || "").trim();
    if (stored.startsWith("h3:")) {
      return stored === hashPin(raw);
    }
    return stored === raw;
  }

  // ---------- INDEXEDDB PARA EVIDENCIAS PESADAS (V2.0) ----------
  const EvidenceDB = {
    dbName: "bola8_v2_evidences",
    storeName: "images",
    _db: null,
    open() {
      if (this._db) return Promise.resolve(this._db);
      if (typeof indexedDB === "undefined") return Promise.resolve(null);
      return new Promise((resolve) => {
        try {
          const req = indexedDB.open(this.dbName, 1);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(this.storeName)) {
              db.createObjectStore(this.storeName, { keyPath: "id" });
            }
          };
          req.onsuccess = (e) => {
            this._db = e.target.result;
            resolve(this._db);
          };
          req.onerror = () => resolve(null);
        } catch (_e) {
          resolve(null);
        }
      });
    },
    async put(id, dataUrl) {
      const db = await this.open();
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          tx.objectStore(this.storeName).put({ id, dataUrl, savedAt: Date.now() });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_e) {
          resolve(false);
        }
      });
    },
    async get(id) {
      const db = await this.open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readonly");
          const req = tx.objectStore(this.storeName).get(id);
          req.onsuccess = () => resolve(req.result ? req.result.dataUrl : null);
          req.onerror = () => resolve(null);
        } catch (_e) {
          resolve(null);
        }
      });
    },
    async del(id) {
      const db = await this.open();
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          tx.objectStore(this.storeName).delete(id);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_e) {
          resolve(false);
        }
      });
    },
    async clear() {
      const db = await this.open();
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          tx.objectStore(this.storeName).clear();
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_e) {
          resolve(false);
        }
      });
    }
  };

  function uid(prefix) {
    return (prefix || "id") + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
  }

  function escHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function defaultTvConfig(tableNum) {
    return {
      tvName: `TV Mesa ${String(tableNum || 1).padStart(2, "0")}`,
      layout: "split-left", // split-left | split-right | top-bottom | pip
      sourceType: "ambient", // ambient | youtube | url | local | webcam | window
      videoUrl: "",
      deviceId: "",
      pipCorner: "bottom-right",
      windowCropMode: "auto",
      showQr: true,
      promoText: "Disfruta tu partida · Pide bebidas y snacks desde tu mesa"
    };
  }

  function createDefaultState() {
    const now = Date.now();
    const todayStr = new Date().toISOString().slice(0, 10);

    return {
      settings: {
        clubName: "BOLA 8 CLUB & BILLAR",
        clubLogoDataUrl: "",
        currency: "$",
        billingMode: "minute",
        minBillingMinutes: 15,
        maxCashierDiscount: 15,
        nightStart: "20:00",
        nightMultiplier: 15,
        weekendRatePct: 0,
        weekendDays: [5, 6],
        happyHourEnabled: false,
        happyHourStart: "16:00",
        happyHourEnd: "19:00",
        happyHourDiscount: 20,
        taxRatePct: 0,
        taxLabel: "IVA",
        enableTips: true,
        soundEnabled: true,
        lanServerUrl: "",
        appsScriptUrl: "",
        googleSheetUrl: "",
        autoSync: true,
        lastSyncAt: null,
        pendingSync: false
      },
      users: [
        { id: "u_admin", username: "admin", name: "Administrador General", role: "admin", pin: "1234", active: true },
        { id: "u_cajero1", username: "cajero1", name: "Carlos Mendoza (Cajero)", role: "cajero", pin: "1111", active: true },
        { id: "u_cajero2", username: "cajero2", name: "Lucía Paredes (Cajero)", role: "cajero", pin: "2222", active: true },
        { id: "u_recep", username: "recepcion", name: "Sofía Vargas (Recepción)", role: "recepcion", pin: "3333", active: true }
      ],
      tables: [
        {
          id: "t1",
          name: "Mesa 01 - Pool Bola 8",
          type: "pool",
          ratePerHour: 12,
          status: "occupied",
          cameraId: "cam1",
          tvConfig: defaultTvConfig(1),
          session: {
            id: uid("ses"),
            clientName: "Grupo Marcos R.",
            mode: "free",
            limitMinutes: 0,
            startTime: now - 42 * 60 * 1000,
            pausedAccumMs: 0,
            pauseStartedAt: null,
            ratePerHour: 12,
            openedBy: "Carlos Mendoza (Cajero)",
            notes: "Partida Bola 8",
            items: [
              { productId: "p1", name: "Cerveza Artesanal 355ml", price: 4.5, qty: 3 },
              { productId: "p5", name: "Nachos con Queso", price: 5.0, qty: 1 }
            ]
          }
        },
        {
          id: "t2",
          name: "Mesa 02 - Pool Bola 8",
          type: "pool",
          ratePerHour: 12,
          status: "available",
          cameraId: "cam2",
          tvConfig: defaultTvConfig(2),
          session: null
        },
        {
          id: "t3",
          name: "Mesa 03 - Pool Bola 9",
          type: "pool",
          ratePerHour: 14,
          status: "occupied",
          cameraId: "cam3",
          tvConfig: defaultTvConfig(3),
          session: {
            id: uid("ses"),
            clientName: "Torneo Parejas",
            mode: "prepaid",
            limitMinutes: 120,
            startTime: now - 76 * 60 * 1000,
            pausedAccumMs: 0,
            pauseStartedAt: null,
            ratePerHour: 14,
            openedBy: "Carlos Mendoza (Cajero)",
            notes: "2 horas pactadas",
            items: [
              { productId: "p3", name: "Gaseosa Cola 500ml", price: 2.5, qty: 4 }
            ]
          }
        },
        {
          id: "t4",
          name: "Mesa 04 - Pool Bola 8",
          type: "pool",
          ratePerHour: 12,
          status: "reserved",
          cameraId: "cam4",
          tvConfig: defaultTvConfig(4),
          session: null
        },
        {
          id: "t5",
          name: "Mesa 05 - Carambola 3 Bandas",
          type: "carambola",
          ratePerHour: 16,
          status: "available",
          cameraId: "cam5",
          tvConfig: defaultTvConfig(5),
          session: null
        },
        {
          id: "t6",
          name: "Mesa 06 - Carambola Pro",
          type: "carambola",
          ratePerHour: 18,
          status: "paused",
          cameraId: "cam6",
          tvConfig: defaultTvConfig(6),
          session: {
            id: uid("ses"),
            clientName: "Socio Eduardo L.",
            mode: "free",
            limitMinutes: 0,
            startTime: now - 35 * 60 * 1000,
            pausedAccumMs: 0,
            pauseStartedAt: now - 4 * 60 * 1000,
            ratePerHour: 18,
            openedBy: "Carlos Mendoza (Cajero)",
            notes: "Pausa breve por cena",
            items: []
          }
        },
        {
          id: "t7",
          name: "Mesa 07 - Snooker VIP",
          type: "snooker",
          ratePerHour: 22,
          status: "available",
          cameraId: "cam7",
          tvConfig: defaultTvConfig(7),
          session: null
        },
        {
          id: "t8",
          name: "Mesa 08 - Pool VIP Privada",
          type: "pool",
          ratePerHour: 20,
          status: "maintenance",
          cameraId: "cam8",
          tvConfig: defaultTvConfig(8),
          session: null
        }
      ],
      cameras: [
        { id: "cam1", name: "CAM-01 Salón Norte", tableId: "t1", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: now },
        { id: "cam2", name: "CAM-02 Pasillo Central", tableId: "t2", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: null },
        { id: "cam3", name: "CAM-03 Zona Bola 9", tableId: "t3", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: now },
        { id: "cam4", name: "CAM-04 Recepción / M4", tableId: "t4", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: null },
        { id: "cam5", name: "CAM-05 Sala Carambola A", tableId: "t5", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: null },
        { id: "cam6", name: "CAM-06 Sala Carambola B", tableId: "t6", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: null },
        { id: "cam7", name: "CAM-07 Snooker VIP", tableId: "t7", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: null },
        { id: "cam8", name: "CAM-08 Sala Privada", tableId: "t8", mode: "sim", url: "", deviceId: "", unauthorizedActivity: false, lastMotionAt: null }
      ],
      inventory: [
        { id: "p1", sku: "BEB-001", name: "Cerveza Artesanal 355ml", category: "Cervezas y Licores", cost: 2.1, price: 4.5, stock: 42, minStock: 12, unit: "bot" },
        { id: "p2", sku: "BEB-002", name: "Cerveza Rubia Nacional", category: "Cervezas y Licores", cost: 1.4, price: 3.5, stock: 68, minStock: 18, unit: "bot" },
        { id: "p3", sku: "BEB-003", name: "Gaseosa Cola 500ml", category: "Bebidas", cost: 0.9, price: 2.5, stock: 34, minStock: 10, unit: "bot" },
        { id: "p4", sku: "BEB-004", name: "Agua Mineral 600ml", category: "Bebidas", cost: 0.5, price: 1.5, stock: 8, minStock: 12, unit: "bot" },
        { id: "p5", sku: "SNK-001", name: "Nachos con Queso", category: "Snacks", cost: 1.8, price: 5.0, stock: 16, minStock: 6, unit: "porc" },
        { id: "p6", sku: "SNK-002", name: "Papas Fritas Salón", category: "Snacks", cost: 1.2, price: 3.5, stock: 5, minStock: 8, unit: "porc" },
        { id: "p7", sku: "ACC-001", name: "Tiza Master Azul", category: "Accesorios Billar", cost: 0.4, price: 1.5, stock: 50, minStock: 15, unit: "und" },
        { id: "p8", sku: "ACC-002", name: "Guante Licra Pro", category: "Accesorios Billar", cost: 3.5, price: 8.5, stock: 11, minStock: 5, unit: "und" },
        { id: "p9", sku: "ALQ-001", name: "Alquiler Taco Fibra Carbono", category: "Alquileres", cost: 0.0, price: 4.0, stock: 10, minStock: 2, unit: "serv" },
        { id: "p10", sku: "BEB-005", name: "Bebida Energética 473ml", category: "Bebidas", cost: 1.6, price: 3.8, stock: 22, minStock: 8, unit: "lata" }
      ],
      kardex: [
        { id: uid("kar"), productId: "p1", productName: "Cerveza Artesanal 355ml", type: "Salida Mesa", qty: -3, stockAfter: 42, note: "Consumo Mesa 01", userName: "Carlos Mendoza (Cajero)", createdAt: now - 25 * 60 * 1000 },
        { id: uid("kar"), productId: "p5", productName: "Nachos con Queso", type: "Salida Mesa", qty: -1, stockAfter: 16, note: "Consumo Mesa 01", userName: "Carlos Mendoza (Cajero)", createdAt: now - 20 * 60 * 1000 }
      ],
      reservations: [
        {
          id: uid("res"),
          date: todayStr,
          time: "21:30",
          clientName: "Andrea Castillo",
          phone: "555-0192",
          tableId: "t4",
          players: 4,
          deposit: 10,
          notes: "Cumpleaños - Mesa cerca de barra",
          status: "pending"
        },
        {
          id: uid("res"),
          date: todayStr,
          time: "22:00",
          clientName: "Club Carambola Sur",
          phone: "555-0481",
          tableId: "t5",
          players: 2,
          deposit: 15,
          notes: "Práctica torneo",
          status: "pending"
        }
      ],
      waitlist: [
        { id: uid("wl"), clientName: "Javier & Amigos", phone: "555-8831", tableType: "pool", players: 4, addedAt: now - 14 * 60 * 1000 },
        { id: uid("wl"), clientName: "Roberto Díaz", phone: "555-2219", tableType: "carambola", players: 2, addedAt: now - 6 * 60 * 1000 }
      ],
      customers: [
        { id: "c1", name: "Eduardo Ledesma", phone: "555-3401", discountPct: 10, visits: 18, totalSpent: 412.5, notes: "Socio Carambola" },
        { id: "c2", name: "Andrea Castillo", phone: "555-0192", discountPct: 5, visits: 7, totalSpent: 145.0, notes: "Cliente frecuente" },
        { id: "c3", name: "Marcos Rojas", phone: "555-9910", discountPct: 0, visits: 4, totalSpent: 86.0, notes: "" }
      ],
      shifts: [
        {
          id: "shift_init",
          userId: "u_cajero1",
          userName: "Carlos Mendoza (Cajero)",
          openedAt: now - 3 * 3600 * 1000,
          closedAt: null,
          openingCash: 100,
          expectedCash: 0,
          countedCash: null,
          difference: null,
          status: "open",
          notes: "Turno noche inicial"
        }
      ],
      transactions: [
        {
          id: uid("tx"),
          shiftId: "shift_init",
          type: "table_sale",
          concept: "Mesa 02 - Pool Bola 8 (1h 15m + 2 Bebidas)",
          method: "Efectivo",
          amount: 20.0,
          discountAmount: 0,
          items: [],
          tableId: "t2",
          userId: "u_cajero1",
          userName: "Carlos Mendoza (Cajero)",
          createdAt: now - 95 * 60 * 1000
        },
        {
          id: uid("tx"),
          shiftId: "shift_init",
          type: "pos_sale",
          concept: "Venta Mostrador: 2x Cerveza Rubia Nacional",
          method: "Tarjeta",
          amount: 7.0,
          discountAmount: 0,
          items: [{ productId: "p2", name: "Cerveza Rubia Nacional", price: 3.5, qty: 2 }],
          tableId: null,
          userId: "u_cajero1",
          userName: "Carlos Mendoza (Cajero)",
          createdAt: now - 50 * 60 * 1000
        }
      ],
      auditLogs: [
        {
          id: uid("aud"),
          type: "AUTH",
          tableId: null,
          cameraId: null,
          userId: "u_cajero1",
          userName: "Carlos Mendoza (Cajero)",
          message: "Apertura de turno de caja con fondo inicial $100.00",
          evidenceId: null,
          createdAt: now - 3 * 3600 * 1000
        },
        {
          id: uid("aud"),
          type: "TABLE",
          tableId: "t1",
          cameraId: "cam1",
          userId: "u_cajero1",
          userName: "Carlos Mendoza (Cajero)",
          message: "Apertura Mesa 01 - Pool Bola 8 para Grupo Marcos R.",
          evidenceId: null,
          createdAt: now - 42 * 60 * 1000
        }
      ],
      evidences: [],
      tableOrders: [],
      combos: [
        {
          id: "cmb_1",
          name: "Cubeta 6 Cervezas + Nachos",
          price: 23.0,
          active: true,
          items: [
            { productId: "p2", qty: 6 },
            { productId: "p5", qty: 1 }
          ]
        }
      ]
    };
  }

  function ensureSchema(st) {
    if (!st.settings) st.settings = {};
    if (st.settings.clubLogoDataUrl === undefined) st.settings.clubLogoDataUrl = "";
    if (st.settings.minBillingMinutes === undefined) st.settings.minBillingMinutes = 15;
    if (st.settings.weekendRatePct === undefined) st.settings.weekendRatePct = 0;
    if (!Array.isArray(st.settings.weekendDays)) st.settings.weekendDays = [5, 6];
    if (st.settings.happyHourEnabled === undefined) st.settings.happyHourEnabled = false;
    if (st.settings.happyHourStart === undefined) st.settings.happyHourStart = "16:00";
    if (st.settings.happyHourEnd === undefined) st.settings.happyHourEnd = "19:00";
    if (st.settings.happyHourDiscount === undefined) st.settings.happyHourDiscount = 20;
    if (st.settings.taxRatePct === undefined) st.settings.taxRatePct = 0;
    if (st.settings.taxLabel === undefined) st.settings.taxLabel = "IVA";
    if (st.settings.enableTips === undefined) st.settings.enableTips = true;
    if (st.settings.soundEnabled === undefined) st.settings.soundEnabled = true;
    if (st.settings.lanServerUrl === undefined) st.settings.lanServerUrl = "";
    if (st.settings.appsScriptUrl === undefined) st.settings.appsScriptUrl = "";
    if (st.settings.googleSheetUrl === undefined) st.settings.googleSheetUrl = "";
    if (st.settings.autoSync === undefined) st.settings.autoSync = true;
    if (st.settings.lastSyncAt === undefined) st.settings.lastSyncAt = null;
    if (st.settings.pendingSync === undefined) st.settings.pendingSync = false;
    if (!Array.isArray(st.tableOrders)) st.tableOrders = [];
    if (!Array.isArray(st.evidences)) st.evidences = [];
    if (!Array.isArray(st.combos)) st.combos = [];

    if (Array.isArray(st.customers)) {
      st.customers.forEach((c) => {
        if (c.creditLimit === undefined) c.creditLimit = 100;
        if (c.creditBalance === undefined) c.creditBalance = 0;
      });
    }

    if (Array.isArray(st.tables)) {
      st.tables.forEach((t, idx) => {
        if (!t.tvConfig) {
          t.tvConfig = defaultTvConfig(idx + 1);
        }
        if (!t.zone) {
          t.zone = (t.type === "snooker" || t.type === "carambola") ? "Zona VIP" : "Salón Principal";
        }
        if (t.relayOnUrl === undefined) t.relayOnUrl = "";
        if (t.relayOffUrl === undefined) t.relayOffUrl = "";
      });
    }
    return st;
  }

  // ---------- GOOGLE SHEETS / APPS SCRIPT SYNC ----------
  function extractSheetId(url) {
    if (!url) return "";
    const m = String(url).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    return m ? m[1] : "";
  }

  const APPS_SCRIPT_CODE = `/**
 * BOLA 8 PRO - Conector Google Sheets (Base de Datos Online + Offline Sync)
 * Instrucciones:
 * 1. Abre un Google Sheets nuevo -> Extensiones -> Apps Script.
 * 2. Borra el código que aparece y pega este código completo. Guarda.
 * 3. (Opcional si creaste el script fuera de una hoja): pega el ID de tu Sheet en SPREADSHEET_ID.
 * 4. Haz clic en "Implementar" -> "Nueva implementación" -> Tipo: "Aplicación web".
 * 5. Ejecutar como: "Yo" | Quién tiene acceso: "Cualquier usuario".
 * 6. Copia la URL /exec generada y pégala en Administración -> Sincronización Google Sheets.
 * Nota: NO ejecutes funciones sueltas como getOrCreateSheet; si quieres probar en el editor, ejecuta probarConexion().
 */

var SPREADSHEET_ID = ""; // Opcional: solo si el script NO fue creado desde Extensiones -> Apps Script dentro de tu Sheet
var CHUNK_SIZE = 40000;  // Límite seguro por celda (Google Sheets permite máx 50,000 caracteres)

function getTargetSpreadsheet(sheetId) {
  if (SPREADSHEET_ID) {
    return SpreadsheetApp.openById(SPREADSHEET_ID);
  }
  if (sheetId) {
    return SpreadsheetApp.openById(sheetId);
  }
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  throw new Error("No hay Google Sheet vinculado. Crea el script desde Extensiones -> Apps Script dentro de tu Sheet o coloca el link del Google Sheets en Administración.");
}

function probarConexion() {
  var ss = getTargetSpreadsheet("");
  Logger.log("Conectado correctamente a: " + ss.getName());
}

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) ? e.parameter.action : "pull";
    var sheetId = (e && e.parameter && e.parameter.sheetId) ? e.parameter.sheetId : "";
    var ss = getTargetSpreadsheet(sheetId);

    if (action === "pull") {
      var sheet = ss.getSheetByName("ESTADO_JSON");
      if (!sheet) {
        return jsonResponse({ ok: true, empty: true, message: "Sin datos previos en la nube" });
      }
      var lastRow = sheet.getLastRow();
      if (lastRow < 2) {
        return jsonResponse({ ok: true, empty: true, message: "Hoja vacía" });
      }
      var totalChunks = Number(sheet.getRange("D2").getValue() || 1);
      var rows = sheet.getRange(2, 1, Math.max(1, totalChunks), 1).getValues();
      var raw = "";
      for (var i = 0; i < rows.length; i++) {
        raw += String(rows[i][0] || "");
      }
      var updatedAt = sheet.getRange("B2").getValue();
      if (!raw) {
        return jsonResponse({ ok: true, empty: true, message: "Hoja vacía" });
      }
      return jsonResponse({
        ok: true,
        empty: false,
        updatedAt: updatedAt,
        state: JSON.parse(raw)
      });
    }
    return jsonResponse({ ok: true, status: "BOLA 8 PRO API ONLINE" });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.toString() });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.tryLock(15000);
  try {
    var payload = JSON.parse(e.postData.contents);
    var ss = getTargetSpreadsheet(payload.sheetId || "");

    // 1. Guardar estado completo JSON dividido en fragmentos <= 40,000 caracteres por celda
    var stateSheet = getOrCreateSheet(ss, "ESTADO_JSON", ["JSON_CHUNK", "ULTIMA_ACTUALIZACION", "CLUB", "TOTAL_CHUNKS"]);
    var jsonStr = JSON.stringify(payload.state);
    var chunks = [];
    for (var i = 0; i < jsonStr.length; i += CHUNK_SIZE) {
      chunks.push([jsonStr.slice(i, i + CHUNK_SIZE)]);
    }
    if (chunks.length === 0) chunks.push(["{}"]);

    stateSheet.clearContents();
    stateSheet.getRange(1, 1, 1, 4).setValues([["JSON_CHUNK", "ULTIMA_ACTUALIZACION", "CLUB", "TOTAL_CHUNKS"]]).setFontWeight("bold");
    stateSheet.getRange(2, 1, chunks.length, 1).setValues(chunks);
    stateSheet.getRange("B2").setValue(new Date().toISOString());
    stateSheet.getRange("C2").setValue((payload.state.settings && payload.state.settings.clubName) || "BOLA 8");
    stateSheet.getRange("D2").setValue(chunks.length);

    // 2. Actualizar hojas legibles para consulta web del Administrador
    if (payload.summary) {
      writeTableSheet(ss, "MESAS_EN_VIVO", ["Mesa", "Estado", "Cliente", "Tarifa/h", "Tiempo/Consumo"], payload.summary.tables);
      writeTableSheet(ss, "VENTAS_CAJA", ["Fecha/Hora", "Tipo", "Concepto", "Método", "Monto", "Cajero"], payload.summary.transactions);
      writeTableSheet(ss, "INVENTARIO", ["SKU", "Producto", "Categoría", "Costo", "Precio", "Stock", "Mínimo"], payload.summary.inventory);
      writeTableSheet(ss, "AUDITORIA_CCTV", ["Fecha/Hora", "Tipo", "Mesa/Cam", "Usuario", "Detalle"], payload.summary.auditLogs);
    }

    return jsonResponse({ ok: true, chunks: chunks.length, syncedAt: new Date().toISOString() });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.toString() });
  } finally {
    lock.releaseLock();
  }
}

function getOrCreateSheet(ss, name, headers) {
  if (!ss) ss = getTargetSpreadsheet("");
  if (!name) throw new Error("Falta el nombre de la pestaña");
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (headers && headers.length) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight("bold");
    }
  }
  return sh;
}

function writeTableSheet(ss, name, headers, rows) {
  if (!ss) ss = getTargetSpreadsheet("");
  var sh = getOrCreateSheet(ss, name, headers);
  sh.clearContents();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight("bold");
  if (rows && rows.length > 0) {
    sh.getRange(2, 1, rows.length, headers.length).setValues(rows);
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}`;

  let syncDebounceTimer = null;
  let syncInFlight = false;
  let syncListeners = [];

  function notifySyncListeners(info) {
    syncListeners.forEach((fn) => {
      try { fn(info); } catch (_e) {}
    });
  }

  function buildReadableSummary(state) {
    const tables = (state.tables || []).map((t) => {
      const calc = (t.status === "occupied" || t.status === "paused") ? AppStore.calculateTableCharge(t) : null;
      return [
        t.name,
        t.status,
        t.session ? t.session.clientName : "-",
        t.ratePerHour,
        calc ? `${AppStore.formatDuration(calc.elapsedMs)} / ${calc.subtotal.toFixed(2)}` : "Libre"
      ];
    });
    const transactions = (state.transactions || []).slice(0, 120).map((tx) => [
      AppStore.formatDateTime(tx.createdAt),
      tx.type,
      tx.concept,
      tx.method,
      tx.amount,
      tx.userName
    ]);
    const inventory = (state.inventory || []).map((p) => [
      p.sku, p.name, p.category, p.cost, p.price, p.stock, p.minStock
    ]);
    const auditLogs = (state.auditLogs || []).slice(0, 120).map((a) => [
      AppStore.formatDateTime(a.createdAt),
      a.type,
      a.tableId || a.cameraId || "General",
      a.userName,
      a.message
    ]);
    return { tables, transactions, inventory, auditLogs };
  }

  const CloudSync = {
    APPS_SCRIPT_CODE,

    onStatusChange(fn) {
      syncListeners.push(fn);
    },

    getStatus() {
      const s = AppStore.state && AppStore.state.settings ? AppStore.state.settings : {};
      return {
        configured: Boolean(s.appsScriptUrl),
        online: navigator.onLine,
        pendingSync: Boolean(s.pendingSync),
        lastSyncAt: s.lastSyncAt,
        syncing: syncInFlight
      };
    },

    schedulePush() {
      const cfg = AppStore.state && AppStore.state.settings;
      if (!cfg || !cfg.appsScriptUrl) return;
      cfg.pendingSync = true;
      AppStore.saveRawOnly();

      if (!cfg.autoSync) {
        notifySyncListeners(this.getStatus());
        return;
      }
      if (!navigator.onLine) {
        notifySyncListeners(this.getStatus());
        return;
      }
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = setTimeout(() => {
        this.pushToCloud();
      }, 2200);
      notifySyncListeners(this.getStatus());
    },

    async pushToCloud(customUrl) {
      const cfg = AppStore.state.settings;
      const url = (customUrl || cfg.appsScriptUrl || "").trim();
      if (!url) return { ok: false, error: "Sin URL de Apps Script configurada" };
      if (!navigator.onLine) {
        cfg.pendingSync = true;
        AppStore.saveRawOnly();
        notifySyncListeners(this.getStatus());
        return { ok: false, offline: true, error: "Sin conexión a internet. Guardado localmente." };
      }
      if (syncInFlight) return { ok: false, error: "Sincronización en curso" };

      syncInFlight = true;
      notifySyncListeners(this.getStatus());
      try {
        // Excluir imágenes base64 pesadas de evidencias (se conservan localmente) para sincronización rápida y ligera
        const stateClone = JSON.parse(JSON.stringify(AppStore.state));
        stateClone.evidences = (stateClone.evidences || []).slice(0, 20).map((ev) => ({
          id: ev.id,
          cameraId: ev.cameraId,
          cameraName: ev.cameraName,
          tableId: ev.tableId,
          tableName: ev.tableName,
          capturedBy: ev.capturedBy,
          note: ev.note,
          kind: ev.kind,
          dataUrl: "",
          createdAt: ev.createdAt
        }));
        const body = JSON.stringify({
          sheetId: extractSheetId(cfg.googleSheetUrl),
          state: stateClone,
          summary: buildReadableSummary(AppStore.state)
        });

        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || "Error en Apps Script");

        cfg.pendingSync = false;
        cfg.lastSyncAt = Date.now();
        AppStore.saveRawOnly();
        syncInFlight = false;
        notifySyncListeners(this.getStatus());
        return { ok: true, syncedAt: cfg.lastSyncAt };
      } catch (err) {
        cfg.pendingSync = true;
        AppStore.saveRawOnly();
        syncInFlight = false;
        notifySyncListeners(this.getStatus());
        return { ok: false, error: err.message || "Fallo de red" };
      }
    },

    async pullFromCloud(customUrl) {
      const cfg = AppStore.state.settings;
      const url = (customUrl || cfg.appsScriptUrl || "").trim();
      if (!url) return { ok: false, error: "Ingresa el link del Web App de Google Apps Script." };
      if (!navigator.onLine) return { ok: false, offline: true, error: "Sin conexión a internet." };

      syncInFlight = true;
      notifySyncListeners(this.getStatus());
      try {
        const sep = url.includes("?") ? "&" : "?";
        const sId = extractSheetId(cfg.googleSheetUrl);
        const pullUrl = url + sep + "action=pull" + (sId ? "&sheetId=" + encodeURIComponent(sId) : "") + "&_t=" + Date.now();
        const res = await fetch(pullUrl);
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || "Respuesta inválida");

        if (data.empty || !data.state) {
          syncInFlight = false;
          notifySyncListeners(this.getStatus());
          return { ok: true, empty: true };
        }

        // Conservar imágenes locales de evidencias si coinciden por id
        const localEvidences = (AppStore.state && AppStore.state.evidences) || [];
        const localMap = {};
        localEvidences.forEach((e) => { if (e.dataUrl) localMap[e.id] = e.dataUrl; });

        const merged = ensureSchema(data.state);
        if (Array.isArray(merged.evidences)) {
          merged.evidences = merged.evidences.map((ev) => ({
            ...ev,
            dataUrl: ev.dataUrl || localMap[ev.id] || ""
          }));
        }
        merged.settings.appsScriptUrl = url;
        if (cfg.googleSheetUrl) merged.settings.googleSheetUrl = cfg.googleSheetUrl;
        merged.settings.pendingSync = false;
        merged.settings.lastSyncAt = Date.now();
        AppStore.state = merged;
        AppStore.saveRawOnly();
        AppStore.broadcastTvUpdate();

        syncInFlight = false;
        notifySyncListeners(this.getStatus());
        return { ok: true, empty: false };
      } catch (err) {
        syncInFlight = false;
        notifySyncListeners(this.getStatus());
        return { ok: false, error: err.message || "No se pudo conectar con Google Sheets" };
      }
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      if (AppStore.state && AppStore.state.settings && AppStore.state.settings.appsScriptUrl && AppStore.state.settings.pendingSync) {
        CloudSync.pushToCloud();
      } else {
        notifySyncListeners(CloudSync.getStatus());
      }
    });
    window.addEventListener("offline", () => {
      notifySyncListeners(CloudSync.getStatus());
    });
  }

  const AppStore = {
    state: null,
    defaultTvConfig,

    load() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          this.state = ensureSchema(JSON.parse(raw));
          return this.state;
        }
        const legacyV2 = localStorage.getItem(LEGACY_V2_KEY);
        if (legacyV2) {
          this.state = ensureSchema(JSON.parse(legacyV2));
          this.saveRawOnly();
          return this.state;
        }
        const legacyRaw = localStorage.getItem(LEGACY_V1_KEY);
        if (legacyRaw) {
          this.state = ensureSchema(JSON.parse(legacyRaw));
          this.saveRawOnly();
          return this.state;
        }
      } catch (err) {
        console.warn("Error leyendo estado guardado, iniciando demo:", err);
      }
      this.state = createDefaultState();
      this.saveRawOnly();
      return this.state;
    },

    saveRawOnly() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
        this.broadcastTvUpdate();
        return true;
      } catch (err) {
        console.error("Error guardando en localStorage:", err);
        if (typeof global.onStorageQuotaError === "function") {
          global.onStorageQuotaError(err);
        }
        return false;
      }
    },

    save() {
      this.saveRawOnly();
      CloudSync.schedulePush();
      if (typeof LanSync !== "undefined") LanSync.pushState();
    },

    broadcastTvUpdate() {
      if (tvChannel) {
        try {
          tvChannel.postMessage({ type: "STATE_UPDATED", ts: Date.now() });
        } catch (_e) {}
      }
    },

    resetDemo() {
      const keepUrl = this.state && this.state.settings ? this.state.settings.appsScriptUrl : "";
      const keepSheet = this.state && this.state.settings ? this.state.settings.googleSheetUrl : "";
      this.state = createDefaultState();
      this.state.settings.appsScriptUrl = keepUrl;
      this.state.settings.googleSheetUrl = keepSheet;
      this.save();
      return this.state;
    },

    uid,
    escHtml,

    roundHalf(val) {
      return Math.round(Number(val || 0) * 2) / 2;
    },

    formatMoney(val) {
      const cur = (this.state && this.state.settings && this.state.settings.currency) || "$";
      const num = Number(val || 0);
      return cur + num.toFixed(2);
    },

    formatTime(ts) {
      if (!ts) return "--:--";
      return new Date(ts).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    },

    formatDateTime(ts) {
      if (!ts) return "--";
      return new Date(ts).toLocaleString("es-ES", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
    },

    formatDuration(ms) {
      const totalSec = Math.max(0, Math.floor(ms / 1000));
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      const pad = (n) => String(n).padStart(2, "0");
      return `${pad(h)}:${pad(m)}:${pad(s)}`;
    },

    getElapsedMs(table, nowTs) {
      if (!table || !table.session) return 0;
      const now = nowTs || Date.now();
      const s = table.session;
      const currentPause = s.pauseStartedAt ? (now - s.pauseStartedAt) : 0;
      return Math.max(0, now - s.startTime - (s.pausedAccumMs || 0) - currentPause);
    },

    isNightRateActive(nowTs) {
      const cfg = this.state.settings;
      if (!cfg.nightStart || !cfg.nightMultiplier) return false;
      const parts = cfg.nightStart.split(":");
      const nightMin = parseInt(parts[0], 10) * 60 + parseInt(parts[1] || "0", 10);
      const d = new Date(nowTs || Date.now());
      const curMin = d.getHours() * 60 + d.getMinutes();
      return curMin >= nightMin || curMin < 6 * 60;
    },

    isHappyHourActive(nowTs) {
      const cfg = this.state.settings;
      if (!cfg.happyHourEnabled || !cfg.happyHourStart || !cfg.happyHourEnd || !cfg.happyHourDiscount) return false;
      const toMin = (str) => {
        const p = String(str).split(":");
        return parseInt(p[0] || "0", 10) * 60 + parseInt(p[1] || "0", 10);
      };
      const startM = toMin(cfg.happyHourStart);
      const endM = toMin(cfg.happyHourEnd);
      const d = new Date(nowTs || Date.now());
      const curMin = d.getHours() * 60 + d.getMinutes();
      if (startM <= endM) return curMin >= startM && curMin < endM;
      return curMin >= startM || curMin < endM;
    },

    calculateTableCharge(table, nowTs) {
      if (!table || !table.session) {
        return { elapsedMs: 0, billedMinutes: 0, timeCharge: 0, itemsCharge: 0, subtotal: 0, effectiveRate: 0, happyHourDiscountPct: 0, happyHourSavings: 0 };
      }
      const elapsedMs = this.getElapsedMs(table, nowTs);
      const rawMinutes = Math.max(1, Math.ceil(elapsedMs / 60000));
      const mode = (this.state.settings && this.state.settings.billingMode) || "minute";
      const minMins = Math.max(1, Number((this.state.settings && this.state.settings.minBillingMinutes) || 15));
      let billedMinutes = rawMinutes;

      if (mode === "minute") {
        billedMinutes = Math.max(minMins, rawMinutes);
      } else if (mode === "quarter") {
        billedMinutes = Math.ceil(rawMinutes / 15) * 15;
      } else if (mode === "half") {
        billedMinutes = Math.ceil(rawMinutes / 30) * 30;
      } else if (mode === "hour") {
        billedMinutes = Math.ceil(rawMinutes / 60) * 60;
      }

      const baseRate = Number(table.session.ratePerHour || table.ratePerHour || 0);
      const nightBonus = this.isNightRateActive(nowTs) ? (Number(this.state.settings.nightMultiplier || 0) / 100) : 0;
      const d = new Date(nowTs || Date.now());
      const wkDays = this.state.settings.weekendDays || [5, 6];
      const wkBonus = (this.state.settings.weekendRatePct && wkDays.includes(d.getDay()))
        ? (Number(this.state.settings.weekendRatePct || 0) / 100)
        : 0;
      const effectiveRate = baseRate * (1 + nightBonus + wkBonus);

      const grossTimeCharge = Number(((billedMinutes / 60) * effectiveRate).toFixed(2));
      const hhPct = this.isHappyHourActive(nowTs) ? Number(this.state.settings.happyHourDiscount || 0) : 0;
      const hhSavings = Number((grossTimeCharge * (hhPct / 100)).toFixed(2));
      const timeCharge = this.roundHalf(Math.max(0, grossTimeCharge - hhSavings));
      const itemsCharge = (table.session.items || []).reduce((acc, it) => acc + Number(it.price) * Number(it.qty), 0);

      return {
        elapsedMs,
        rawMinutes,
        billedMinutes,
        effectiveRate,
        happyHourDiscountPct: hhPct,
        happyHourSavings: hhSavings,
        timeCharge,
        itemsCharge: Number(itemsCharge.toFixed(2)),
        subtotal: this.roundHalf(timeCharge + itemsCharge)
      };
    },

    getActiveShift(userId) {
      if (userId) {
        const own = this.state.shifts.find((s) => s.status === "open" && s.userId === userId);
        if (own) return own;
      }
      return this.state.shifts.find((s) => s.status === "open") || null;
    },

    addAudit(entry) {
      const record = {
        id: uid("aud"),
        type: entry.type || "TABLE",
        tableId: entry.tableId || null,
        cameraId: entry.cameraId || null,
        userId: entry.userId || null,
        userName: entry.userName || "Sistema",
        message: entry.message || "",
        evidenceId: entry.evidenceId || null,
        createdAt: Date.now()
      };
      this.state.auditLogs.unshift(record);
      if (this.state.auditLogs.length > 500) {
        this.state.auditLogs.length = 500;
      }
      this.save();
      return record;
    }
  };

  // ---------- LAN MULTI-CAJA SYNC & DOMÓTICA (V3.0) ----------
  const LanSync = {
    ws: null,
    enabled: false,
    serverInfo: null,
    _pushTimer: null,
    _pollTimer: null,
    _reconnectTimer: null,
    _onRemoteUpdate: null,
    onAssignTable: null,
    getBaseUrl() {
      if (window.location.protocol.startsWith("http")) return window.location.origin;
      const custom = AppStore.state && AppStore.state.settings && AppStore.state.settings.lanServerUrl;
      if (custom && custom.startsWith("http")) return custom.replace(/\/+$/, "");
      return "";
    },
    _connectWs() {
      const base = this.getBaseUrl();
      if (!base || !this.enabled) return;
      try {
        if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
        const wsUrl = base.replace(/^http/, "ws") + "/ws";
        this.ws = new WebSocket(wsUrl);
        this.ws.onmessage = async (ev) => {
          if (ev.data === "STATE_UPDATED") {
            await this.pullState(this._onRemoteUpdate);
          } else if (typeof ev.data === "string" && ev.data.startsWith("ASSIGN_TABLE:")) {
            const parts = ev.data.split(":");
            if (parts.length >= 3 && typeof this.onAssignTable === "function") {
              this.onAssignTable(parts[1], parts.slice(2).join(":"));
            }
          }
        };
        this.ws.onclose = () => {
          clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(() => this._connectWs(), 3000);
        };
        this.ws.onerror = () => {
          try { this.ws.close(); } catch (_e) {}
        };
      } catch (_e) {}
    },
    async init(onRemoteUpdate) {
      this._onRemoteUpdate = onRemoteUpdate;
      const base = this.getBaseUrl();
      if (!base) return;
      try {
        const res = await fetch(base + "/api/health", { cache: "no-store" });
        if (!res.ok) return;
        this.serverInfo = await res.json();
        this.enabled = true;
        await this.pullState(onRemoteUpdate);
        this._connectWs();
        if (!this._pollTimer) {
          this._pollTimer = setInterval(() => this.pullState(this._onRemoteUpdate), 3000);
        }
      } catch (_e) {
        this.enabled = false;
      }
    },
    async registerDevice(payload) {
      if (!this.enabled) return;
      const base = this.getBaseUrl();
      if (!base) return;
      try {
        await fetch(base + "/api/devices/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      } catch (_e) {}
    },
    async scanNetwork() {
      const base = this.getBaseUrl();
      if (!base || !this.enabled) return null;
      try {
        const r = await fetch(base + "/api/network/scan", { cache: "no-store" });
        return r.ok ? await r.json() : null;
      } catch (_e) {
        return null;
      }
    },
    async assignTvDevice(clientId, tableId) {
      const base = this.getBaseUrl();
      if (!base || !this.enabled) return false;
      try {
        const r = await fetch(base + "/api/devices/assign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, tableId })
        });
        return r.ok;
      } catch (_e) {
        return false;
      }
    },
    async pullState(onRemoteUpdate) {
      const base = this.getBaseUrl();
      if (!base || !this.enabled) return;
      try {
        const r = await fetch(base + "/api/state", { cache: "no-store" });
        if (!r.ok) return;
        const data = await r.json();
        if (data && data.state && data.state.tables) {
          AppStore.state = ensureSchema(data.state);
          AppStore.saveRawOnly();
          if (typeof onRemoteUpdate === "function") onRemoteUpdate();
        }
      } catch (_e) {}
    },
    pushState() {
      if (!this.enabled) return;
      const base = this.getBaseUrl();
      if (!base) return;
      clearTimeout(this._pushTimer);
      this._pushTimer = setTimeout(() => {
        fetch(base + "/api/state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: AppStore.state })
        }).catch(() => {});
      }, 150);
    },
    triggerRelay(url) {
      if (!url || !url.startsWith("http")) return;
      fetch(url, { mode: "no-cors" }).catch(() => {});
    }
  };

  global.AppStore = AppStore;
  global.CloudSync = CloudSync;
  global.EvidenceDB = EvidenceDB;
  global.LanSync = LanSync;
  global.hashPin = hashPin;
  global.verifyPin = verifyPin;
})(window);
