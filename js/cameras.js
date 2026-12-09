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
    if (!entry) return false;
    try {
      const frame = ctx.getImageData(0, 0, w, h).data;
      if (!entry.prevFrame) {
        entry.prevFrame = new Uint8ClampedArray(frame);
        return false;
      }
      let diffPixels = 0;
      const step = 16; // sample every 4th pixel for speed
      for (let i = 0; i < frame.length; i += step) {
        const diff = Math.abs(frame[i] - entry.prevFrame[i]) +
                     Math.abs(frame[i + 1] - entry.prevFrame[i + 1]) +
                     Math.abs(frame[i + 2] - entry.prevFrame[i + 2]);
        if (diff > 75) diffPixels++;
      }
      entry.prevFrame.set(frame);
      const sampledTotal = frame.length / step;
      return (diffPixels / sampledTotal) > 0.04;
    } catch (_e) {
      return false;
    }
  }

  function renderSingleCameraFrame(cam) {
    const canvas = document.getElementById("camCanvas_" + cam.id);
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const table = AppStore.state.tables.find((t) => t.id === cam.tableId) || null;
    const media = liveMediaStreams[cam.id];

    if ((cam.mode === "webcam" || cam.mode === "video") && media && media.videoEl && media.videoEl.readyState >= 2) {
      ctx.drawImage(media.videoEl, 0, 0, canvas.width, canvas.height);
      const moved = detectCanvasMotion(cam.id, ctx, canvas.width, canvas.height);
      if (moved) {
        cam.lastMotionAt = Date.now();
        if (table && (table.status === "available" || table.status === "paused" || table.status === "maintenance")) {
          if (!cam.unauthorizedActivity) {
            cam.unauthorizedActivity = true;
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
    stopStream(camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    const constraints = {
      video: deviceId ? { deviceId: { exact: deviceId }, width: 640, height: 360 } : { width: 640, height: 360 },
      audio: false
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const videoEl = document.createElement("video");
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    await videoEl.play();
    liveMediaStreams[camId] = { stream, videoEl, prevFrame: null };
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
    const dataUrl = canvas.toDataURL("image/jpeg", 0.75);

    const evidence = {
      id: AppStore.uid("ev"),
      cameraId: cam.id,
      cameraName: cam.name,
      tableId: table ? table.id : null,
      tableName: table ? table.name : "Sin mesa",
      capturedBy: auditorName,
      note: note || "Captura de auditoría CCTV",
      kind: "image",
      dataUrl,
      createdAt: Date.now()
    };
    AppStore.state.evidences.unshift(evidence);
    if (AppStore.state.evidences.length > 40) {
      AppStore.state.evidences.length = 40;
    }
    AppStore.addAudit({
      type: "SNAPSHOT",
      tableId: evidence.tableId,
      cameraId: cam.id,
      userName: auditorName,
      message: `Captura CCTV en ${cam.name} (${evidence.tableName}): ${evidence.note}`,
      evidenceId: evidence.id
    });
    return evidence;
  }

  function toggleRecording(camId, auditorName, onFinished) {
    if (activeRecorders[camId]) {
      activeRecorders[camId].recorder.stop();
      return false; // stopped
    }
    const canvas = document.getElementById("camCanvas_" + camId);
    const cam = AppStore.state.cameras.find((c) => c.id === camId);
    if (!canvas || !cam || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
      return null;
    }
    const stream = canvas.captureStream(12);
    const chunks = [];
    const recorder = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported("video/webm") ? "video/webm" : "" });
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: "video/webm" });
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
    recorder.start();
    activeRecorders[camId] = { recorder, chunks };
    return true; // recording started
  }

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
