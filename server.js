/**
 * DepóControl — Backend ADMS para ZKTeco MB20-VL
 * Recibe datos del dispositivo vía ADMS (HTTP push)
 * y expone API REST para el frontend
 */

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3001;
const DB_FILE = path.join(__dirname, 'db.json');

// Servir el frontend (index.html) desde la misma carpeta
app.use(express.static(path.join(__dirname)));

// Aceptar HTTP sin redirigir a HTTPS (necesario para MB20-VL)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Railway pone esta cabecera cuando viene por HTTPS — la ignoramos para ADMS
app.use((req, res, next) => {
  req.isSecure = req.headers['x-forwarded-proto'] === 'https';
  next();
});

app.use(cors({ origin: '*' }));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.text({ type: '*/*' }));

// ─────────────────────────────────────────────
// Base de datos simple en JSON (reemplazar con
// PostgreSQL/MySQL en producción)
// ─────────────────────────────────────────────
function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    const inicial = { empleados: [], eventos: [], turnos: defaultTurnos() };
    fs.writeFileSync(DB_FILE, JSON.stringify(inicial, null, 2));
  }
  return JSON.parse(fs.readFileSync(DB_FILE));
}

function saveDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function defaultTurnos() {
  return [
    { id: 1, nombre: 'Mañana A', entrada: '06:00', salida: '14:00', tolerancia: 10, dias: [1,2,3,4,5] },
    { id: 2, nombre: 'Mañana B', entrada: '07:00', salida: '15:00', tolerancia: 10, dias: [1,2,3,4,5,6] },
    { id: 3, nombre: 'Tarde',    entrada: '14:00', salida: '22:00', tolerancia: 15, dias: [1,2,3,4,5] },
    { id: 4, nombre: 'Noche',    entrada: '22:00', salida: '06:00', tolerancia: 10, dias: [1,2,3,4,5,6,7] },
  ];
}

// ─────────────────────────────────────────────
// ADMS — Endpoint que usa el MB20-VL para push
// El dispositivo hace POST a: http://TU_SERVIDOR:3001/adms
// Configurar en el MB20-VL: Comm > ADMS > Server Address
// ─────────────────────────────────────────────
app.post('/adms', (req, res) => {
  try {
    // El MB20-VL envía los registros en texto plano con formato:
    // REQUST SN=XXXX&CMD=reg_event&Content=...
    const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    console.log('[ADMS] Recibido:', body);

    // Parsear parámetros del dispositivo
    const params = {};
    body.split('&').forEach(pair => {
      const [k, v] = pair.split('=');
      if (k && v) params[decodeURIComponent(k)] = decodeURIComponent(v);
    });

    // Evento de fichaje: CMD=reg_event
    if (params.CMD === 'reg_event' || params.table === 'ATTLOG') {
      const content = params.Content || params.content || body;
      // Formato ATTLOG: UserID  DateTime  Verify  AttState  WorkCode  Reserved
      const lines = content.trim().split('\n');
      const db = loadDB();

      lines.forEach(line => {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2) {
          const evento = {
            id: Date.now() + Math.random(),
            userId: parts[0],
            timestamp: parts[1] + (parts[2] && !parts[2].includes(':') ? '' : ' ' + (parts[2] || '')),
            tipo: parts[4] === '1' ? 'SALIDA' : 'ENTRADA', // 0=entrada, 1=salida
            metodo: mapMetodo(parts[3]),
            raw: line
          };

          // Buscar nombre del empleado
          const emp = db.empleados.find(e => e.zkId === parts[0]);
          evento.nombre = emp ? emp.nombre : `ID:${parts[0]}`;

          db.eventos.unshift(evento);
          // Mantener máximo 5000 eventos en memoria
          if (db.eventos.length > 5000) db.eventos = db.eventos.slice(0, 5000);
          saveDB(db);

          console.log(`[EVENTO] ${evento.nombre} — ${evento.tipo} — ${evento.timestamp}`);
        }
      });

      // Respuesta que espera el MB20-VL
      res.set('Content-Type', 'text/plain');
      res.send('OK');
    } else {
      // Heartbeat / info del dispositivo
      res.set('Content-Type', 'text/plain');
      res.send('OK');
    }
  } catch (err) {
    console.error('[ADMS] Error:', err);
    res.status(500).send('ERROR');
  }
});

// GET /adms — heartbeat inicial del dispositivo
app.get('/adms', (req, res) => {
  res.set('Content-Type', 'text/plain');
  res.send(`GET OPTION FROM: ${req.query.SN || 'MB20VL'}\nATTLOGStamp=0\nOPERLOGStamp=0\nATTPHOTOStamp=0\nErrorDelay=30\nDelay=10\nTransTimes=00:00;14:05\nTransInterval=1\nTransFlag=TransData AttLog OpLog AttPhoto EnrollUser ChgUser EnrollFP ChgFP UserPic\nTimeZone=0\nRealtime=1\nEncrypt=0\n`);
});

function mapMetodo(code) {
  const m = { '1': 'Huella', '2': 'Contraseña', '4': 'Tarjeta', '15': 'Rostro', '200': 'Móvil' };
  return m[code] || 'Rostro';
}

// ─────────────────────────────────────────────
// API REST — Empleados
// ─────────────────────────────────────────────
app.get('/api/empleados', (req, res) => {
  const db = loadDB();
  res.json(db.empleados);
});

