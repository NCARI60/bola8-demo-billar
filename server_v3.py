import asyncio
import json
import os
import re
import socket
import ssl
import subprocess
import time
from pathlib import Path

from starlette.applications import Starlette
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import FileResponse, JSONResponse, RedirectResponse
from starlette.routing import Mount, Route, WebSocketRoute
from starlette.staticfiles import StaticFiles
from starlette.websockets import WebSocket, WebSocketDisconnect
import uvicorn

BASE_DIR = Path(__file__).resolve().parent
STATE_FILE = BASE_DIR / "bola8_lan_state_v3.json"
clients: set[WebSocket] = set()
connected_devices: dict[str, dict] = {}


def get_local_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


async def broadcast_ws(msg: str):
    dead = []
    for ws in list(clients):
        try:
            await ws.send_text(msg)
        except Exception:
            dead.append(ws)
    for ws in dead:
        clients.discard(ws)


def get_proto():
    return "https" if ((BASE_DIR / "cert.pem").exists() and (BASE_DIR / "key.pem").exists()) else "http"


def get_tv_port():
    return 8129 if get_proto() == "https" else 8128


async def health(_request):
    return JSONResponse({
        "ok": True,
        "version": "3.0",
        "proto": get_proto(),
        "serverIp": get_local_ip(),
        "port": 8128,
        "tvProto": "http",
        "tvPort": get_tv_port(),
    })


async def get_state(_request):
    if STATE_FILE.exists():
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            return JSONResponse({"state": data})
        except Exception:
            pass
    return JSONResponse({"state": None})


async def post_state(request):
    body = await request.json()
    state = body.get("state")
    if state:
        STATE_FILE.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        await broadcast_ws("STATE_UPDATED")
    return JSONResponse({"ok": True})


async def register_device(request):
    body = await request.json()
    client_id = str(body.get("clientId") or "").strip()
    if not client_id:
        return JSONResponse({"ok": False}, status_code=400)
    ip = request.client.host if request.client else "unknown"
    connected_devices[client_id] = {
        "clientId": client_id,
        "kind": body.get("kind", "pc"),
        "name": body.get("name", "Dispositivo"),
        "tableId": body.get("tableId", ""),
        "ip": ip,
        "lastSeen": time.time(),
    }
    return JSONResponse({"ok": True, "ip": ip})


async def list_devices(_request):
    now = time.time()
    active = [d for d in connected_devices.values() if (now - d["lastSeen"]) < 45]
    return JSONResponse({
        "serverIp": get_local_ip(),
        "port": 8128,
        "devices": active,
    })


async def assign_tv_device(request):
    body = await request.json()
    client_id = str(body.get("clientId") or "").strip()
    table_id = str(body.get("tableId") or "").strip()
    if not client_id or not table_id:
        return JSONResponse({"ok": False}, status_code=400)
    if client_id in connected_devices:
        connected_devices[client_id]["tableId"] = table_id
    await broadcast_ws(f"ASSIGN_TABLE:{client_id}:{table_id}")
    return JSONResponse({"ok": True})


def _sync_scan_wifi():
    server_ip = get_local_ip()
    found_by_ip: dict[str, dict] = {}

    # 1. SSDP Discovery para detectar Smart TVs / Chromecast / Roku / DLNA en Wi-Fi
    ssdp_msg = (
        "M-SEARCH * HTTP/1.1\r\n"
        "HOST: 239.255.255.250:1900\r\n"
        "MAN: \"ssdp:discover\"\r\n"
        "MX: 1\r\n"
        "ST: ssdp:all\r\n\r\n"
    ).encode("utf-8")
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.settimeout(1.2)
        sock.sendto(ssdp_msg, ("239.255.255.250", 1900))
        deadline = time.time() + 1.2
        while time.time() < deadline:
            try:
                data, addr = sock.recvfrom(4096)
                ip = addr[0]
                text = data.decode("utf-8", errors="ignore")
                srv = ""
                for line in text.splitlines():
                    if line.lower().startswith("server:"):
                        srv = line.split(":", 1)[1].strip()
                        break
                is_tv = any(k in text.lower() for k in ("tv", "samsung", "lg", "sony", "roku", "android", "bravia", "mediarenderer", "dial"))
                if ip not in found_by_ip or is_tv:
                    found_by_ip[ip] = {
                        "ip": ip,
                        "kind": "Smart TV / Media" if is_tv else "Dispositivo UPnP",
                        "info": srv or "SSDP Detectado",
                        "mac": "",
                    }
            except socket.timeout:
                break
        sock.close()
    except Exception:
        pass

    # 2. Tabla ARP local para detectar PCs, Tablets y Celulares en la misma subred Wi-Fi
    prefix = ".".join(server_ip.split(".")[:3]) + "." if "." in server_ip else ""
    try:
        out = subprocess.check_output(["arp", "-a"], text=True, encoding="utf-8", errors="ignore", timeout=2)
        for line in out.splitlines():
            m = re.search(r"(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F-]{17})\s+(\w+)", line)
            if m:
                ip, mac, kind = m.group(1), m.group(2), m.group(3)
                if prefix and ip.startswith(prefix) and not ip.endswith(".255") and ip != server_ip:
                    if ip not in found_by_ip:
                        found_by_ip[ip] = {
                            "ip": ip,
                            "kind": "PC / Tablet / Móvil (Wi-Fi)",
                            "info": f"Red local ({kind})",
                            "mac": mac,
                        }
                    else:
                        found_by_ip[ip]["mac"] = mac
    except Exception:
        pass

    proto = get_proto()
    tv_port = get_tv_port()
    return {
        "serverIp": server_ip,
        "port": 8128,
        "proto": proto,
        "tvBaseUrl": f"http://{server_ip}:{tv_port}/tv_v3.html",
        "wifiDevices": sorted(found_by_ip.values(), key=lambda x: (0 if "Smart TV" in x["kind"] else 1, x["ip"])),
    }


