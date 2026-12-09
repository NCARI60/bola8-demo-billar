(function (global) {
  "use strict";

  const BALL_COLORS = [
    "#f8fafc", // cue
    "#eab308", // 1
    "#2563eb", // 2
    "#dc2626", // 3
    "#7c3aed", // 4
    "#ea580c", // 5
    "#16a34a", // 6
    "#991b1b", // 7
    "#111827", // 8
    "#facc15"  // 9
  ];

  const simBallsMap = {};
  const liveMediaStreams = {}; // camId -> { stream, videoEl, imgEl, prevFrame }
  const activeRecorders = {};  // camId -> { recorder, chunks }
  let animRafId = null;

  function initSimBalls(camId, tableType) {
    if (simBallsMap[camId]) return simBallsMap[camId];
    const count = tableType === "carambola" ? 3 : 10;
    const balls = [];
    for (let i = 0; i < count; i++) {
      balls.push({
        x: 90 + ((i * 37) % 240),
        y: 65 + ((i * 29) % 105),
        vx: (i % 2 === 0 ? 1 : -1) * (0.65 + (i % 3) * 0.35),
        vy: (i % 3 === 0 ? -1 : 1) * (0.55 + (i % 2) * 0.4),
        color: tableType === "carambola" ? ["#f8fafc", "#eab308", "#dc2626"][i] : BALL_COLORS[i % BALL_COLORS.length],
        num: i
      });
    }
    simBallsMap[camId] = balls;
    return balls;
  }

  function drawBilliardSim(canvas, cam, table) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const tType = table ? table.type : "pool";
    const isMoving = table && (table.status === "occupied" || cam.unauthorizedActivity);

    // Background floor
    ctx.fillStyle = "#0a0e14";
    ctx.fillRect(0, 0, w, h);

    // Table wood rails
    const padX = 34;
    const padY = 26;
    const tw = w - padX * 2;
    const th = h - padY * 2;
    ctx.fillStyle = "#4b2e19";
    ctx.fillRect(padX - 10, padY - 10, tw + 20, th + 20);

    // Felt color
    ctx.fillStyle = tType === "carambola" ? "#114c82" : (tType === "snooker" ? "#0e5e3c" : "#0c5638");
    ctx.fillRect(padX, padY, tw, th);

    // Inner cushion border
    ctx.strokeStyle = "rgba(255,255,255,0.14)";
    ctx.lineWidth = 2;
    ctx.strokeRect(padX + 4, padY + 4, tw - 8, th - 8);

    // Head string line
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX + tw * 0.25, padY + 4);
    ctx.lineTo(padX + tw * 0.25, padY + th - 4);
    ctx.stroke();

    // Pockets for pool & snooker
    if (tType !== "carambola") {
      ctx.fillStyle = "#050709";
      const pockets = [
        [padX + 4, padY + 4],
        [padX + tw / 2, padY + 2],
        [padX + tw - 4, padY + 4],
        [padX + 4, padY + th - 4],
        [padX + tw / 2, padY + th - 2],
        [padX + tw - 4, padY + th - 4]
      ];
      pockets.forEach(([px, py]) => {
        ctx.beginPath();
        ctx.arc(px, py, 8, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Balls
    const balls = initSimBalls(cam.id, tType);
    const minX = padX + 12;
    const maxX = padX + tw - 12;
    const minY = padY + 12;
    const maxY = padY + th - 12;

    balls.forEach((b) => {
      if (isMoving) {
        b.x += b.vx;
        b.y += b.vy;
        if (b.x < minX || b.x > maxX) b.vx *= -1;
        if (b.y < minY || b.y > maxY) b.vy *= -1;
        b.x = Math.max(minX, Math.min(maxX, b.x));
        b.y = Math.max(minY, Math.min(maxY, b.y));
      }
      ctx.beginPath();
      ctx.arc(b.x, b.y, 5.2, 0, Math.PI * 2);
      ctx.fillStyle = b.color;
      ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.6)";
      ctx.lineWidth = 1;
      ctx.stroke();
    });

    // Cue stick silhouette when playing
    if (isMoving) {
      const cue = balls[0];
      const angle = (Date.now() / 1100) % (Math.PI * 2);
      ctx.strokeStyle = "#d4a373";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cue.x + Math.cos(angle) * 14, cue.y + Math.sin(angle) * 14);
      ctx.lineTo(cue.x + Math.cos(angle) * 72, cue.y + Math.sin(angle) * 72);
      ctx.stroke();
    }

    // Subtle CCTV scanlines
    ctx.fillStyle = "rgba(255, 255, 255, 0.025)";
    for (let y = 0; y < h; y += 4) {
      ctx.fillRect(0, y, w, 1);
    }

    // Unauthorized motion warning box inside CCTV frame
    if (cam.unauthorizedActivity) {
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(padX - 2, padY - 2, tw + 4, th + 4);
      ctx.fillStyle = "rgba(239, 68, 68, 0.85)";
      ctx.fillRect(padX, padY, 215, 20);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 10px Consolas, monospace";
      ctx.fillText("⚠ MOVIMIENTO SIN REGISTRO DE MESA", padX + 6, padY + 13);
    }
  }

  function detectCanvasMotion(camId, ctx, w, h) {
    const entry = liveMediaStreams[camId];
    if (!entry) return { ballDetected: false, externalIgnored: false, ballBoxes: [] };
    try {
      // V2.0: Zona ROI centrada en el paño (excluye 15% bordes de pasillos)
      const rx = Math.floor(w * 0.15);
      const ry = Math.floor(h * 0.15);
      const rw = Math.max(20, Math.floor(w * 0.70));
      const rh = Math.max(12, Math.floor(h * 0.70));
      const frame = ctx.getImageData(rx, ry, rw, rh).data;
      if (!entry.prevFrame || entry.prevFrame.length !== frame.length) {
        entry.prevFrame = new Uint8ClampedArray(frame);
        entry.motionStreak = 0;
        return { ballDetected: false, externalIgnored: false, ballBoxes: [] };
      }

      // 1. Estimar color dominante del paño en el ROI
      let fR = 0, fG = 0, fB = 0, fCnt = 0;
      for (let i = 0; i < frame.length; i += 64) {
        fR += frame[i];
        fG += frame[i + 1];
        fB += frame[i + 2];
        fCnt++;
      }
      const feltR = fCnt ? fR / fCnt : 20;
      const feltG = fCnt ? fG / fCnt : 90;
      const feltB = fCnt ? fB / fCnt : 50;

      // 2. Analizar grilla 20x12 dentro del ROI para distinguir bolas vs personas/objetos grandes
      const cols = 20;
      const rows = 12;
      const cw = rw / cols;
      const ch = rh / rows;
      const activeGrid = new Uint8Array(cols * rows);
      const contrastGrid = new Uint8Array(cols * rows);
      let activeCount = 0;

      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const sx = Math.floor(gx * cw);
          const sy = Math.floor(gy * ch);
          const ex = Math.min(rw, Math.floor((gx + 1) * cw));
          const ey = Math.min(rh, Math.floor((gy + 1) * ch));
          let changed = 0;
          let sampled = 0;
          let contrastHits = 0;
          for (let py = sy; py < ey; py += 2) {
            for (let px = sx; px < ex; px += 2) {
              const idx = (py * rw + px) * 4;
              const diff = Math.abs(frame[idx] - entry.prevFrame[idx]) +
                           Math.abs(frame[idx + 1] - entry.prevFrame[idx + 1]) +
                           Math.abs(frame[idx + 2] - entry.prevFrame[idx + 2]);
              sampled++;
              if (diff > 70) {
                changed++;
                const feltDist = Math.abs(frame[idx] - feltR) + Math.abs(frame[idx + 1] - feltG) + Math.abs(frame[idx + 2] - feltB);
                if (feltDist > 45) contrastHits++;
              }
            }
          }
          if (sampled > 0 && (changed / sampled) > 0.18) {
            activeGrid[gy * cols + gx] = 1;
            if (contrastHits >= Math.max(1, changed * 0.4)) {
              contrastGrid[gy * cols + gx] = 1;
            }
            activeCount++;
          }
        }
      }
      entry.prevFrame.set(frame);

      // Si >28% de la mesa cambió a la vez, es una persona pasando, sombra o cambio de luz
      if (activeCount > cols * rows * 0.28) {
        entry.motionStreak = 0;
        return { ballDetected: false, externalIgnored: true, ballBoxes: [] };
      }

      // 3. Agrupar celdas activas para filtrar por tamaño de bola (1-3 celdas) vs cuerpo/brazo (>=5 celdas)
      const visited = new Uint8Array(cols * rows);
      const ballBoxes = [];
      let hasLargeObject = false;

      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const startIdx = gy * cols + gx;
          if (!activeGrid[startIdx] || visited[startIdx]) continue;
          const queue = [[gx, gy]];
          visited[startIdx] = 1;
          let minX = gx, maxX = gx, minY = gy, maxY = gy, size = 0, contrastCells = 0;

          while (queue.length) {
            const [cx, cy] = queue.shift();
            size++;
            if (contrastGrid[cy * cols + cx]) contrastCells++;
            if (cx < minX) minX = cx;
            if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;
            const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
            for (let d = 0; d < 4; d++) {
              const nx = cx + dirs[d][0];
              const ny = cy + dirs[d][1];
              if (nx >= 0 && nx < cols && ny >= 0 && ny < rows) {
                const nIdx = ny * cols + nx;
                if (activeGrid[nIdx] && !visited[nIdx]) {
                  visited[nIdx] = 1;
                  queue.push([nx, ny]);
                }
              }
            }
          }

          const spanW = maxX - minX + 1;
          const spanH = maxY - minY + 1;
          if (size >= 5 || spanW >= 4 || spanH >= 4) {
            hasLargeObject = true;
          } else if (size >= 1 && size <= 3 && contrastCells >= 1) {
            ballBoxes.push({
              x: rx + (minX + spanW / 2) * cw,
              y: ry + (minY + spanH / 2) * ch,
              r: Math.max(6, Math.min(cw, ch) * 0.55)
            });
          }
        }
      }

      if (hasLargeObject || ballBoxes.length === 0) {
        entry.motionStreak = Math.max(0, (entry.motionStreak || 0) - 1);
        return { ballDetected: false, externalIgnored: hasLargeObject, ballBoxes: [] };
      }

      entry.motionStreak = (entry.motionStreak || 0) + 1;
      // Requiere 4 frames consecutivos (~0.32s) de movimiento exclusivo de bolas
      return {
        ballDetected: entry.motionStreak >= 4,
        externalIgnored: false,
        ballBoxes
      };
    } catch (_e) {
      return { ballDetected: false, externalIgnored: false, ballBoxes: [] };
    }
  }

  function renderSingleCameraFrame(cam) {
    const canvas = document.getElementById("camCanvas_" + cam.id);
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const table = AppStore.state.tables.find((t) => t.id === cam.tableId) || null;
    const media = liveMediaStreams[cam.id];
    let externalIgnored = false;

    if ((cam.mode === "webcam" || cam.mode === "video") && media && media.videoEl && media.videoEl.readyState >= 2) {
      ctx.drawImage(media.videoEl, 0, 0, canvas.width, canvas.height);
      const res = detectCanvasMotion(cam.id, ctx, canvas.width, canvas.height);
      externalIgnored = res.externalIgnored;
      if (res.ballBoxes.length) {
        ctx.save();
        ctx.strokeStyle = "#10b981";
        ctx.lineWidth = 2;
        res.ballBoxes.forEach((b) => {
          ctx.beginPath();
          ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
          ctx.stroke();
        });
        ctx.restore();
      }
      if (res.ballDetected) {
        const now = Date.now();
        cam.lastMotionAt = now;
        const cooldownOk = !cam.lastAlertAt || (now - cam.lastAlertAt > 10000);
        if (table && (table.status === "available" || table.status === "paused" || table.status === "maintenance")) {
          if (!cam.unauthorizedActivity && cooldownOk) {
            cam.unauthorizedActivity = true;
            cam.lastAlertAt = now;
            if (typeof global.onCameraDiscrepancyDetected === "function") {
              global.onCameraDiscrepancyDetected(cam, table);
            }
          }
        }
      }
    } else if (cam.mode === "url" && media && media.imgEl && media.imgEl.complete && media.imgEl.naturalWidth > 0) {
      try {
        ctx.drawImage(media.imgEl, 0, 0, canvas.width, canvas.height);
      } catch (_e) {
        drawBilliardSim(canvas, cam, table);
      }
    } else {
      drawBilliardSim(canvas, cam, table);
    }

    if (externalIgnored) {
      ctx.fillStyle = "rgba(245, 158, 11, 0.85)";
      ctx.fillRect(6, 6, 210, 18);
      ctx.fillStyle = "#111827";
      ctx.font = "bold 10px Consolas, monospace";
      ctx.fillText("👤 Obj. externo ignorado (no bolas)", 10, 18);
    }

    // Burn-in HUD timestamp for recording/snapshot consistency
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(0, canvas.height - 18, canvas.width, 18);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "10px Consolas, monospace";
    const statusTxt = table ? table.status.toUpperCase() : "SIN MESA";
    const stamp = `${cam.name} | ${table ? table.name : ""} [${statusTxt}] | ${new Date().toLocaleString("es-ES")}`;
    ctx.fillText(stamp.slice(0, 76), 6, canvas.height - 5);
  }

  function startLoop() {
    if (animRafId) return;
    let lastTick = 0;
    function frame(ts) {
      if (ts - lastTick >= 80) { // ~12.5 fps smooth and CPU-friendly
        lastTick = ts;
        if (AppStore.state && AppStore.state.cameras) {
          AppStore.state.cameras.forEach(renderSingleCameraFrame);
        }
      }
      animRafId = requestAnimationFrame(frame);
    }
    animRafId = requestAnimationFrame(frame);
  }

  async function setWebcamSource(camId, deviceId) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      const host = window.location.hostname || "archivo local";
      throw new Error(
        `El navegador bloquea la webcam en "${window.location.protocol}//${host}". ` +
        `Abre el sistema en http://localhost:8128/index_v3.html en la PC conectada a la cámara.`
      );
    }
    stopStream(camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    let stream;
    try {
      const constraints = {
        video: deviceId ? { deviceId: { exact: deviceId }, width: 640, height: 360 } : { width: 640, height: 360 },
        audio: false
      };
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      if (deviceId) {
        // Fallback si el deviceId guardado ya no está disponible
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360 }, audio: false });
      } else {
        throw err;
      }
    }
    const videoEl = document.createElement("video");
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    await videoEl.play();
    liveMediaStreams[camId] = { stream, videoEl, prevFrame: null, motionStreak: 0 };
    cam.mode = "webcam";
    cam.deviceId = deviceId || "";
    AppStore.save();
  }

  function setVideoFileSource(camId, file) {
    stopStream(camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam || !file) return;
    const url = URL.createObjectURL(file);
    const videoEl = document.createElement("video");
    videoEl.src = url;
    videoEl.loop = true;
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.play().catch(() => {});
    liveMediaStreams[camId] = { objectUrl: url, videoEl, prevFrame: null };
    cam.mode = "video";
    cam.url = file.name;
    AppStore.save();
  }

  function setUrlSource(camId, url) {
    stopStream(camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    const imgEl = new Image();
    imgEl.crossOrigin = "anonymous";
    imgEl.src = url;
    const timer = setInterval(() => {
      if (cam.mode !== "url") {
        clearInterval(timer);
        return;
      }
      const sep = url.includes("?") ? "&" : "?";
      imgEl.src = url + sep + "_t=" + Date.now();
    }, 1000);
    liveMediaStreams[camId] = { imgEl, refreshTimer: timer, prevFrame: null };
    cam.mode = "url";
    cam.url = url;
    AppStore.save();
  }

  function setSimSource(camId) {
    stopStream(camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    cam.mode = "sim";
    cam.url = "";
    AppStore.save();
  }

  function stopStream(camId) {
    const entry = liveMediaStreams[camId];
    if (!entry) return;
    if (entry.stream) {
      entry.stream.getTracks().forEach((t) => t.stop());
    }
    if (entry.videoEl) {
      try {
        entry.videoEl.pause();
        entry.videoEl.srcObject = null;
        entry.videoEl.removeAttribute("src");
        entry.videoEl.load();
      } catch (_e) {}
    }
    if (entry.objectUrl) {
      URL.revokeObjectURL(entry.objectUrl);
    }
    if (entry.refreshTimer) {
      clearInterval(entry.refreshTimer);
    }
    delete liveMediaStreams[camId];
  }

  function captureSnapshot(camId, auditorName, note) {
    const canvas = document.getElementById("camCanvas_" + camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!canvas || !cam) return null;
    const table = AppStore.state.tables.find((t) => t.id === cam.tableId);
    renderSingleCameraFrame(cam);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    const evId = AppStore.uid("ev");

    const hasIdb = typeof global.EvidenceDB !== "undefined" && typeof indexedDB !== "undefined";
    const evidence = {
      id: evId,
      cameraId: cam.id,
      cameraName: cam.name,
      tableId: table ? table.id : null,
      tableName: table ? table.name : "Sin mesa",
      capturedBy: auditorName,
      note: note || "Captura de auditoría CCTV",
      kind: "image",
      inIndexedDb: hasIdb,
      dataUrl: hasIdb ? null : dataUrl,
      createdAt: Date.now()
    };

    if (hasIdb) {
      global.EvidenceDB.put(evId, dataUrl);
    }

    AppStore.state.evidences.unshift(evidence);
    if (AppStore.state.evidences.length > 40) {
      const removed = AppStore.state.evidences.slice(40);
      AppStore.state.evidences.length = 40;
      if (hasIdb) {
        removed.forEach((r) => global.EvidenceDB.del(r.id));
      }
    }
    AppStore.addAudit({
      type: "SNAPSHOT",
      tableId: evidence.tableId,
      cameraId: cam.id,
      userName: auditorName,
      message: `Captura CCTV en ${cam.name} (${evidence.tableName}): ${evidence.note}`,
      evidenceId: evidence.id
    });
    return { ...evidence, dataUrl };
  }

  function pickSupportedMimeType() {
    if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return null;
    const candidates = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || null;
  }

  function toggleRecording(camId, auditorName, onFinished) {
    if (activeRecorders[camId]) {
      try {
        activeRecorders[camId].recorder.stop();
      } catch (_e) {
        delete activeRecorders[camId];
      }
      return false; // stopped
    }
    const canvas = document.getElementById("camCanvas_" + camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!canvas || !cam || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
      return null;
    }
    const stream = canvas.captureStream(12);
    const chunks = [];
    const mime = pickSupportedMimeType();
    const options = mime ? { mimeType: mime } : undefined;
    const recorder = options ? new MediaRecorder(stream, options) : new MediaRecorder(stream);

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onerror = () => {
      if (activeRecorders[camId] && activeRecorders[camId].maxTimer) {
        clearTimeout(activeRecorders[camId].maxTimer);
      }
      stream.getTracks().forEach((t) => t.stop());
      delete activeRecorders[camId];
      if (typeof onFinished === "function") onFinished();
    };
    recorder.onstop = () => {
      if (activeRecorders[camId] && activeRecorders[camId].maxTimer) {
        clearTimeout(activeRecorders[camId].maxTimer);
      }
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: mime || "video/webm" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `auditoria_${cam.id}_${Date.now()}.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      const table = AppStore.state.tables.find((t) => t.id === cam.tableId);
      AppStore.addAudit({
        type: "SNAPSHOT",
        tableId: table ? table.id : null,
        cameraId: cam.id,
        userName: auditorName,
        message: `Grabación de clip de auditoría descargada (${cam.name})`
      });
      delete activeRecorders[camId];
      if (typeof onFinished === "function") onFinished();
    };

    recorder.start(1000);
    // Límite automático de 120s para proteger RAM
    const maxTimer = setTimeout(() => {
      if (activeRecorders[camId]) {
        try { activeRecorders[camId].recorder.stop(); } catch (_e) {}
      }
    }, 120000);

    activeRecorders[camId] = { recorder, chunks, stream, maxTimer };
    return true; // recording started
  }

  function cleanupAll() {
    Object.keys(activeRecorders).forEach((camId) => {
      try { activeRecorders[camId].recorder.stop(); } catch (_e) {}
    });
    Object.keys(liveMediaStreams).forEach(stopStream);
  }

  global.addEventListener("beforeunload", cleanupAll);

  function isRecording(camId) {
    return Boolean(activeRecorders[camId]);
  }

  global.CameraEngine = {
    startLoop,
    setWebcamSource,
    setVideoFileSource,
    setUrlSource,
    setSimSource,
    captureSnapshot,
    toggleRecording,
    isRecording
  };
})(window);
