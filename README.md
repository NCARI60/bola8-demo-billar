# BOLA 8 PRO — Sistema Integral de Salón de Billar, POS, TVs y Auditoría CCTV

Aplicación web autónoma en HTML5/CSS3/JavaScript puro (sin dependencias externas ni necesidad de servidor obligatorio; funciona abriendo `index.html` directamente con `file://` o mediante servidor HTTP local).

---

## 1. Estructura Actual del Proyecto

```text
BOLA 8 - PROGRAMA BILLAR/
├── index.html      # Aplicación principal (Login, Dashboard, Mesas, Recepción, POS, Inventarios, Cámaras/Auditoría, Admin)
├── tv.html         # Pantalla independiente por televisor asignado a cada mesa (?mesa=t1, t2, ...)
├── styles.css      # Tema oscuro "Billiard Lounge Pro", diseño responsivo y estilos @media print
├── js/
│   ├── store.js    # Estado global, persistencia localStorage, tarifas, BroadcastChannel TV y CloudSync (Google Sheets)
│   ├── cameras.js  # Motor CCTV en <canvas> (simulador cenital, Webcam USB, URL IP/MJPEG, video local, detección movimiento, snapshots y clips .webm)
│   └── app.js      # Controlador principal, autenticación por roles/PIN, vistas, POS, arqueo, TVs y administración
└── README.md       # Este documento de descripción, avance y guía de continuidad
```

> **Nota técnica importante:** Todos los scripts se cargan con `<script src="...">` clásico (sin `type="module"`) para garantizar compatibilidad total al abrir `index.html` directamente desde el Explorador de Windows (`file://`).

---

## 2. Credenciales y Roles del Sistema

| Rol | Usuario | PIN | Alcance y Restricciones |
| :--- | :--- | :--- | :--- |
| **Administrador** | `admin` | `1234` | Control total: Panel general con métricas/gráficos, Mesas, TVs, Recepción, POS/Caja global, Inventario completo (con costos y Kardex), Cámaras & Auditoría CCTV, Configuración, Usuarios, Respaldo JSON y Sincronización Google Sheets. |
| **Cajero 1 / 2** | `cajero1` / `cajero2` | `1111` / `2222` | Acceso **restringido**: solo ve KPIs de su turno, Control de Mesas (sin botones de cámara auditoría), TVs de Mesas, Recepción (sin gasto acumulado de clientes), POS/Caja limitado únicamente a las transacciones de **su turno abierto** (sin exportar CSV global) e Inventario de consulta (sin columna `Costo`, sin Kardex, sin edición/mermas). No ve `Cámaras & Auditoría` ni `Administración`. |
| **Recepción** | `recepcion` | `3333` | Control de Mesas (apertura/pausa/TV, sin cobro de caja), Agenda de Reservas, Lista de Espera y Clientes frecuentes (sin métricas financieras). |

---

## 3. Avance Implementado (Estado Verificado)

### Módulos Completados y Probados
1. **Ingreso y Turnos de Cajero / Administrador** (`js/app.js`, `js/store.js`):
   - Login por usuario y PIN con accesos rápidos de demostración.
   - Apertura de turno de caja con fondo inicial, registro de ingresos/egresos manuales y **Corte / Arqueo de Caja (Reporte Z)** imprimible con cálculo de efectivo esperado vs contado y diferencia.
2. **Control de Mesas en Tiempo Real** (`js/app.js`, `js/store.js`):
   - 8 mesas configurables (Pool Bola 8, Bola 9, Carambola 3 Bandas y Snooker VIP) con estados: `available`, `occupied`, `paused`, `reserved`, `maintenance`.
   - Cronómetros en vivo (`hh:mm:ss`), reglas de cobro (`minute`, `quarter`, `half`, `hour`), recargo nocturno configurable, carga de consumos desde inventario, traslado de mesa y ticket imprimible.
3. **Televisor Asignado por Cada Mesa** (`tv.html`, `js/store.js`, `js/app.js`):
   - Cada mesa cuenta con `tvConfig` y botón **`📺 TV Mesa`** (y centro general **`📺 Televisores de Mesas`**) para abrir `tv.html?mesa=<id>` en ventana dedicada para arrastrar al monitor/TV HDMI de la mesa.
   - **Sincronización en tiempo real** entre `index.html` y `tv.html` vía `BroadcastChannel("bola8_tv_sync")` y evento `storage` de `localStorage`.
   - **4 distribuciones configurables**: `split-left` (Video Izq + Consumo Der), `split-right` (Consumo Izq + Video Der), `top-bottom` (Video Arriba + Barra Abajo) y `pip` (Video Completo + Tarjeta Flotante en esquina elegible).
   - **5 fuentes de video musical**: Visualizador Musical Lounge integrado, Archivos de video locales (playlist MP4/WebM continua), Enlace YouTube / Playlist, URL Stream MP4 directo y Capturadora HDMI / Entrada USB (`getUserMedia`).