async def scan_network(_request):
    res = await asyncio.to_thread(_sync_scan_wifi)
    now = time.time()
    res["activeClients"] = [d for d in connected_devices.values() if (now - d["lastSeen"]) < 45]
    return JSONResponse(res)


async def download_ca(_request):
    ca_path = BASE_DIR / "BOLA8_Root_CA.crt"
    if not ca_path.exists():
        return JSONResponse({"ok": False, "error": "Certificado Root CA no generado"}, status_code=404)
    return FileResponse(
        path=str(ca_path),
        media_type="application/x-x509-ca-cert",
        filename="BOLA8_Root_CA.crt",
    )


async def download_apk(_request):
    apk_path = BASE_DIR / "Bola8TV_v3.apk"
    if not apk_path.exists():
        return JSONResponse({"ok": False, "error": "APK no compilada aún"}, status_code=404)
    return FileResponse(
        path=str(apk_path),
        media_type="application/vnd.android.package-archive",
        filename="Bola8TV_v3.apk",
    )


async def ws_endpoint(websocket: WebSocket):
    await websocket.accept()
    clients.add(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        clients.discard(websocket)
    except Exception:
        clients.discard(websocket)


async def root_redirect(_request):
    entry = os.environ.get("APP_ENTRY", "index_v3.html").lstrip("/")
    return RedirectResponse(url="/" + entry)


routes = [
    Route("/", root_redirect, methods=["GET"]),
    Route("/api/health", health, methods=["GET"]),
    Route("/api/state", get_state, methods=["GET"]),
    Route("/api/state", post_state, methods=["POST"]),
    Route("/api/devices/register", register_device, methods=["POST"]),
    Route("/api/devices", list_devices, methods=["GET"]),
    Route("/api/devices/assign", assign_tv_device, methods=["POST"]),
    Route("/api/network/scan", scan_network, methods=["GET"]),
    Route("/ca.crt", download_ca, methods=["GET"]),
    Route("/bola8_tv.apk", download_apk, methods=["GET"]),
    WebSocketRoute("/ws", ws_endpoint),
    Mount("/", app=StaticFiles(directory=str(BASE_DIR), html=True), name="static"),
]

class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        return response


app = Starlette(routes=routes)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


async def udp_discovery_beacon():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    while True:
        try:
            ip = get_local_ip()
            tv_port = get_tv_port()
            payload = json.dumps({
                "app": "BOLA8_PRO_V3",
                "ip": ip,
                "port": tv_port,
                "url": f"http://{ip}:{tv_port}/tv_v3.html",
            }).encode("utf-8")
            sock.sendto(payload, ("255.255.255.255", 8130))
        except Exception:
            pass
        await asyncio.sleep(2.0)


async def run_dual_servers(use_https: bool, cert_file: Path, key_file: Path):
    servers = [udp_discovery_beacon()]
    if use_https:
        cfg_https = uvicorn.Config(
            app,
            host="0.0.0.0",
            port=8128,
            log_level="warning",
            ssl_certfile=str(cert_file),
            ssl_keyfile=str(key_file),
            ssl_version=ssl.PROTOCOL_TLS_SERVER,
        )
        cfg_tv_http = uvicorn.Config(app, host="0.0.0.0", port=8129, log_level="warning")
        servers.append(uvicorn.Server(cfg_https).serve())
        servers.append(uvicorn.Server(cfg_tv_http).serve())
    else:
        cfg_http = uvicorn.Config(app, host="0.0.0.0", port=8128, log_level="warning")
        servers.append(uvicorn.Server(cfg_http).serve())
    await asyncio.gather(*servers)


if __name__ == "__main__":
    cloud_port = os.environ.get("PORT")
    if cloud_port:
        # Modo nube (Render.com / Railway / Koyeb): Render provee HTTPS externo en $PORT
        uvicorn.run(app, host="0.0.0.0", port=int(cloud_port), log_level="info")
    else:
        ip = get_local_ip()
        cert_file = BASE_DIR / "cert.pem"
        key_file = BASE_DIR / "key.pem"
        use_https = cert_file.exists() and key_file.exists()
        proto = "https" if use_https else "http"
        tv_port = 8129 if use_https else 8128
        print("====================================================")
        print(f"  BOLA 8 PRO v3.0 — Servidor Dual ({proto.upper()} + TV HTTP)")
        print(f"  PC Principal (Webcam): {proto}://localhost:8128/index_v3.html")
        print(f"  Tablets / PCs Wi-Fi:   {proto}://{ip}:8128/index_v3.html")
        print(f"  Smart TVs Wi-Fi (Sin SSL): http://{ip}:{tv_port}/tv_v3.html")
        if use_https:
            print(f"  Certificado Root CA:   https://{ip}:8128/ca.crt")
        print("====================================================")
        asyncio.run(run_dual_servers(use_https, cert_file, key_file))