app.post('/api/empleados', (req, res) => {
  const db = loadDB();
  const emp = { ...req.body, id: Date.now(), creado: new Date().toISOString() };
  db.empleados.push(emp);
  saveDB(db);
  res.json(emp);
});

app.put('/api/empleados/:id', (req, res) => {
  const db = loadDB();
  const idx = db.empleados.findIndex(e => String(e.id) === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'No encontrado' });
  db.empleados[idx] = { ...db.empleados[idx], ...req.body };
  saveDB(db);
  res.json(db.empleados[idx]);
});

app.delete('/api/empleados/:id', (req, res) => {
  const db = loadDB();
  db.empleados = db.empleados.filter(e => String(e.id) !== req.params.id);
  saveDB(db);
  res.json({ ok: true });
});

// ─────────────────────────────────────────────
// API REST — Eventos (fichajes)
// ─────────────────────────────────────────────
app.get('/api/eventos', (req, res) => {
  const db = loadDB();
  let eventos = db.eventos;

  // Filtros opcionales: ?desde=2025-05-01&hasta=2025-05-22&userId=001
  if (req.query.desde) eventos = eventos.filter(e => e.timestamp >= req.query.desde);
  if (req.query.hasta) eventos = eventos.filter(e => e.timestamp <= req.query.hasta + ' 23:59');
  if (req.query.userId) eventos = eventos.filter(e => e.userId === req.query.userId);
  if (req.query.limit) eventos = eventos.slice(0, parseInt(req.query.limit));

  res.json(eventos);
});

// Evento manual (para pruebas o correcciones)
app.post('/api/eventos', (req, res) => {
  const db = loadDB();
  const ev = { ...req.body, id: Date.now(), manual: true };
  db.eventos.unshift(ev);
  saveDB(db);
  res.json(ev);
});

// ─────────────────────────────────────────────
// API REST — Turnos
// ─────────────────────────────────────────────
app.get('/api/turnos', (req, res) => {
  const db = loadDB();
  res.json(db.turnos);
});

app.post('/api/turnos', (req, res) => {
  const db = loadDB();
  const t = { ...req.body, id: Date.now() };
  db.turnos.push(t);
  saveDB(db);
  res.json(t);
});

// ─────────────────────────────────────────────
// API REST — Reporte de asistencia
// ─────────────────────────────────────────────
app.get('/api/reporte', (req, res) => {
  const db = loadDB();
  const { desde, hasta } = req.query;
  const eventos = db.eventos.filter(e => {
    if (desde && e.timestamp < desde) return false;
    if (hasta && e.timestamp > hasta + ' 23:59') return false;
    return true;
  });

  const reporte = db.empleados.map(emp => {
    const evEmp = eventos.filter(e => e.userId === emp.zkId);
    const entradas = evEmp.filter(e => e.tipo === 'ENTRADA');
    const salidas  = evEmp.filter(e => e.tipo === 'SALIDA');
    return {
      empleado: emp.nombre,
      legajo: emp.legajo,
      turno: emp.turno,
      totalEntradas: entradas.length,
      totalSalidas: salidas.length,
      ultimaEntrada: entradas[0]?.timestamp || '—',
      ultimaSalida: salidas[0]?.timestamp || '—',
    };
  });

  res.json(reporte);
});

// ─────────────────────────────────────────────
// API REST — Estado actual (quién está adentro)
// ─────────────────────────────────────────────
app.get('/api/presentes', (req, res) => {
  const db = loadDB();
  const hoy = new Date().toISOString().slice(0, 10);
  const eventosHoy = db.eventos.filter(e => e.timestamp && e.timestamp.startsWith(hoy));

  // Para cada empleado, ver si su último evento del día fue ENTRADA
  const presentes = db.empleados.filter(emp => {
    const evEmp = eventosHoy.filter(e => e.userId === emp.zkId)
                            .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return evEmp.length > 0 && evEmp[0].tipo === 'ENTRADA';
  });

  res.json({ total: presentes.length, empleados: presentes });
});

// ─────────────────────────────────────────────
// Exportar CSV
// ─────────────────────────────────────────────
app.get('/api/exportar/csv', (req, res) => {
  const db = loadDB();
  const { desde, hasta } = req.query;
  const eventos = db.eventos.filter(e => {
    if (desde && e.timestamp < desde) return false;
    if (hasta && e.timestamp > hasta + ' 23:59') return false;
    return true;
  });

  const header = 'Nombre,UserID,Tipo,Timestamp,Metodo\n';
  const rows = eventos.map(e =>
    `"${e.nombre}","${e.userId}","${e.tipo}","${e.timestamp}","${e.metodo}"`
  ).join('\n');

  res.set('Content-Type', 'text/csv');
  res.set('Content-Disposition', 'attachment; filename="asistencia.csv"');
  res.send(header + rows);
});

// ─────────────────────────────────────────────
// Healthcheck
// ─────────────────────────────────────────────
app.get('/api/status', (req, res) => {
  const db = loadDB();
  res.json({
    status: 'ok',
    empleados: db.empleados.length,
    eventos: db.eventos.length,
    uptime: process.uptime()
  });
});

app.listen(PORT, () => {
  console.log(`\n✅ DepóControl corriendo en puerto ${PORT}`);
  console.log(`🌐 Frontend: http://localhost:${PORT}`);
  console.log(`📡 ADMS endpoint: http://localhost:${PORT}/adms`);
  console.log(`🔌 API: http://localhost:${PORT}/api/\n`);
});