4. **Recepción, Reservas, Lista de Espera y Clientes**:
   - Reservas con fecha, hora, mesa, anticipo y Check-In en 1 clic.
   - Cola de lista de espera con asignación automática a mesa disponible.
   - Directorio de clientes frecuentes con porcentaje de descuento de socio.
5. **Caja para Ventas (POS) e Inventarios**:
   - Punto de venta rápido para mostrador o cargo directo a una mesa abierta, con cálculo de cambio en efectivo, descuentos (con tope configurable para cajeros) e impresión térmica (`@media print`).
   - Control de inventario por SKU/categoría, alertas de stock mínimo, entradas/mermas y Kardex completo de movimientos (con columna de costo, Kardex y edición restringidos a Administrador).
6. **Control mediante Cámaras CCTV para Auditorías Específicas** (`js/cameras.js`, exclusivo de Administrador):
   - Mural CCTV en vivo (Mural completo, 2x2 y Enfoque 1x1) vinculado a cada mesa.
   - Soporta Simulador CCTV en `<canvas>`, Webcam USB real (`getUserMedia`), URL HTTP/MJPEG y video local.
   - Detección de movimiento en mesas marcadas como disponibles/pausadas (`CAMERA_ALERT`), botón de prueba **Simular Actividad Sin Cobro**, captura automática de evidencia con marca de agua en la **Bóveda de Evidencias**, grabación de clips `.webm` (`MediaRecorder`), bitácora filtrable por mesa/evento y reporte de auditoría imprimible.
7. **Sincronización Online / Offline con Google Sheets & Apps Script** (`CloudSync` en `js/store.js`):
   - Conexión configurable en **Administración** y desde el botón remoto en **Login** (`?sync=<URL>` también soportado).
   - Guardado local inmediato en `localStorage` + cola offline automática (`pendingSync`) que sincroniza al recuperar internet (`online` event).
   - El script `.gs` incluido en el modal **`📜 Ver Código Apps Script`** usa `CHUNK_SIZE = 40000` para dividir el JSON en múltiples filas de `ESTADO_JSON` (evitando el límite de 50,000 caracteres por celda), excluye las imágenes base64 pesadas de la nube (conservándolas localmente) y usa `getTargetSpreadsheet(sheetId)` para funcionar tanto en scripts vinculados a la hoja como en scripts independientes, creando además las pestañas legibles `MESAS_EN_VIVO`, `VENTAS_CAJA`, `INVENTARIO` y `AUDITORIA_CCTV`.

---

## 4. Cómo Abrir y Continuar en Otro Equipo con Antigravity

1. **Copiar la carpeta completa** `BOLA 8 - PROGRAMA BILLAR` al nuevo equipo.
2. **Abrir en Antigravity**: Seleccionar `File -> Open Folder...` y elegir la carpeta `BOLA 8 - PROGRAMA BILLAR`.
3. **Ejecución rápida**:
   - Uso directo: hacer doble clic en `index.html`.
   - Desarrollo/pruebas con navegador (recomendado para funciones como Webcam/Fullscreen/BroadcastChannel consistente): abrir una terminal en la carpeta y servir por HTTP local (por ejemplo `python -m http.server 8128`, `npx serve`, o extensión Live Server) y abrir `http://localhost:8128/`.
4. **Si usas Google Sheets en la nube**:
   - En el nuevo equipo, basta abrir `index.html`, pulsar **`☁️ Conectar Base de Datos Online (Google Sheets)`** en la pantalla de Login y pegar la URL `/exec` de tu Web App de Google Apps Script para descargar automáticamente toda la configuración, mesas, inventario, ventas y usuarios.

---

## 5. Próximos Pasos Sugeridos para Seguir Avanzando

- [ ] **Sincronización incremental o multi-caja**: Validar conflictos si dos cajas/equipos editan simultáneamente antes de subir a Google Sheets (actualmente el último `POST` reemplaza el estado completo).
- [ ] **Pedidos desde la TV o QR en mesa**: Permitir que el cliente vea la carta de bar/snacks en la TV o mediante código QR y envíe solicitudes de pedido a Caja/Barra.
- [ ] **Tarifas especiales y paquetes**: Promociones por horas (ej. 2x1, tarifa happy hour, torneos o ligas con marcador en la TV de la mesa).
- [ ] **Sonidos y notificaciones de alerta**: Aviso sonoro discreto cuando vence tiempo prepagado en una mesa, llega una reserva o se dispara una alerta CCTV.
- [ ] **Empaquetado opcional como App de Escritorio (Electron / Tauri / PWA)**: Si en el salón se desea acceso directo sin barra de navegador y control nativo de múltiples pantallas HDMI para los televisores.
