require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { google } = require('googleapis');
const XLSX = require('xlsx');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const uploadMemory = multer({ storage: multer.memoryStorage() });
const admin = require('firebase-admin');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3004;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-prod';

// ─── Middlewares ─────────────────────────────────────────────────────────────
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..')));
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// ─── Firebase Admin ───────────────────────────────────────────────────────────
function getFirebaseAdmin() {
  if (admin.apps.length) return admin;
  const serviceAccount = process.env.FIREBASE_ADMIN_JSON
    ? JSON.parse(process.env.FIREBASE_ADMIN_JSON)
    : require(path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './credentials/firebase-service-account.json'));
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  return admin;
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

function requireAuth(req, res, next) {
  const token = req.cookies?.token || req.headers?.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Não autenticado' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    // tokens com audience são do BIC Monitor (mesma chave) — não valem como sessão do system
    if (req.user.aud) throw new Error('token de outro serviço');
    next();
  } catch {
    res.clearCookie('token').status(401).json({ error: 'Sessão expirada' });
  }
}

// Aplica auth em todas as rotas /api exceto as públicas
app.use('/api', (req, res, next) => {
  if (['/login', '/logout', '/health', '/alertas/auto'].includes(req.path)) return next();
  requireAuth(req, res, next);
});

function isAdminEmail(email) {
  const admins = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase());
  return admins.includes(email.toLowerCase());
}

// POST /api/login — recebe Firebase ID token, verifica, cria sessão
app.post('/api/login', async (req, res) => {
  const { idToken } = req.body || {};
  if (!idToken) return res.status(400).json({ error: 'Token obrigatório' });
  try {
    const decoded = await getFirebaseAdmin().auth().verifyIdToken(idToken);
    const email = decoded.email;
    const name = decoded.name || email.split('@')[0];
    const isAdmin = isAdminEmail(email);
    const modules = decoded.modules ?? null; // null = full access
    const tenants = decoded.tenants ?? ['bic']; // default BIC para usuários existentes
    const token = jwt.sign({ email, name, isAdmin, modules, tenants }, JWT_SECRET, { expiresIn: '7d' });
    res
      .cookie('token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      })
      .json({ ok: true, name, isAdmin, modules, tenants });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(401).json({ error: 'Credenciais inválidas' });
  }
});

// POST /api/logout
app.post('/api/logout', (req, res) => {
  res.clearCookie('token').json({ ok: true });
});

// GET /api/me
app.get('/api/me', requireAuth, (req, res) => {
  res.json({ email: req.user.email, name: req.user.name, isAdmin: !!req.user.isAdmin, modules: req.user.modules ?? null, tenants: req.user.tenants ?? ['bic'] });
});

// PATCH /api/me — atualiza nome e/ou email do usuário autenticado
app.patch('/api/me', requireAuth, async (req, res) => {
  const { name, email } = req.body || {};
  try {
    const admin = getFirebaseAdmin();
    const user = await admin.auth().getUserByEmail(req.user.email);
    const updates = {};
    if (name  !== undefined) updates.displayName = name;
    if (email !== undefined && email !== req.user.email) updates.email = email;
    if (Object.keys(updates).length) await admin.auth().updateUser(user.uid, updates);
    const newEmail = email || req.user.email;
    const newName  = name  !== undefined ? name : req.user.name;
    const token = jwt.sign(
      { email: newEmail, name: newName, isAdmin: req.user.isAdmin, modules: req.user.modules ?? null, tenants: req.user.tenants ?? ['bic'] },
      JWT_SECRET, { expiresIn: '7d' }
    );
    res.cookie('token', token, {
      httpOnly: true, secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000,
    }).json({ ok: true, name: newName, email: newEmail });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// PATCH /api/me/password — atualiza senha verificando a atual
app.patch('/api/me/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Senhas obrigatórias' });
  if (newPassword.length < 6) return res.status(400).json({ error: 'Nova senha deve ter pelo menos 6 caracteres' });
  try {
    // Verifica senha atual via Firebase REST API
    const verifyRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${process.env.FIREBASE_API_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: req.user.email, password: currentPassword, returnSecureToken: false }) }
    );
    if (!verifyRes.ok) return res.status(401).json({ error: 'Senha atual incorreta' });
    const admin = getFirebaseAdmin();
    const user = await admin.auth().getUserByEmail(req.user.email);
    await admin.auth().updateUser(user.uid, { password: newPassword });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Admin — gestão de usuários Firebase ─────────────────────────────────────

function requireAdmin(req, res, next) {
  if (!req.user?.isAdmin) return res.status(403).json({ error: 'Acesso restrito a administradores' });
  next();
}

// ─── BIC Monitor (monitor/, roda nesta máquina na porta 3001) ────────────────
// Gera um token de entrada de 2 min, uso único, só para admin. O monitor valida com o mesmo
// JWT_SECRET (SYSTEM_JWT_SECRET no .env dele) e abre a sessão própria.
app.get('/api/monitor/sso', requireAuth, requireAdmin, (req, res) => {
  const base  = (process.env.MONITOR_URL || 'http://localhost:3001').replace(/\/$/, '');
  const token = jwt.sign(
    { email: req.user.email, name: req.user.name, isAdmin: true },
    JWT_SECRET,
    { audience: 'bic-monitor', expiresIn: '2m', jwtid: require('crypto').randomUUID() },
  );
  res.json({ base, token, url: `${base}/auth/sso?t=${encodeURIComponent(token)}` });
});

// GET /api/admin/users — lista todos os usuários Firebase Auth
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await getFirebaseAdmin().auth().listUsers(1000);
    const users = result.users.map(u => ({
      uid:        u.uid,
      email:      u.email,
      name:       u.displayName || '',
      disabled:   u.disabled,
      createdAt:  u.metadata.creationTime,
      lastLogin:  u.metadata.lastSignInTime || null,
      isAdmin:    isAdminEmail(u.email),
      modules:    u.customClaims?.modules ?? null,  // null = full access
      tenants:    u.customClaims?.tenants ?? ['bic'],
    }));
    res.json({ users });
  } catch (err) {
    console.error('admin/users error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/users — cria novo usuário
app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email e senha obrigatórios' });
  try {
    const user = await getFirebaseAdmin().auth().createUser({
      email,
      password,
      displayName: name || email.split('@')[0],
      emailVerified: true,
    });
    res.json({ ok: true, uid: user.uid });
  } catch (err) {
    const msg = err.code === 'auth/email-already-exists' ? 'E-mail já cadastrado' : err.message;
    res.status(400).json({ error: msg });
  }
});

// PATCH /api/admin/users/:uid — ativa/desativa usuário
app.patch('/api/admin/users/:uid', requireAuth, requireAdmin, async (req, res) => {
  const { disabled } = req.body || {};
  try {
    await getFirebaseAdmin().auth().updateUser(req.params.uid, { disabled: !!disabled });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/admin/users/:uid — remove usuário
app.delete('/api/admin/users/:uid', requireAuth, requireAdmin, async (req, res) => {
  try {
    await getFirebaseAdmin().auth().deleteUser(req.params.uid);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// PATCH /api/admin/users/:uid/modules — define módulos e/ou tenants permitidos via custom claims
app.patch('/api/admin/users/:uid/modules', requireAuth, requireAdmin, async (req, res) => {
  const { modules, tenants } = req.body || {};
  try {
    const user = await getFirebaseAdmin().auth().getUser(req.params.uid);
    const existing = user.customClaims || {};
    const newClaims = { ...existing };
    if ('modules' in req.body) newClaims.modules = Array.isArray(modules) ? modules : null;
    if ('tenants' in req.body) newClaims.tenants = Array.isArray(tenants) && tenants.length ? tenants : ['bic'];
    await getFirebaseAdmin().auth().setCustomUserClaims(req.params.uid, newClaims);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /login ou /login.html — serve login page com Firebase config injetada
function serveLogin(req, res) {
  const fs = require('fs');
  const loginPath = path.join(__dirname, '..', 'login.html');
  let html;
  try { html = fs.readFileSync(loginPath, 'utf8'); } catch { return res.status(404).send('login.html not found'); }
  const config = {
    apiKey:            process.env.FIREBASE_API_KEY            || '',
    authDomain:        process.env.FIREBASE_AUTH_DOMAIN        || '',
    projectId:         process.env.FIREBASE_PROJECT_ID         || '',
    storageBucket:     process.env.FIREBASE_STORAGE_BUCKET     || '',
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID|| '',
    appId:             process.env.FIREBASE_APP_ID             || '',
  };
  const script = `<script>window.__BIC_FIREBASE_CONFIG__ = ${JSON.stringify(config)}<\/script>`;
  html = html.replace('<!-- __FIREBASE_CONFIG_PLACEHOLDER__ -->', script);
  res.setHeader('Content-Type', 'text/html').send(html);
}

app.get('/login', serveLogin);
app.get('/login.html', serveLogin);

// ─── Google Drive auth ────────────────────────────────────────────────────────
function getDriveClient(readOnly = true) {
  const scopes = readOnly
    ? ['https://www.googleapis.com/auth/drive.readonly']
    : ['https://www.googleapis.com/auth/drive'];

  // Suporta service account via env var (Vercel) ou arquivo (local)
  const authConfig = process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    ? { credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON), scopes }
    : { keyFile: path.resolve(process.env.GOOGLE_SERVICE_ACCOUNT_PATH), scopes };

  const auth = new google.auth.GoogleAuth(authConfig);
  return google.drive({ version: 'v3', auth });
}

// ─── Tenant folder IDs ────────────────────────────────────────────────────────
function getTenantFolders(tenant) {
  if (tenant === 'mdias') {
    return {
      comparativo: process.env.MDIAS_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.MDIAS_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.MDIAS_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'marilan') {
    return {
      comparativo: process.env.MARILAN_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.MARILAN_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.MARILAN_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'asa') {
    return {
      comparativo: process.env.ASA_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.ASA_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.ASA_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'bombril') {
    return {
      comparativo: process.env.BOMBRIL_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.BOMBRIL_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.BOMBRIL_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'cicopal') {
    return {
      comparativo: process.env.CICOPAL_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.CICOPAL_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.CICOPAL_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'unilever') {
    return {
      comparativo: process.env.UNILEVER_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.UNILEVER_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.UNILEVER_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'fini') {
    return {
      comparativo: process.env.FINI_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.FINI_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.FINI_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'fruki') {
    return {
      comparativo: process.env.FRUKI_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.FRUKI_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.FRUKI_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'gallo') {
    return {
      comparativo: process.env.GALLO_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.GALLO_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.GALLO_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'gtex') {
    return {
      comparativo: process.env.GTEX_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.GTEX_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.GTEX_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'mdiassaud') {
    return {
      comparativo: process.env.MDIASSAUD_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.MDIASSAUD_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.MDIASSAUD_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'kibon') {
    return {
      comparativo: process.env.KIBON_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.KIBON_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.KIBON_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  if (tenant === 'peccin') {
    return {
      comparativo: process.env.PECCIN_GOOGLE_DRIVE_COMPARATIVO_FOLDER_ID,
      batalha:     process.env.PECCIN_GOOGLE_DRIVE_BATALHA_FOLDER_ID,
      historico:   process.env.PECCIN_GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
    };
  }
  return {
    comparativo: process.env.GOOGLE_DRIVE_FOLDER_ID,
    batalha:     process.env.GOOGLE_DRIVE_BATALHA_FOLDER_ID,
    historico:   process.env.GOOGLE_DRIVE_HISTORICO_FOLDER_ID,
  };
}

// ─── Normalização de colunas ──────────────────────────────────────────────────
const COL_MAP = {
  holding: ['holding', 'HOLDING', 'Holding'],
  customer: ['customer', 'partner_name', 'PARTNER_NAME', 'PartnerName', 'partner name', 'distribuidor'],
  anoMes: ['anomes', 'ANOMES', 'AnoMes', 'ano_mes', 'ANO_MES', 'anoMes'],
  vendaValor: ['venda_valor', 'VENDA_VALOR', 'venda_valor_bruto', 'VENDA_VALOR_BRUTO', 'VendaValor', 'valor', 'Valor', 'VALOR'],
  cnpj: ['cnpj_customer', 'CNPJ_CUSTOMER', 'cnpj', 'CNPJ', 'Cnpj'],
};

function normalizeRow(rawRow) {
  const row = {};
  // normaliza chaves para lowercase sem espaços
  const keys = Object.keys(rawRow);

  for (const [field, aliases] of Object.entries(COL_MAP)) {
    const found = keys.find(k =>
      aliases.some(a => a.toLowerCase() === k.toLowerCase().trim())
    );
    row[field] = found !== undefined ? rawRow[found] : null;
  }
  return row;
}

// ─── Extrai data do nome do arquivo ──────────────────────────────────────────
function extractDateFromName(name) {
  // Suporta relatorio_DD-MM-YYYY.xlsx ou qualquer sufixo com DD-MM-YYYY
  const match = name.match(/(\d{2})-(\d{2})-(\d{4})/);
  if (!match) return null;
  const [, d, m, y] = match;
  // Retorna objeto com campos já formatados — evita problemas de timezone
  return { iso: `${y}-${m}-${d}`, formatted: `${d}/${m}/${y}` };
}

// ─── Endpoints ────────────────────────────────────────────────────────────────

// GET /api/health
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

// GET /api/arquivos — lista arquivos Excel ordenados por data (mais recente primeiro)
app.get('/api/arquivos', async (req, res) => {
  try {
    const drive = getDriveClient();
    const folderId = getTenantFolders(req.query.tenant || 'bic').comparativo;

    const response = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id, name, createdTime, modifiedTime)',
      orderBy: 'createdTime desc',
      pageSize: 1000,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });

    const files = (response.data.files || [])
      .map(f => {
        const date = extractDateFromName(f.name);
        return {
          id: f.id,
          name: f.name,
          date: date ? date.iso : null,
          dateFormatted: date ? date.formatted : 'Data desconhecida',
        };
      })
      .filter(f => f.date !== null && !/historico/i.test(f.name))
      .sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json(files);
  } catch (err) {
    console.error('Erro ao listar arquivos:', err.message);
    res.status(500).json({ error: 'Erro ao listar arquivos do Drive', detail: err.message });
  }
});

// GET /api/arquivo?fileId= — baixa e parseia um arquivo Excel
app.get('/api/arquivo', async (req, res) => {
  const { fileId } = req.query;
  if (!fileId) return res.status(400).json({ error: 'fileId é obrigatório' });

  try {
    const drive = getDriveClient();

    // Baixa o arquivo como stream e coleta em buffer
    const response = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );

    const workbook = XLSX.read(response.data, { type: 'array' });
    const sheetName = workbook.SheetNames[0];
    const rawData = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null });

    const noHolding = ['mdias', 'marilan', 'asa', 'bombril', 'cicopal', 'fini', 'fruki', 'gallo', 'gtex', 'mdiassaud', 'kibon', 'unilever', 'peccin'].includes(req.query.tenant || 'bic');
    const rows = rawData
      .map(normalizeRow)
      .filter(r => noHolding ? (r.customer && r.vendaValor !== null) : (r.holding && r.vendaValor !== null));

    res.json(rows);
  } catch (err) {
    console.error('Erro ao baixar arquivo:', err.message);
    res.status(500).json({ error: 'Erro ao baixar/parsear arquivo', detail: err.message });
  }
});

// ─── Inatividade: lista snapshots ─────────────────────────────────────────────
// GET /api/inatividade-arquivos — lista arquivos inatividade_DD-MM-YYYY.xlsx
app.get('/api/inatividade-arquivos', async (req, res) => {
  try {
    const drive = getDriveClient();
    const folderId = process.env.GOOGLE_DRIVE_INATIV_FOLDER_ID;
    if (!folderId) return res.status(500).json({ error: 'GOOGLE_DRIVE_INATIV_FOLDER_ID não configurado' });

    const response = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id, name, createdTime)',
      orderBy: 'createdTime desc',
      pageSize: 365,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });

    const files = (response.data.files || [])
      .map(f => {
        const date = extractDateFromName(f.name);
        return { id: f.id, name: f.name, date: date ? date.iso : null, dateFormatted: date ? date.formatted : null };
      })
      .filter(f => f.date !== null)
      .sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json(files);
  } catch (err) {
    console.error('Erro ao listar inatividade:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inatividade-historico?limit=N — agrega N snapshots mais recentes em um único payload
// Retorna: { snapshots: [{date, dateFormatted, fileId, rows:[{partner,cnpj,data,iso,diaNum,diaSemana}]}] }
app.get('/api/inatividade-historico', async (req, res) => {
  try {
    const drive = getDriveClient();
    const folderId = process.env.GOOGLE_DRIVE_INATIV_FOLDER_ID;
    if (!folderId) return res.status(500).json({ error: 'GOOGLE_DRIVE_INATIV_FOLDER_ID não configurado' });

    const limit = Math.min(parseInt(req.query.limit) || 90, 365);

    // 1. Lista arquivos
    const listResp = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id, name, createdTime)',
      orderBy: 'createdTime desc',
      pageSize: 365,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });

    const files = (listResp.data.files || [])
      .map(f => {
        const date = extractDateFromName(f.name);
        return { id: f.id, name: f.name, date: date ? date.iso : null, dateFormatted: date ? date.formatted : null };
      })
      .filter(f => f.date !== null)
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, limit);

    if (!files.length) return res.json({ snapshots: [] });

    // 2. Baixa cada arquivo em paralelo (máximo 10 simultâneos para não saturar)
    const BATCH = 10;
    const snapshots = [];

    for (let i = 0; i < files.length; i += BATCH) {
      const batch = files.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(async f => {
        try {
          const fileResp = await drive.files.get(
            { fileId: f.id, alt: 'media', supportsAllDrives: true },
            { responseType: 'arraybuffer' }
          );
          const wb = XLSX.read(fileResp.data, { type: 'array' });

          // Aba "Detalhe" contém as linhas brutas
          const sheetName = wb.SheetNames.find(n => n.toLowerCase() === 'detalhe') || wb.SheetNames[0];
          const raw = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: null });

          const rows = raw.map(r => ({
            partner:    String(r['PARTNER_NAME'] || r['partner_name'] || r['Partner_Name'] || '').trim(),
            cnpj:       String(r['CNPJ']         || r['cnpj']         || '').trim(),
            data:       String(r['DATA (DD/MM/YYYY)'] || r['DATA']    || r['data']        || '').trim(),
            iso:        String(r['ISO (YYYY-MM-DD)']  || r['ISO']     || r['iso']         || '').trim(),
            diaNum:     Number(r['DIA_NUM (0-6 JS)']  || r['DIA_NUM'] || r['diaNum']      || 0),
            diaSemana:  String(r['DIA_SEMANA']         || r['diaSemana'] || '').trim(),
          })).filter(r => r.partner && r.iso);

          return { date: f.date, dateFormatted: f.dateFormatted, fileId: f.id, rows };
        } catch (e) {
          console.error(`Erro ao processar ${f.name}:`, e.message);
          return null;
        }
      }));
      snapshots.push(...results.filter(Boolean));
    }

    // Ordena cronologicamente (mais antigo primeiro — bom para série temporal)
    snapshots.sort((a, b) => new Date(a.date) - new Date(b.date));

    res.json({ snapshots });
  } catch (err) {
    console.error('Erro ao agregar histórico de inatividade:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Distribuidores: helper ClickUp fetch ────────────────────────────────────
async function fetchDistribuidoresFromClickUp() {
  const token  = process.env.CLICKUP_TOKEN;
  const listId = process.env.CLICKUP_BIC_LIST_ID;
  if (!token)  throw new Error('CLICKUP_TOKEN não configurado no .env');
  if (!listId) throw new Error('CLICKUP_BIC_LIST_ID não configurado no .env');

  const headers = { Authorization: token, 'Content-Type': 'application/json' };

  // 1. Busca todas as tasks (paginado, máx 100 por página)
  let allTasks = [];
  let page = 0;
  while (true) {
    const url = `https://api.clickup.com/api/v2/list/${listId}/task?include_closed=true&subtasks=false&page=${page}`;
    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`ClickUp API erro ${resp.status}: ${txt}`);
    }
    const data = await resp.json();
    const tasks = data.tasks || [];
    allTasks = allTasks.concat(tasks);
    if (!data.last_page && tasks.length === 100) { page++; } else { break; }
  }

  // 2. Helper custom fields
  function cfVal(task, name) {
    const f = (task.custom_fields || []).find(f => f.name === name);
    if (!f || f.value === undefined || f.value === null || f.value === '') return null;
    if (f.type === 'drop_down' && f.type_config?.options) {
      const opt = f.type_config.options.find(o => o.orderindex === f.value || String(o.orderindex) === String(f.value));
      return opt ? { label: opt.name, color: opt.color } : null;
    }
    if (f.type === 'date' && f.value) {
      return new Date(parseInt(f.value)).toLocaleDateString('pt-BR');
    }
    if (f.type === 'currency') return f.value;
    return f.value;
  }

  // 3. Comentários em paralelo (batch de 15)
  const BATCH = 15;
  const commentMap = {};
  for (let i = 0; i < allTasks.length; i += BATCH) {
    const batch = allTasks.slice(i, i + BATCH);
    await Promise.all(batch.map(async task => {
      try {
        const r = await fetch(`https://api.clickup.com/api/v2/task/${task.id}/comment`, { headers });
        if (!r.ok) { commentMap[task.id] = []; return; }
        const d = await r.json();
        commentMap[task.id] = (d.comments || []).sort((a, b) => parseInt(b.date || 0) - parseInt(a.date || 0)).slice(0, 3).reverse().map(c => ({
          text: (c.comment || []).map(p => p.text || '').join('').trim(),
          author: c.user?.username || '',
          date: c.date ? new Date(parseInt(c.date)).toLocaleDateString('pt-BR') : '',
        })).filter(c => c.text);
      } catch { commentMap[task.id] = []; }
    }));
  }

  // 4. Monta payload
  const distribuidores = allTasks.map(t => ({
    id:           t.id,
    name:         t.name,
    status:       t.status?.status || '',
    statusColor:  t.status?.color || '#ccc',
    priority:     t.priority?.priority || null,
    priorityColor: t.priority?.color || null,
    url:          t.url,
    assignees:    (t.assignees || []).map(a => ({ name: a.username, initials: a.initials || a.username?.slice(0,2).toUpperCase(), color: a.color })),
    tags:         (t.tags || []).map(tg => tg.name),
    dueDate:      t.due_date ? new Date(parseInt(t.due_date)).toLocaleDateString('pt-BR') : null,
    dateCreated:  t.date_created ? new Date(parseInt(t.date_created)).toLocaleDateString('pt-BR') : null,
    dateUpdated:  t.date_updated ? new Date(parseInt(t.date_updated)).toLocaleDateString('pt-BR') : null,
    cnpj:         cfVal(t, 'CNPJ'),
    erp:          cfVal(t, 'ERP'),
    db:           cfVal(t, 'Banco de Dados'),
    modoIntegracao: cfVal(t, 'Modo de Integração'),
    faseIntegracao: cfVal(t, 'Fase de Integração'),
    tipodemanda:  cfVal(t, 'Tipo de Demanda'),
    acordo:       cfVal(t, 'Acordo Comercial'),
    liderProjeto: cfVal(t, 'Líder de Projeto'),
    ambiente:     cfVal(t, 'Ambiente'),
    regional:     cfVal(t, 'Regionais'),
    categoria:    cfVal(t, 'Categoria da Conexão pelo Cliente'),
    telefone:     cfVal(t, 'Telefone'),
    email:        cfVal(t, 'Email'),
    linkProjeto:  cfVal(t, 'Link do projeto'),
    layoutPaliativo: cfVal(t, 'Layout Paliativo'),
    dataCancelamento: cfVal(t, 'Data de Cancelamento'),
    dataDescontinuacao: cfVal(t, 'Data de Descontinuação'),
    dataConclusaoPaliativo: cfVal(t, 'Data Conclusão Paliativo'),
    dataInicioMtrix: cfVal(t, 'Data Início Mtrix'),
    dataConclusaoSellers: cfVal(t, 'Data Conclusão Sellers'),
    dataInicioSellers: cfVal(t, 'Data Início Sellers'),
    valorConexao: cfVal(t, 'Valor ($) por Conexão'),
    tipoBloqueio: cfVal(t, 'Tipo de Bloqueio'),
    description:  (t.text_content || '').trim(),
    comments:     commentMap[t.id] || [],
  }));

  distribuidores.sort((a, b) => {
    const na = parseInt(a.name.match(/^(\d+)/)?.[1] || '9999');
    const nb = parseInt(b.name.match(/^(\d+)/)?.[1] || '9999');
    return na - nb;
  });

  return distribuidores;
}

// GET /api/distribuidores — lê cache JSON do Drive (rápido)
app.get('/api/distribuidores', async (req, res) => {
  const folderId = process.env.GOOGLE_DRIVE_DIST_FOLDER_ID;
  if (!folderId) return res.status(500).json({ error: 'GOOGLE_DRIVE_DIST_FOLDER_ID não configurado no .env' });

  try {
    const drive = getDriveClient(true);

    // Busca o arquivo JSON mais recente na pasta de cache
    const listResp = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/json' and trashed=false`,
      fields: 'files(id, name, modifiedTime)',
      orderBy: 'modifiedTime desc',
      pageSize: 5,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });

    const files = listResp.data.files || [];
    if (!files.length) {
      return res.status(404).json({ error: 'Nenhum cache encontrado. Use o botão "Forçar Atualização" para gerar.', noCache: true });
    }

    const latest = files[0];
    const fileResp = await drive.files.get(
      { fileId: latest.id, alt: 'media', supportsAllDrives: true },
      { responseType: 'text' }
    );

    const payload = JSON.parse(fileResp.data);
    res.json({ ...payload, cachedAt: latest.modifiedTime, fromCache: true });
  } catch (err) {
    console.error('Erro ao ler cache distribuidores:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/distribuidores-atualizar — busca do ClickUp e salva JSON no Drive
app.post('/api/distribuidores-atualizar', async (req, res) => {
  const folderId = process.env.GOOGLE_DRIVE_DIST_FOLDER_ID;
  if (!folderId) return res.status(500).json({ error: 'GOOGLE_DRIVE_DIST_FOLDER_ID não configurado no .env' });

  // SSE: envia progresso ao cliente
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  function progress(pct, msg) {
    res.write(`data: ${JSON.stringify({ pct, msg })}\n\n`);
  }

  try {
    progress(5, 'Conectando ao ClickUp…');
    const token  = process.env.CLICKUP_TOKEN;
    const listId = process.env.CLICKUP_BIC_LIST_ID;
    if (!token || !listId) throw new Error('CLICKUP_TOKEN ou CLICKUP_BIC_LIST_ID não configurados');

    const headers = { Authorization: token, 'Content-Type': 'application/json' };

    // Passo 1: busca tasks
    progress(10, 'Buscando lista de distribuidores…');
    let allTasks = [];
    let page = 0;
    while (true) {
      const url = `https://api.clickup.com/api/v2/list/${listId}/task?include_closed=true&subtasks=false&page=${page}`;
      const resp = await fetch(url, { headers });
      if (!resp.ok) { const t = await resp.text(); throw new Error(`ClickUp ${resp.status}: ${t}`); }
      const data = await resp.json();
      allTasks = allTasks.concat(data.tasks || []);
      if (!data.last_page && (data.tasks || []).length === 100) { page++; } else { break; }
    }
    progress(30, `${allTasks.length} distribuidores encontrados. Buscando detalhes…`);

    // Helper custom fields
    function cfVal(task, name) {
      const f = (task.custom_fields || []).find(f => f.name === name);
      if (!f || f.value === undefined || f.value === null || f.value === '') return null;
      if (f.type === 'drop_down' && f.type_config?.options) {
        const opt = f.type_config.options.find(o => o.orderindex === f.value || String(o.orderindex) === String(f.value));
        return opt ? { label: opt.name, color: opt.color } : null;
      }
      if (f.type === 'date' && f.value) return new Date(parseInt(f.value)).toLocaleDateString('pt-BR');
      if (f.type === 'currency') return f.value;
      return f.value;
    }

    // Passo 2: comentários em batches com progresso
    const BATCH = 15;
    const commentMap = {};
    for (let i = 0; i < allTasks.length; i += BATCH) {
      const batch = allTasks.slice(i, i + BATCH);
      await Promise.all(batch.map(async task => {
        try {
          const r = await fetch(`https://api.clickup.com/api/v2/task/${task.id}/comment`, { headers });
          if (!r.ok) { commentMap[task.id] = []; return; }
          const d = await r.json();
          commentMap[task.id] = (d.comments || []).sort((a, b) => parseInt(b.date || 0) - parseInt(a.date || 0)).slice(0, 3).reverse().map(c => ({
            text: (c.comment || []).map(p => p.text || '').join('').trim(),
            author: c.user?.username || '',
            date: c.date ? new Date(parseInt(c.date)).toLocaleDateString('pt-BR') : '',
          })).filter(c => c.text);
        } catch { commentMap[task.id] = []; }
      }));
      const pct = 30 + Math.round(((i + batch.length) / allTasks.length) * 50);
      progress(pct, `Comentários: ${Math.min(i + BATCH, allTasks.length)}/${allTasks.length}…`);
    }

    // Passo 3: monta payload
    progress(82, 'Montando dados…');
    const distribuidores = allTasks.map(t => ({
      id: t.id, name: t.name,
      status: t.status?.status || '', statusColor: t.status?.color || '#ccc',
      priority: t.priority?.priority || null, priorityColor: t.priority?.color || null,
      url: t.url,
      assignees: (t.assignees || []).map(a => ({ name: a.username, initials: a.initials || a.username?.slice(0,2).toUpperCase(), color: a.color })),
      tags: (t.tags || []).map(tg => tg.name),
      dueDate: t.due_date ? new Date(parseInt(t.due_date)).toLocaleDateString('pt-BR') : null,
      dateCreated: t.date_created ? new Date(parseInt(t.date_created)).toLocaleDateString('pt-BR') : null,
      dateUpdated: t.date_updated ? new Date(parseInt(t.date_updated)).toLocaleDateString('pt-BR') : null,
      cnpj: cfVal(t, 'CNPJ'), erp: cfVal(t, 'ERP'), db: cfVal(t, 'Banco de Dados'),
      modoIntegracao: cfVal(t, 'Modo de Integração'), faseIntegracao: cfVal(t, 'Fase de Integração'),
      tipodemanda: cfVal(t, 'Tipo de Demanda'), acordo: cfVal(t, 'Acordo Comercial'),
      liderProjeto: cfVal(t, 'Líder de Projeto'), ambiente: cfVal(t, 'Ambiente'),
      regional: cfVal(t, 'Regionais'), categoria: cfVal(t, 'Categoria da Conexão pelo Cliente'),
      telefone: cfVal(t, 'Telefone'), email: cfVal(t, 'Email'), linkProjeto: cfVal(t, 'Link do projeto'),
      layoutPaliativo: cfVal(t, 'Layout Paliativo'), dataCancelamento: cfVal(t, 'Data de Cancelamento'),
      dataDescontinuacao: cfVal(t, 'Data de Descontinuação'), dataConclusaoPaliativo: cfVal(t, 'Data Conclusão Paliativo'),
      dataInicioMtrix: cfVal(t, 'Data Início Mtrix'), dataConclusaoSellers: cfVal(t, 'Data Conclusão Sellers'),
      dataInicioSellers: cfVal(t, 'Data Início Sellers'), valorConexao: cfVal(t, 'Valor ($) por Conexão'),
      tipoBloqueio: cfVal(t, 'Tipo de Bloqueio'), description: (t.text_content || '').trim(),
      comments: commentMap[t.id] || [],
    }));
    distribuidores.sort((a, b) => {
      const na = parseInt(a.name.match(/^(\d+)/)?.[1] || '9999');
      const nb = parseInt(b.name.match(/^(\d+)/)?.[1] || '9999');
      return na - nb;
    });

    // Passo 4: salva no Drive
    progress(88, 'Salvando cache no Drive…');
    const drive = getDriveClient(false);
    const now = new Date();
    const fileName = `distribuidores_cache_${now.toISOString().slice(0,10)}.json`;
    const jsonContent = JSON.stringify({ distribuidores, total: distribuidores.length, generatedAt: now.toISOString() });

    // Remove arquivos antigos da pasta
    const oldList = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/json' and trashed=false`,
      fields: 'files(id)',
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    await Promise.all((oldList.data.files || []).map(f =>
      drive.files.delete({ fileId: f.id, supportsAllDrives: true }).catch(() => {})
    ));

    // Upload novo arquivo
    const { Readable } = require('stream');
    await drive.files.create({
      requestBody: {
        name: fileName,
        parents: [folderId],
        mimeType: 'application/json',
      },
      media: {
        mimeType: 'application/json',
        body: Readable.from([jsonContent]),
      },
      supportsAllDrives: true,
    });

    progress(100, `Concluído! ${distribuidores.length} distribuidores atualizados.`);
    res.write(`data: ${JSON.stringify({ done: true, distribuidores, total: distribuidores.length })}\n\n`);
    res.end();
  } catch (err) {
    console.error('Erro ao atualizar distribuidores:', err.message);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.end();
  }
});

// ─── Paliativos MTrix ────────────────────────────────────────────────────────
// GET /api/paliativos — exporta o Google Doc como texto e parseia holdings
// GET /api/paliativos?debug=1 — retorna o texto bruto do doc para diagnóstico
app.get('/api/paliativos', async (req, res) => {
  const docId = process.env.GOOGLE_DRIVE_PALIATIVO_DOC_ID;
  if (!docId) return res.status(500).json({ error: 'GOOGLE_DRIVE_PALIATIVO_DOC_ID não configurado' });

  try {
    const drive = getDriveClient(true);

    // Força busca sem cache adicionando um cabeçalho de controle
    const exportResp = await drive.files.export(
      { fileId: docId, mimeType: 'text/plain' },
      { responseType: 'text' }
    );
    const raw = exportResp.data;

    // Modo debug: retorna texto bruto para diagnóstico
    if (req.query.debug === '1') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.send(raw);
    }

    // ── Parser ─────────────────────────────────────────────────────────────

    // Normaliza texto: remove caracteres de controle mantendo \n
    const normalize = s => s.replace(/\r/g, '').replace(/[^\S\n]+/g, ' ').trim();

    // Extrai "Atualizado em: DD/MM/YYYY" — aceita com ou sem dois-pontos e variações de espaço
    const atualizadoMatch = raw.match(/Atualizado\s+em[:\s]\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
    const atualizadoEm = atualizadoMatch ? atualizadoMatch[1] : null;

    // Separa por linha de underscores OU traços (5+ caracteres)
    const sections = raw.split(/^[_\-]{5,}\s*$/m);

    const holdings = [];

    // Helper: encontra índice de linha que contenha o label (case-insensitive, ignora pontuação)
    function findLabel(lines, label) {
      const norm = label.toLowerCase().replace(/[^a-záàãâéêíóôõúç\s]/gi, '').trim();
      return lines.findIndex(l => {
        const lNorm = l.toLowerCase().replace(/[^a-záàãâéêíóôõúç\s]/gi, '').trim();
        return lNorm === norm || l.toLowerCase().startsWith(label.toLowerCase());
      });
    }

    // Helper: pega valor — linha seguinte ao label OU inline "Label: valor"
    function fieldAfter(lines, label) {
      const idx = findLabel(lines, label);
      if (idx === -1) return null;
      // Verifica se o valor está na mesma linha "Label: Valor"
      const colonMatch = lines[idx].match(/^[^:]+:\s*(.+)/);
      if (colonMatch) return colonMatch[1].trim();
      // Caso contrário, pega a próxima linha não-vazia
      for (let i = idx + 1; i < lines.length; i++) {
        if (lines[i]) return lines[i];
      }
      return null;
    }

    for (const sec of sections) {
      const lines = sec.split('\n').map(l => normalize(l)).filter(Boolean);

      const respIdx = findLabel(lines, 'Responsável');
      const obsIdx  = findLabel(lines, 'Obs');
      if (respIdx === -1 || obsIdx === -1) continue;

      // Nome da holding: última linha antes de "Responsável" que não é cabeçalho
      let nome = '';
      for (let i = respIdx - 1; i >= 0; i--) {
        const l = lines[i];
        if (!l || /report de convers/i.test(l)) continue;
        nome = l;
        break;
      }
      if (!nome) continue;

      const responsavel = fieldAfter(lines, 'Responsável');
      const previsao    = fieldAfter(lines, 'Previsão');
      const customers   = fieldAfter(lines, 'Customers');
      const status      = fieldAfter(lines, 'Status Atual');

      // Ações: tudo depois de "Obs. / Ações", cada entrada começa com DD/MM/YYYY
      const acaoLines = lines.slice(obsIdx + 1);
      const acoes = [];
      let currentAcao = null;

      for (const line of acaoLines) {
        const dateMatch = line.match(/^(\d{1,2}\/\d{1,2}\/\d{4})\s*[–\-]\s*(.*)/);
        if (dateMatch) {
          if (currentAcao) acoes.push(currentAcao);
          currentAcao = { data: dateMatch[1], texto: dateMatch[2].trim() };
        } else if (currentAcao) {
          currentAcao.texto += ' ' + line;
        }
      }
      if (currentAcao) acoes.push(currentAcao);

      holdings.push({ nome, responsavel, previsao, customers, status, acoes });
    }

    // Remove duplicatas pelo nome (o doc tem tabela-resumo + seções individuais)
    const seen = new Set();
    const unique = holdings.filter(h => {
      if (seen.has(h.nome)) return false;
      seen.add(h.nome);
      return true;
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({ atualizadoEm, holdings: unique, total: unique.length });
  } catch (err) {
    console.error('Erro ao buscar paliativos:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── De-Para ──────────────────────────────────────────────────────────────────

// GET /api/depara-arquivos — lista XLSXs na pasta De-Para (mais recente primeiro)
app.get('/api/depara-arquivos', async (req, res) => {
  const folderId = process.env.GOOGLE_DRIVE_DEPARA_FOLDER_ID;
  if (!folderId) return res.status(500).json({ error: 'GOOGLE_DRIVE_DEPARA_FOLDER_ID não configurado' });
  try {
    const drive = getDriveClient(true);
    const listResp = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id, name, createdTime, modifiedTime)',
      orderBy: 'createdTime desc',
      pageSize: 50,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    res.json(listResp.data.files || []);
  } catch (err) {
    console.error('Erro ao listar De-Para:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/depara-arquivo?fileId= — baixa e parseia um XLSX de De-Para
app.get('/api/depara-arquivo', async (req, res) => {
  const { fileId } = req.query;
  if (!fileId) return res.status(400).json({ error: 'fileId é obrigatório' });
  try {
    const drive = getDriveClient(true);
    const fileResp = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );
    const workbook = XLSX.read(fileResp.data, { type: 'array' });
    const sheetName = workbook.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null });
    res.json({ rows, sheetName });
  } catch (err) {
    console.error('Erro ao baixar De-Para:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/depara-download?fileId= — retorna o arquivo original como download
app.get('/api/depara-download', async (req, res) => {
  const { fileId } = req.query;
  if (!fileId) return res.status(400).json({ error: 'fileId é obrigatório' });
  try {
    const drive = getDriveClient(true);
    // Pega metadados do arquivo
    const meta = await drive.files.get({ fileId, fields: 'name', supportsAllDrives: true });
    const fileName = meta.data.name;

    const fileResp = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );

    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(Buffer.from(fileResp.data));
  } catch (err) {
    console.error('Erro ao baixar arquivo De-Para:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/depara-upload — recebe XLSX preenchido e salva no Drive com data/hora
app.post('/api/depara-upload', express.raw({ type: '*/*', limit: '20mb' }), async (req, res) => {
  const folderId = process.env.GOOGLE_DRIVE_DEPARA_UPLOAD_FOLDER_ID;
  if (!folderId) return res.status(500).json({ error: 'GOOGLE_DRIVE_DEPARA_UPLOAD_FOLDER_ID não configurado' });

  const originalName = req.headers['x-file-name'] || 'depara_preenchido.xlsx';
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const timestamp = `${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const ext = originalName.includes('.') ? '.' + originalName.split('.').pop() : '.xlsx';
  const baseName = originalName.replace(/\.[^.]+$/, '');
  const fileName = `${baseName}_${timestamp}${ext}`;

  try {
    const drive = getDriveClient(false);
    const { Readable } = require('stream');

    await drive.files.create({
      requestBody: {
        name: fileName,
        parents: [folderId],
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      media: {
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        body: Readable.from([req.body]),
      },
      supportsAllDrives: true,
    });

    res.json({ ok: true, fileName });
  } catch (err) {
    console.error('Erro ao fazer upload De-Para:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Histórico de Vendas ──────────────────────────────────────────────────────

// GET /api/historico-arquivos — lista historico_DD-MM-YYYY.xlsx (mais recente primeiro)
app.get('/api/historico-arquivos', async (req, res) => {
  const folderId = getTenantFolders(req.query.tenant || 'bic').historico;
  if (!folderId) return res.status(500).json({ error: 'HISTORICO folder não configurado para este tenant' });
  try {
    const drive = getDriveClient(true);
    const listResp = await drive.files.list({
      q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id, name, createdTime)',
      orderBy: 'createdTime desc',
      pageSize: 1000,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    const files = (listResp.data.files || [])
      .map(f => {
        const date = extractDateFromName(f.name);
        return { id: f.id, name: f.name, date: date ? date.iso : null, dateFormatted: date ? date.formatted : null };
      })
      .filter(f => f.date !== null)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    res.json(files);
  } catch (err) {
    console.error('Erro ao listar histórico:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/historico-dados?fileId= — baixa e parseia arquivo de histórico de vendas
app.get('/api/historico-dados', async (req, res) => {
  const folderId = getTenantFolders(req.query.tenant || 'bic').historico;
  if (!folderId) return res.status(500).json({ error: 'HISTORICO folder não configurado para este tenant' });
  try {
    const drive = getDriveClient(true);
    let fileId = req.query.fileId;

    if (!fileId) {
      // Pega o mais recente
      const listResp = await drive.files.list({
        q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
        fields: 'files(id, name, createdTime)',
        orderBy: 'createdTime desc',
        pageSize: 1,
        includeItemsFromAllDrives: true,
        supportsAllDrives: true,
      });
      const files = listResp.data.files || [];
      if (!files.length) return res.status(404).json({ error: 'Nenhum arquivo encontrado na pasta.' });
      fileId = files[0].id;
    }

    const fileResp = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );

    const workbook  = XLSX.read(fileResp.data, { type: 'array' });
    const sheetName = workbook.SheetNames.find(n => n === 'Histórico') || workbook.SheetNames[0];
    const rawRows   = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null });

    const rows = rawRows.map(r => ({
      holding:     String(r['HOLDING']      || r['holding']      || ''),
      partnerName: String(r['PARTNER_NAME'] || r['partner_name'] || r['PARTNER NAME'] || ''),
      cnpj:        String(r['CNPJ']         || r['cnpj']         || r['CNPJ_CUSTOMER'] || ''),
      anoMes:      String(r['ANO_MES']      || r['ano_mes']      || r['ANO_MES_FIX'] || ''),
      valor:       Number(r['VENDA_VALOR_BRUTO'] || r['venda_valor_bruto'] || r['VENDA_VALOR'] || r['venda_valor'] || 0),
    })).filter(r => r.partnerName && r.anoMes);

    res.json({ rows, fileId });
  } catch (err) {
    console.error('Erro ao baixar histórico:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Usuários — arquivo mais recente do Drive ─────────────────────────────────
// O monitor grava a extração geral (aba "Usuarios": uma linha por usuário × organização × indústria,
// colunas Industria e Tipo = Indústria/Distribuidor). Arquivos antigos tinham só BIC, nas abas
// "Distribuidores" e "Industria".
function usuariosBic(wb) {
  const ws = wb.Sheets['Usuarios'];
  if (!ws) {
    const ler = nome => wb.Sheets[nome] ? XLSX.utils.sheet_to_json(wb.Sheets[nome], { defval: '' }) : [];
    return { distribuidores: ler('Distribuidores'), industria: ler('Industria') };
  }
  const rows = XLSX.utils.sheet_to_json(ws, { defval: '' }).filter(r => r.Industria === 'BIC');
  return {
    distribuidores: rows.filter(r => r.Tipo === 'Distribuidor'),
    industria:      rows.filter(r => r.Tipo === 'Indústria'),
  };
}

app.get('/api/usuarios-arquivo', async (req, res) => {
  try {
    const drive    = getDriveClient(true);
    const folderId = process.env.GOOGLE_DRIVE_USUARIOS_FOLDER_ID;
    const listResp = await drive.files.list({
      q:                         `'${folderId}' in parents and name contains 'usuarios_' and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields:                    'files(id, name, createdTime)',
      orderBy:                   'createdTime desc',
      supportsAllDrives:         true,
      includeItemsFromAllDrives: true,
    });
    const files = listResp.data.files || [];
    if (!files.length) return res.json(null);
    const f = files[0];
    res.json({ fileId: f.id, name: f.name, createdTime: f.createdTime });
  } catch (err) {
    console.error('Erro /api/usuarios-arquivo:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/usuarios-dados', async (req, res) => {
  try {
    const { fileId } = req.query;
    if (!fileId) return res.status(400).json({ error: 'fileId obrigatório' });

    const drive    = getDriveClient(true);
    const fileResp = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );

    const wb = XLSX.read(fileResp.data, { type: 'array' });
    res.json(usuariosBic(wb));
  } catch (err) {
    console.error('Erro /api/usuarios-dados:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Último arquivo de usuários do Drive, como linhas da extração geral
// (Industria, Tipo, Empresa, Nome, Email, Perfil, Tem_Permissao). Formato antigo vira Industria = BIC.
async function usuariosGeralRows() {
  const drive    = getDriveClient(true);
  const listResp = await drive.files.list({
    q:                         `'${process.env.GOOGLE_DRIVE_USUARIOS_FOLDER_ID}' in parents and name contains 'usuarios_' and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
    fields:                    'files(id, name, createdTime)',
    orderBy:                   'createdTime desc',
    pageSize:                  1,
    supportsAllDrives:         true,
    includeItemsFromAllDrives: true,
  });
  const f = listResp.data.files?.[0];
  if (!f) return { arquivo: null, rows: [] };

  const fileResp = await drive.files.get({ fileId: f.id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  const wb = XLSX.read(fileResp.data, { type: 'array' });
  let rows;
  if (wb.Sheets['Usuarios']) {
    rows = XLSX.utils.sheet_to_json(wb.Sheets['Usuarios'], { defval: '' });
  } else {
    const { distribuidores, industria } = usuariosBic(wb);   // formato antigo: só BIC
    rows = [
      ...distribuidores.map(r => ({ ...r, Industria: 'BIC', Tipo: 'Distribuidor' })),
      ...industria.map(r => ({ ...r, Industria: 'BIC', Tipo: 'Indústria' })),
    ];
  }
  rows = rows.map(r => ({
    Industria: r.Industria, Tipo: r.Tipo, Empresa: String(r.Empresa || '').trim(), Nome: String(r.Nome || '').trim(),
    Id_Organizacao: String(r.Id_Organizacao || ''),
    Email: String(r.Email || '').trim(), Perfil: r.Perfil || '', Tem_Permissao: r.Tem_Permissao || '',
  }));
  return { arquivo: { name: f.name, createdTime: f.createdTime }, rows };
}

// Visão Geral → Usuários: extração geral (todas as indústrias), limitada às indústrias que o usuário acessa.
// Admin vê tudo (inclusive indústrias sem tenant no portal, ex.: Ultracheese).
app.get('/api/usuarios-geral', async (req, res) => {
  try {
    const u = req.user || {};
    if (!u.isAdmin && Array.isArray(u.modules) && !u.modules.includes('usuarios')) {
      return res.status(403).json({ error: 'Sem acesso ao módulo de usuários' });
    }
    let { arquivo, rows } = await usuariosGeralRows();
    if (!u.isAdmin) {
      const permitidas = new Set((u.tenants ?? ['bic']).map(t => TENANT_LABELS[t]).filter(Boolean));
      rows = rows.filter(r => permitidas.has(r.Industria));
    }
    res.json({ arquivo, rows: rows.map(({ Id_Organizacao, ...r }) => r) });
  } catch (err) {
    console.error('Erro /api/usuarios-geral:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Batalha Naval — leitura do Drive ────────────────────────────────────────
app.get('/api/batalha-naval-arquivos', async (req, res) => {
  try {
    const drive    = getDriveClient(true);
    const folderId = getTenantFolders(req.query.tenant || 'bic').batalha;
    if (!folderId) return res.status(500).json({ error: 'BATALHA folder não configurado para este tenant' });

    const listResp = await drive.files.list({
      q:                         `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields:                    'files(id, name, createdTime)',
      orderBy:                   'createdTime desc',
      pageSize:                  50,
      includeItemsFromAllDrives: true,
      supportsAllDrives:         true,
    });

    res.json({ files: listResp.data.files || [] });
  } catch (err) {
    console.error('Erro /api/batalha-naval-arquivos:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/batalha-naval-arquivo', async (req, res) => {
  try {
    const drive    = getDriveClient(true);
    const folderId = getTenantFolders(req.query.tenant || 'bic').batalha;
    if (!folderId) return res.status(500).json({ error: 'BATALHA folder não configurado para este tenant' });

    const listResp = await drive.files.list({
      q:                         `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields:                    'files(id, name, createdTime)',
      orderBy:                   'createdTime desc',
      pageSize:                  5,
      includeItemsFromAllDrives: true,
      supportsAllDrives:         true,
    });

    const files = listResp.data.files || [];
    if (!files.length) return res.json({ fileId: null, name: null, createdTime: null });
    const f = files[0];
    res.json({ fileId: f.id, name: f.name, createdTime: f.createdTime });
  } catch (err) {
    console.error('Erro /api/batalha-naval-arquivo:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/batalha-naval-dados', async (req, res) => {
  try {
    const { fileId } = req.query;
    if (!fileId) return res.status(400).json({ error: 'fileId obrigatório' });

    const drive    = getDriveClient(true);
    const fileResp = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );

    const wb   = XLSX.read(fileResp.data, { type: 'array' });
    const ws   = wb.Sheets['Dados'] || wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: null });

    res.json({ rows });
  } catch (err) {
    console.error('Erro /api/batalha-naval-dados:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/email-massa/debug — diagnóstico de matching coordenadores × sellout × usuários
app.get('/api/email-massa/debug', requireAuth, requireAdmin, async (req, res) => {
  try {
    const drive = getDriveClient(true);

    // Coordenadores do Firestore
    const db = getFirebaseAdmin().firestore();
    const coordDoc = await db.collection('system_config').doc('coordenadores').get();
    const coordMapa = coordDoc.exists ? (coordDoc.data().mapa || {}) : {};
    const coordKeys = Object.keys(coordMapa).slice(0, 30).map(k => ({ original: k, normalizado: normalizeStr(k) }));

    // Amostra de customers do sellout
    const selloutList = await drive.files.list({
      q: `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id,name)', orderBy: 'createdTime desc', pageSize: 1,
      supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    let selloutCustomers = [];
    if (selloutList.data.files?.length) {
      const resp = await drive.files.get(
        { fileId: selloutList.data.files[0].id, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      const wb = XLSX.read(resp.data, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { defval: null }).map(normalizeRow);
      const unique = new Map();
      for (const r of rows) {
        if (r.customer && !unique.has(r.customer)) unique.set(r.customer, normalizeStr(r.customer));
        if (unique.size >= 20) break;
      }
      selloutCustomers = [...unique.entries()].map(([orig, norm]) => ({ original: orig, normalizado: norm }));
    }

    // Amostra de Empresas do XLSX de usuários
    const usuList = await drive.files.list({
      q: `'${process.env.GOOGLE_DRIVE_USUARIOS_FOLDER_ID}' in parents and name contains 'usuarios_' and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
      fields: 'files(id,name)', orderBy: 'createdTime desc', pageSize: 1,
      supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    let usuEmpresas = [];
    if (usuList.data.files?.length) {
      const resp = await drive.files.get(
        { fileId: usuList.data.files[0].id, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      const wb = XLSX.read(resp.data, { type: 'array' });
      const rows = usuariosBic(wb).distribuidores;
      const unique = new Map();
      for (const r of rows) {
        const emp = String(r.Empresa || '').trim();
        if (emp && !unique.has(emp)) unique.set(emp, normalizeStr(emp));
        if (unique.size >= 20) break;
      }
      usuEmpresas = [...unique.entries()].map(([orig, norm]) => ({ original: orig, normalizado: norm }));
    }

    res.json({ coordKeys, selloutCustomers, usuEmpresas });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Gmail OAuth2 ────────────────────────────────────────────────────────────

function getGmailOAuth2Client(redirectUri) {
  return new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET,
    redirectUri
  );
}

function getRedirectUri(req) {
  const host = req.get('host');
  const protocol = host.includes('localhost') ? 'http' : 'https';
  return `${protocol}://${host}/api/gmail/callback`;
}

async function getGmailTokens() {
  const db = getFirebaseAdmin().firestore();
  const doc = await db.collection('system_config').doc('gmail_token').get();
  return doc.exists ? doc.data() : null;
}

async function saveGmailTokens(tokens) {
  const db = getFirebaseAdmin().firestore();
  await db.collection('system_config').doc('gmail_token').set(tokens, { merge: true });
}

async function getAuthenticatedGmailClient(req) {
  const tokens = await getGmailTokens();
  if (!tokens) throw new Error('Gmail não autenticado. Acesse /api/gmail/auth para conectar.');
  const oauth2Client = getGmailOAuth2Client(getRedirectUri(req));
  oauth2Client.setCredentials(tokens);
  oauth2Client.on('tokens', async (newTokens) => {
    await saveGmailTokens(newTokens);
  });
  return oauth2Client;
}

// GET /api/gmail/auth — inicia fluxo OAuth2 (abre consent screen)
app.get('/api/gmail/auth', requireAuth, requireAdmin, (req, res) => {
  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_CLIENT_SECRET) {
    return res.status(500).send('<p>❌ GMAIL_CLIENT_ID ou GMAIL_CLIENT_SECRET não configurados no .env</p>');
  }
  const oauth2Client = getGmailOAuth2Client(getRedirectUri(req));
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly'],
    prompt: 'consent',
  });
  res.redirect(url);
});

// GET /api/gmail/callback — recebe código, troca por token, salva no Firestore
app.get('/api/gmail/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('Código ausente');
  try {
    const oauth2Client = getGmailOAuth2Client(getRedirectUri(req));
    const { tokens } = await oauth2Client.getToken(code);
    await saveGmailTokens({ ...tokens, savedAt: new Date().toISOString() });
    res.send(`
      <html><body style="font-family:sans-serif;text-align:center;padding:60px">
        <h2 style="color:#16a34a">✓ Gmail conectado com sucesso!</h2>
        <p>Pode fechar esta aba e voltar ao sistema.</p>
        <script>setTimeout(()=>window.close(),3000)</script>
      </body></html>
    `);
  } catch (err) {
    console.error('Gmail callback error:', err.message);
    res.status(500).send(`<p>Erro: ${err.message}</p>`);
  }
});

// GET /api/gmail/status — verifica se Gmail está autenticado
app.get('/api/gmail/status', requireAuth, async (req, res) => {
  try {
    const tokens = await getGmailTokens();
    if (!tokens) return res.json({ connected: false });
    const oauth2Client = getGmailOAuth2Client(getRedirectUri(req));
    oauth2Client.setCredentials(tokens);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const profile = await gmail.users.getProfile({ userId: 'me' });
    res.json({ connected: true, email: profile.data.emailAddress, savedAt: tokens.savedAt || null });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  }
});

// ─── Coordenadores ────────────────────────────────────────────────────────────
// Um mapa por indústria no Firestore: system_config/coordenadores (BIC, legado) e coordenadores_<tenant>.
function coordDocId(tenant) {
  return !tenant || tenant === 'bic' ? 'coordenadores' : `coordenadores_${tenant}`;
}
function coordTenantValido(tenant) {
  return !tenant || Object.prototype.hasOwnProperty.call(TENANT_LABELS, tenant);
}

// POST /api/coordenadores/importar — upload XLSX, parseia, salva no Firestore
app.post('/api/coordenadores/importar', requireAuth, requireAdmin, uploadMemory.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Arquivo obrigatório' });
    const tenant = String(req.query.tenant || '');
    if (!coordTenantValido(tenant)) return res.status(400).json({ error: 'Indústria inválida' });

    const wb   = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!rows.length) return res.status(400).json({ error: 'Planilha vazia' });

    const colKeys    = Object.keys(rows[0]);
    // empresa/partner: chave de match com o sellout (partner_name ou organization_name)
    const empresaCol = colKeys.find(k => /^partner_name$/i.test(k))
                    || colKeys.find(k => /partner/i.test(k))
                    || colKeys.find(k => /organization_name/i.test(k));
    // coordenador: nome do VP / responsável
    const nomeCol    = colKeys.find(k => /^vp_name$/i.test(k))
                    || colKeys.find(k => /vp_name|coord/i.test(k));
    const emailCol   = colKeys.find(k => /^email$/i.test(k));

    if (!empresaCol || !emailCol) {
      return res.status(400).json({
        error: 'Colunas não identificadas automaticamente',
        colunas_encontradas: colKeys,
        esperado: 'partner_name (empresa) + email + (opcional) vp_name',
      });
    }

    // mapa: empresa_normalizada → [{ nome, email, empresaOriginal }]
    const mapa = {};
    for (const row of rows) {
      const empresa = String(row[empresaCol] || '').trim();
      const email   = String(row[emailCol]   || '').trim().toLowerCase();
      const nome    = nomeCol ? String(row[nomeCol] || '').trim() : email;
      if (!empresa || !email || !email.includes('@')) continue;
      if (!mapa[empresa]) mapa[empresa] = [];
      if (!mapa[empresa].find(c => c.email === email)) {
        mapa[empresa].push({ nome, email });
      }
    }

    const totalEmpresas = Object.keys(mapa).length;
    const totalCoord    = Object.values(mapa).reduce((acc, arr) => acc + arr.length, 0);

    const db = getFirebaseAdmin().firestore();
    await db.collection('system_config').doc(coordDocId(tenant)).set({
      mapa,
      importadoEm: new Date().toISOString(),
      colunas: { empresa: empresaCol, nome: nomeCol || null, email: emailCol },
    });

    res.json({ ok: true, totalEmpresas, totalCoord, colunas: { empresa: empresaCol, nome: nomeCol, email: emailCol } });
  } catch (err) {
    console.error('Erro /api/coordenadores/importar:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/coordenadores — retorna mapeamento atual
app.get('/api/coordenadores', requireAuth, async (req, res) => {
  try {
    const tenant = String(req.query.tenant || '');
    if (!coordTenantValido(tenant)) return res.status(400).json({ error: 'Indústria inválida' });
    if (tenant) {
      const c = await coordenadoresDe(tenant);
      return res.json({ fonte: c.fonte, total: c.total, arquivo: c.arquivo, importadoEm: c.arquivo?.createdTime || c.importadoEm || null });
    }
    const db  = getFirebaseAdmin().firestore();
    const doc = await db.collection('system_config').doc(coordDocId(tenant)).get();
    if (!doc.exists) return res.json({ mapa: {}, importadoEm: null });
    res.json(doc.data());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Validação Mensal ─────────────────────────────────────────────────────────

// POST /api/validacao-mensal/importar — parseia CSV/XLSX e retorna os dados (sem persistência)
app.post('/api/validacao-mensal/importar', requireAuth, requireAdmin, uploadMemory.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Arquivo obrigatório' });

    const referencia = String(req.body?.referencia || '').trim();
    const fileName   = req.file.originalname.toLowerCase();
    let rows = [];

    if (fileName.endsWith('.csv')) {
      const text  = req.file.buffer.toString('utf-8').replace(/^\uFEFF/, '');
      const lines = text.split(/\r?\n/).filter(l => l.trim());
      if (!lines.length) return res.status(400).json({ error: 'Arquivo vazio' });
      const delim = lines[0].includes(';') ? ';' : ',';
      const headers = lines[0].split(delim).map(h => h.trim().replace(/^"|"$/g, ''));
      for (let i = 1; i < lines.length; i++) {
        const vals = lines[i].split(delim).map(v => v.trim().replace(/^"|"$/g, ''));
        if (vals.every(v => !v)) continue;
        const row = {};
        headers.forEach((h, idx) => { row[h] = vals[idx] || ''; });
        rows.push(row);
      }
    } else {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    }

    if (!rows.length) return res.status(400).json({ error: 'Planilha vazia' });

    const colKeys     = Object.keys(rows[0]);
    const holdingCol  = colKeys.find(k => /^holding$/i.test(k.trim())) || colKeys.find(k => /holding/i.test(k));
    // BIC exporta "Customer"; os relatórios do BI das outras indústrias trazem "Parceiro" (PARTNER_NAME)
    const customerCol = colKeys.find(k => /^customer$/i.test(k.trim())) || colKeys.find(k => /customer/i.test(k))
      || colKeys.find(k => /^(parceiro|partner[\s_]?name|distribuidora?)$/i.test(k.trim()));
    const tipoCol     = colKeys.find(k => /tipo.*(opera|op)/i.test(k)) || colKeys.find(k => /^tipo$/i.test(k.trim()));
    const valorCol    = colKeys.find(k => /venda.*(valor|value)/i.test(k)) || colKeys.find(k => /^valor$/i.test(k.trim()));
    const anoMesCol   = colKeys.find(k => /^ano[\s\/\-_]?m[eê]s/i.test(k.trim())) || colKeys.find(k => /ano_mes/i.test(k));

    if (!customerCol || !tipoCol || !valorCol) {
      return res.status(400).json({
        error: `Colunas não identificadas. Esperado: Customer (ou Parceiro), Tipo de Operação, Venda Valor (e HOLDING, se houver). Encontradas: ${colKeys.join(', ')}`,
        colunas_encontradas: colKeys,
      });
    }

    // Extrai e formata referência a partir da coluna Ano/Mês ("2026-07" → "Julho/2026")
    let referenciaAuto = referencia;
    if (anoMesCol && !referenciaAuto) {
      const anoMesVal = String(rows.find(r => r[anoMesCol])?.[anoMesCol] || '').trim();
      const match = anoMesVal.match(/^(\d{4})[-\/]?(\d{2})$/);
      if (match) {
        const mesesNomes = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
        const mesIdx = parseInt(match[2], 10) - 1;
        referenciaAuto = `${mesesNomes[mesIdx] || match[2]}/${match[1]}`;
      }
    }

    const linhas = rows
      .filter(r => String(r[customerCol] || '').trim())
      .map(r => ({
        holding:      holdingCol ? String(r[holdingCol] || '').trim() : '',
        customer:     String(r[customerCol] || '').trim(),
        anoMes:       anoMesCol ? String(r[anoMesCol] || '').trim() : '',
        tipoOperacao: String(r[tipoCol]     || '').trim().toUpperCase(),
        vendaValor:   String(r[valorCol]    || '').trim(),
      }));

    const totalHoldings  = new Set(linhas.map(l => l.holding).filter(Boolean)).size;
    const totalCustomers = new Set(linhas.map(l => l.customer)).size;

    // Retorna os dados diretamente — frontend guarda em memória e passa no envio
    res.json({ ok: true, linhas, totalLinhas: linhas.length, totalHoldings, totalCustomers, referencia, referenciaAuto });
  } catch (err) {
    console.error('Erro /api/validacao-mensal/importar:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Email em Massa ───────────────────────────────────────────────────────────

function normalizeStr(str) {
  return String(str).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// E-mails que pediram para sair do mailing (Firestore system_config/emails_bloqueados, campo emails[]).
// Nunca entram como destinatário, coordenador, CC ou CCO, mesmo que voltem na base de usuários/BigQuery.
let _bloqCache = { set: null, ts: 0 };
async function emailsBloqueados() {
  if (_bloqCache.set && Date.now() - _bloqCache.ts < 60 * 1000) return _bloqCache.set;
  const doc = await getFirebaseAdmin().firestore().collection('system_config').doc('emails_bloqueados').get();
  const set = new Set((doc.exists ? doc.data().emails || [] : []).map(e => String(e).trim().toLowerCase()));
  _bloqCache = { set, ts: Date.now() };
  return set;
}

// Tela "Exclusões de E-mail" (admin). Doc: { emails: [email], itens: [{ email, nome, tipo, empresa, industria, motivo, em, por }] }
const bloqRef = () => getFirebaseAdmin().firestore().collection('system_config').doc('emails_bloqueados');
const TIPOS_BLOQ = ['Coordenador', 'Distribuidor'];

app.get('/api/emails-bloqueados', requireAuth, requireAdmin, async (req, res) => {
  try {
    const doc = await bloqRef().get();
    const d = doc.exists ? doc.data() : {};
    const itens = (d.itens || []).slice().sort((a, b) => String(b.em).localeCompare(String(a.em)));
    res.json({ itens });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/emails-bloqueados/buscar?q= — procura nome/e-mail/empresa nos coordenadores e nos usuários de distribuidor
app.get('/api/emails-bloqueados/buscar', requireAuth, requireAdmin, async (req, res) => {
  const q = normalizeStr(req.query.q || '');
  if (q.length < 3) return res.json({ resultados: [] });
  try {
    const [{ rows: coords }, { rows: users }, bloq] = await Promise.all([coordenadoresArquivo(), usuariosGeralRows(), emailsBloqueados()]);
    const porChave = new Map();
    const add = (tipo, r) => {
      const email = String(r.Email || '').trim().toLowerCase();
      if (!email.includes('@')) return;
      const nome = String(r.Nome || '').trim(), empresa = String(r.Empresa || '').trim(), industria = String(r.Industria || '').trim();
      if (!normalizeStr(`${nome} ${email} ${empresa}`).includes(q)) return;
      const k = `${tipo}|${email}`;
      const e = porChave.get(k) || { email, nome, tipo, empresas: new Set(), industrias: new Set(), bloqueado: bloq.has(email) };
      if (empresa) e.empresas.add(empresa);
      if (industria) e.industrias.add(industria);
      porChave.set(k, e);
    };
    coords.forEach(r => add('Coordenador', r));
    users.filter(r => r.Tipo === 'Distribuidor').forEach(r => add('Distribuidor', r));
    const resultados = [...porChave.values()].slice(0, 50).map(e => ({ ...e, empresas: [...e.empresas], industrias: [...e.industrias] }));
    res.json({ resultados });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/emails-bloqueados', requireAuth, requireAdmin, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const tipo  = TIPOS_BLOQ.includes(req.body?.tipo) ? req.body.tipo : null;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido' });
  if (!tipo) return res.status(400).json({ error: 'Informe se é Coordenador ou Distribuidor' });
  const s = v => String(v || '').trim().slice(0, 300);
  try {
    await getFirebaseAdmin().firestore().runTransaction(async tx => {
      const doc = await tx.get(bloqRef());
      const d = doc.exists ? doc.data() : {};
      const itens = (d.itens || []).filter(i => i.email !== email);
      itens.push({ email, tipo, nome: s(req.body.nome), empresa: s(req.body.empresa), industria: s(req.body.industria),
        motivo: s(req.body.motivo), em: new Date().toISOString(), por: req.user.email || '' });
      tx.set(bloqRef(), { emails: [...new Set(itens.map(i => i.email))], itens }, { merge: true });
    });
    _bloqCache = { set: null, ts: 0 };
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/emails-bloqueados/:email', requireAuth, requireAdmin, async (req, res) => {
  const email = String(req.params.email || '').trim().toLowerCase();
  try {
    await getFirebaseAdmin().firestore().runTransaction(async tx => {
      const doc = await tx.get(bloqRef());
      const d = doc.exists ? doc.data() : {};
      const itens = (d.itens || []).filter(i => i.email !== email);
      tx.set(bloqRef(), { emails: [...new Set(itens.map(i => i.email))], itens }, { merge: true });
    });
    _bloqCache = { set: null, ts: 0 };
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Link do BI por indústria (módulo de envio de e-mail) ─────────────────────
// Firestore system_config/bi_links = { links: { <tenant>: { url, em, por } } }.
// O botão 🔗 ao lado de "Validação Mensal" abre o link com o período do mês de referência.
const biLinksRef = () => getFirebaseAdmin().firestore().collection('system_config').doc('bi_links');

app.get('/api/bi-links', requireAuth, async (req, res) => {
  try {
    const doc = await biLinksRef().get();
    res.json({ links: (doc.exists && doc.data().links) || {} });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/bi-links/:tenant', requireAuth, requireAdmin, async (req, res) => {
  const tenant = String(req.params.tenant || '').toLowerCase();
  if (!TENANT_LABELS[tenant]) return res.status(400).json({ error: 'Indústria inválida' });
  const url = String(req.body?.url || '').trim();
  if (url && (!/^https?:\/\/\S+$/i.test(url) || url.length > 4000)) {
    return res.status(400).json({ error: 'Link inválido: cole o endereço completo, começando com https://' });
  }
  try {
    const valor = url
      ? { url, em: new Date().toISOString(), por: req.user.email || '' }
      : admin.firestore.FieldValue.delete();   // vazio = remove o link da indústria
    await biLinksRef().set({ links: { [tenant]: valor } }, { merge: true });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Coordenadores da indústria. Fonte principal: coordenadores_DD-MM-AAAA.xlsx gerado pelo monitor
// (BigQuery bigdata.partner_user_permission, na pasta dos usuários). Sem linhas da indústria no
// arquivo, cai no mapa importado manualmente no Firestore (legado).
async function coordenadoresArquivo() {
  const drive = getDriveClient(true);
  const list  = await drive.files.list({
    q:         `'${process.env.GOOGLE_DRIVE_USUARIOS_FOLDER_ID}' in parents and name contains 'coordenadores_' and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
    fields:    'files(id, name, createdTime)',
    orderBy:   'createdTime desc',
    pageSize:  1,
    supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  const f = list.data.files?.[0];
  if (!f) return { arquivo: null, rows: [] };
  const resp = await drive.files.get({ fileId: f.id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  const wb   = XLSX.read(resp.data, { type: 'array' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  return { arquivo: { name: f.name, createdTime: f.createdTime }, rows };
}

// { porId: id da distribuidora → [{nome,email}], porNome: empresa normalizada → [{nome,email}], fonte, arquivo, total }
async function coordenadoresDe(tenant) {
  const industria = TENANT_LABELS[tenant];
  const [{ arquivo, rows }, bloq] = await Promise.all([coordenadoresArquivo(), emailsBloqueados()]);
  const porId = {}, porNome = {};
  const add = (mapa, k, c) => {
    if (!k || bloq.has(String(c.email || '').toLowerCase())) return;
    const lista = mapa[k] ||= [];
    if (!lista.some(x => x.email === c.email)) lista.push(c);
  };
  let total = 0;
  for (const r of rows) {
    if (r.Industria !== industria) continue;
    const c = { nome: String(r.Nome || '').trim(), email: String(r.Email || '').trim().toLowerCase() };
    if (!c.email.includes('@')) continue;
    add(porId, String(r.Id_Organizacao || ''), c);
    add(porNome, normalizeStr(r.Empresa || ''), c);
    total++;
  }
  if (total) return { porId, porNome, fonte: 'bigquery', arquivo, total };

  const db  = getFirebaseAdmin().firestore();
  const doc = await db.collection('system_config').doc(coordDocId(tenant)).get();
  const mapa = doc.exists ? (doc.data().mapa || {}) : {};
  for (const [k, lista] of Object.entries(mapa)) for (const c of lista) { add(porNome, normalizeStr(k), c); total++; }
  return { porId, porNome, fonte: total ? 'firestore' : null, arquivo: null, importadoEm: doc.exists ? doc.data().importadoEm : null, total };
}

const coordDaEmpresa = (coord, id, norm) => (id && coord.porId[id]) || coord.porNome[norm] || [];

// empresa normalizada → { nome original, emails: [{ nome, email }] } — distribuidores da indústria
// Só usuários com permissão BI (mesmo padrão da lista de usuários)
async function emailsPorEmpresa(industria) {
  const [{ rows }, bloq] = await Promise.all([usuariosGeralRows(), emailsBloqueados()]);
  const porEmpresa = {};
  for (const r of rows) {
    if (r.Industria !== industria || r.Tipo !== 'Distribuidor' || r.Tem_Permissao !== 'Sim') continue;
    const email = r.Email.toLowerCase();
    if (!r.Empresa || !email.includes('@') || bloq.has(email)) continue;
    const k = normalizeStr(r.Empresa);
    const e = porEmpresa[k] ||= { nome: r.Empresa, id: r.Id_Organizacao, emails: new Map() };
    if (!e.emails.has(email)) e.emails.set(email, { nome: r.Nome, email });
  }
  return porEmpresa;
}

// Envio de e-mail: distribuidores com venda nos últimos 12 meses (o comparativo vem desde 2024,
// e quem parou há mais tempo não entra na lista de envio).
const EMAIL_MESES_SELLOUT = 12;
function emailCorteSellout() {
  const d = new Date();
  const c = new Date(d.getFullYear(), d.getMonth() - (EMAIL_MESES_SELLOUT - 1), 1);
  return `${c.getFullYear()}${String(c.getMonth() + 1).padStart(2, '0')}`;
}
const emailRecente = row => String(row.anoMes || '').trim().replace('-', '') >= emailCorteSellout();

// Distribuidores com venda recente no comparativo mais recente da indústria: norm → nome original
async function emailDistribuidoresSellout(tenant) {
  const folders = getTenantFolders(tenant);
  if (!folders?.comparativo) return null;
  const { curr } = await dashComparativoPair(getDriveClient(true), folders.comparativo);
  if (!curr) return null;
  const rows = await dashDownloadParse(curr.id);
  const out = new Map();
  for (const r of rows) {
    const nome = String(r.customer || '').trim();
    if (!nome || !emailRecente(r)) continue;
    const norm = normalizeStr(nome);
    if (norm && !out.has(norm)) out.set(norm, nome);
  }
  return out;
}

// Agrupa por customer (distribuidor): um e-mail por empresa.
// Entra quem tem usuário na base E quem tem venda recente sem usuário (semUsuario: o envio
// vai para os coordenadores), igual à BIC por holding.
async function emailGruposCustomer(tenant) {
  const [porEmpresa, coordInd, sellout] = await Promise.all([
    emailsPorEmpresa(TENANT_LABELS[tenant]),
    coordenadoresDe(tenant),
    emailDistribuidoresSellout(tenant).catch(err => {
      console.error(`[email-massa] sellout ${tenant}:`, err.message);
      return null;
    }),
  ]);
  const grupo = (nome, norm, id, emails) => {
    const coord = new Map(coordDaEmpresa(coordInd, id, norm).map(c => [c.email, c]));
    return {
      holding:       nome,
      empresas:      [norm],
      empresasMatch: emails.length ? [norm] : [],
      emails,
      coordenadores: [...coord.values()],
      totalEmpresas: 1,
      totalEmails:   emails.length,
      semUsuario:    !emails.length,
    };
  };
  const grupos = Object.entries(porEmpresa).map(([norm, e]) => grupo(e.nome, norm, e.id, [...e.emails.values()]));
  for (const [norm, nome] of sellout || []) {
    if (!porEmpresa[norm]) grupos.push(grupo(nome, norm, null, []));
  }
  grupos.sort((a, b) => a.holding.localeCompare(b.holding, 'pt-BR'));
  return { holdings: grupos, semHolding: [], avisoSellout: sellout ? null : 'Não consegui ler o comparativo da indústria: a lista mostra só quem tem usuário na base.' };
}

// Agrupa por holding (só BIC): holdings e customers do sellout mais recente, e-mails pelo nome da empresa
async function emailGruposHoldingBic() {
  const drive = getDriveClient(true);
  const selloutList = await drive.files.list({
    q:         `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
    fields:    'files(id, name, createdTime)',
    orderBy:   'createdTime desc',
    pageSize:  1,
    supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  if (!selloutList.data.files?.length) throw new Error('Nenhum arquivo de sellout encontrado');

  const selloutResp = await drive.files.get(
    { fileId: selloutList.data.files[0].id, alt: 'media', supportsAllDrives: true },
    { responseType: 'arraybuffer' }
  );
  const selloutWb   = XLSX.read(selloutResp.data, { type: 'array' });
  const selloutRows = XLSX.utils.sheet_to_json(selloutWb.Sheets[selloutWb.SheetNames[0]], { defval: null }).map(normalizeRow);

  const holdingCustomers = {};
  for (const row of selloutRows) {
    if (!row.holding || !row.customer || !emailRecente(row)) continue;
    const h = String(row.holding).trim();
    const c = normalizeStr(String(row.customer).trim());
    if (!holdingCustomers[h]) holdingCustomers[h] = new Set();
    holdingCustomers[h].add(c);
  }

  const [porEmpresa, coordInd] = await Promise.all([emailsPorEmpresa('BIC'), coordenadoresDe('bic')]);

  const holdings           = [];
  const empresasComHolding = new Set();
  for (const [holding, customersSet] of Object.entries(holdingCustomers)) {
    const emailsMap     = new Map();
    const empresasMatch = [];
    const coordMap      = new Map();
    for (const custNorm of customersSet) {
      const e = porEmpresa[custNorm];
      if (e) {
        empresasMatch.push(custNorm);
        empresasComHolding.add(custNorm);
        for (const m of e.emails.values()) emailsMap.set(m.email, m);
      }
      // Coordenadores: casar pelo nome da empresa (customer), não pelo nome da holding
      for (const c of coordDaEmpresa(coordInd, e?.id, custNorm)) if (!coordMap.has(c.email)) coordMap.set(c.email, c);
    }
    holdings.push({
      holding,
      empresas:      [...customersSet],
      empresasMatch,
      emails:        [...emailsMap.values()],
      coordenadores: [...coordMap.values()],
      totalEmpresas: customersSet.size,
      totalEmails:   emailsMap.size,
      semUsuario:    !emailsMap.size,
    });
  }

  // Usuários sem holding
  const semHolding = [];
  for (const [norm, e] of Object.entries(porEmpresa)) {
    if (!empresasComHolding.has(norm)) semHolding.push(...e.emails.values());
  }

  holdings.sort((a, b) => a.holding.localeCompare(b.holding));
  return { holdings, semHolding };
}

// GET /api/email-massa/grupos?tenant=bic&modo=holding|customer
app.get('/api/email-massa/grupos', requireAuth, requireAdmin, async (req, res) => {
  try {
    const tenant = String(req.query.tenant || '');
    const modo   = req.query.modo === 'holding' ? 'holding' : 'customer';
    if (!TENANT_LABELS[tenant]) return res.status(400).json({ error: 'Indústria inválida' });
    if (modo === 'holding' && tenant !== 'bic') return res.status(400).json({ error: 'Agrupamento por holding só existe para a BIC' });
    res.json(modo === 'holding' ? await emailGruposHoldingBic() : await emailGruposCustomer(tenant));
  } catch (err) {
    console.error('Erro /api/email-massa/grupos:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/email-massa/holdings — legado (BIC por holding)
app.get('/api/email-massa/holdings', requireAuth, async (req, res) => {
  try {
    res.json(await emailGruposHoldingBic());
  } catch (err) {
    console.error('Erro /api/email-massa/holdings:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Parseia valor para número — detecta formato BR (1.234,56) vs EN (-859.59)
function parseBRLNum(str) {
  const s = String(str).trim();
  if (s.startsWith('(') && s.endsWith(')')) return -parseBRLNum(s.slice(1,-1));
  const isNeg = s.startsWith('-');
  // Remove R$ e sinal
  let clean = s.replace(/^-?\s*R\$\s*/,'').replace(/^-/,'').trim();
  if (!clean) return 0;

  // Detecta formato:
  // Tem vírgula E ponto → BR: 1.234,56 → remove pontos, vírgula vira ponto
  // Só vírgula         → BR decimal: 1234,56 → vírgula vira ponto
  // Só ponto           → EN decimal: 859.59  → usa como está
  if (clean.includes(',') && clean.includes('.')) {
    clean = clean.replace(/\./g, '').replace(',', '.');
  } else if (clean.includes(',')) {
    clean = clean.replace(',', '.');
  }
  // se só ponto: não mexe

  const num = parseFloat(clean);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
}

// Formata número como moeda BRL — negativos com sinal de menos
function formatBRL(str) {
  const s = String(str).trim();
  if (!s) return s;
  const num = parseBRLNum(s);
  const fmt = Math.abs(num).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return num < 0 ? `- R$ ${fmt}` : `R$ ${fmt}`;
}

// Label legível para tipo de operação
function tipoLabel(tipo) {
  const map = { VENDA:'Venda', DEVOLUCAO:'Devolução', DEVOLUÇÃO:'Devolução',
                TRANSFERENCIA:'Transferência', TRANSFERÊNCIA:'Transferência',
                BONIFICACAO:'Bonificação', BONIFICAÇÃO:'Bonificação', OUTROS:'Outros' };
  return map[String(tipo).toUpperCase().trim()] || tipo;
}

// Gera a tabela HTML de fechamento de um grupo (holding, ou customer quando modo = 'customer')
function buildValidacaoTable(linhas, holdingName, referencia, modo = 'holding') {
  const alvo = normalizeStr(holdingName);
  const rows = modo === 'customer'
    ? linhas.filter(l => normalizeStr(l.customer) === alvo)
    : linhas.filter(l => l.holding === holdingName);
  if (!rows.length) return '';

  const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const fmtVal = num => {
    const abs = Math.abs(num).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return num < 0 ? `- R$ ${abs}` : `R$ ${abs}`;
  };

  // Customers e tipos ordenados alfabeticamente
  const customers = [...new Set(rows.map(l => l.customer))].sort((a, b) => a.localeCompare(b, 'pt-BR'));

  let html = '';
  let altBg = false;

  for (const cust of customers) {
    const custRows = rows
      .filter(r => r.customer === cust)
      .sort((a, b) => tipoLabel(a.tipoOperacao).localeCompare(tipoLabel(b.tipoOperacao), 'pt-BR'));

    const custTotal = custRows.reduce((s, r) => s + parseBRLNum(r.vendaValor), 0);
    const bg        = altBg ? '#f8fafc' : '#ffffff';
    const bgSub     = altBg ? '#edf2f7' : '#f1f5f9';

    custRows.forEach((row, i) => {
      const num   = parseBRLNum(row.vendaValor);
      const color = num < 0 ? '#dc2626' : '#166534';
      const custCell = i === 0
        ? `<td rowspan="${custRows.length + 1}" style="padding:10px 14px;border:1px solid #e2e8f0;border-right:3px solid #003B70;font-size:12px;font-weight:600;color:#1e293b;background:${bg};vertical-align:top;width:44%">${esc(cust)}</td>`
        : '';
      html += `<tr>
        ${custCell}
        <td style="padding:8px 14px;border:1px solid #e2e8f0;font-size:12px;color:#475569;background:${bg}">${esc(tipoLabel(row.tipoOperacao))}</td>
        <td style="padding:8px 14px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:${color};background:${bg}">${esc(fmtVal(num))}</td>
      </tr>`;
    });

    // Subtotal do customer
    const subColor = custTotal < 0 ? '#dc2626' : '#166534';
    html += `<tr>
      <td style="padding:7px 14px;border:1px solid #e2e8f0;font-size:11px;font-weight:700;color:#64748b;background:${bgSub};text-transform:uppercase;letter-spacing:.4px">Subtotal</td>
      <td style="padding:7px 14px;border:1px solid #e2e8f0;font-size:12px;font-weight:700;text-align:right;color:${subColor};background:${bgSub}">${esc(fmtVal(custTotal))}</td>
    </tr>`;

    altBg = !altBg;
  }

  // Total líquido da holding
  const total      = rows.reduce((s, r) => s + parseBRLNum(r.vendaValor), 0);
  const totalColor = total < 0 ? '#dc2626' : '#166534';
  const totalRow   = `<tr style="background:#003B70">
    <td colspan="2" style="padding:12px 14px;border:1px solid #002855;font-size:13px;font-weight:700;color:#ffffff">${modo === 'customer' ? 'Total Líquido' : 'Total Líquido da Holding'}</td>
    <td style="padding:12px 14px;border:1px solid #002855;font-size:14px;font-weight:700;text-align:right;color:${total < 0 ? '#fca5a5' : '#86efac'}">${esc(fmtVal(total))}</td>
  </tr>`;

  const refLabel = referencia ? ` — ${esc(referencia)}` : '';
  return `
<h3 style="color:#003B70;margin-top:30px;margin-bottom:6px;font-size:16px">📊 Dados de Fechamento${refLabel}</h3>
<p style="font-size:13px;color:#555555;margin-bottom:14px">Abaixo estão os valores do seu fechamento mensal. Utilize-os como base para sua validação no Sellers BI:</p>
<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 24px 0;border-radius:8px;overflow:hidden;border:1px solid #e2e8f0">
  <thead>
    <tr style="background:#003B70">
      <th style="padding:11px 14px;text-align:left;border-bottom:2px solid #002855;color:#ffffff;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;width:44%">Customer</th>
      <th style="padding:11px 14px;text-align:left;border-bottom:2px solid #002855;color:#ffffff;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px">Tipo de Operação</th>
      <th style="padding:11px 14px;text-align:right;border-bottom:2px solid #002855;color:#ffffff;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px">Valor</th>
    </tr>
  </thead>
  <tbody>${html}${totalRow}</tbody>
</table>`;
}

function buildEmailRaw({ to, cc, bcc, subject, html }) {
  const lines = [
    `To: ${to}`,
    cc  ? `Cc: ${cc}`   : null,
    bcc ? `Bcc: ${bcc}` : null,
    'Content-Type: text/html; charset=utf-8',
    'MIME-Version: 1.0',
    `Subject: =?utf-8?B?${Buffer.from(subject).toString('base64')}?=`,
    '',
    html,
  ].filter(l => l !== null);
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

// POST /api/email-massa/enviar — SSE, 1 email por holding
app.post('/api/email-massa/enviar', requireAuth, requireAdmin, async (req, res) => {
  const { holdings, assunto, corpo, cc = [], cco = [], validacaoLinhas = [], validacaoReferencia = '', prazo = '', modo = 'holding', industria = 'BIC' } = req.body || {};
  if (!holdings?.length)  return res.status(400).json({ error: 'Nenhuma holding selecionada' });
  if (!assunto?.trim())   return res.status(400).json({ error: 'Assunto obrigatório' });
  if (!corpo?.trim())     return res.status(400).json({ error: 'Corpo obrigatório' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    const oauth2Client = await getAuthenticatedGmailClient(req);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    send({ tipo: 'inicio', total: holdings.length });

    const bloq = await emailsBloqueados();
    const ok   = e => e && !bloq.has(String(e).trim().toLowerCase());

    for (let i = 0; i < holdings.length; i++) {
      const h = holdings[i];
      send({ tipo: 'iniciando', holding: h.holding, indice: i + 1, total: holdings.length });

      try {
        let   toList  = h.emails.map(e => e.email).filter(ok);
        const coords  = (h.coordenadores || []).map(c => c.email).filter(ok);
        let   ccList  = [...coords, ...cc].filter(ok);
        const bccList = [...cco].filter(ok);
        // Sem distribuidor (sem e-mail na base ou todos bloqueados): vai para os coordenadores,
        // que respondem colocando o distribuidor em cópia.
        const paraCoordenadores = !toList.length;
        if (paraCoordenadores) {
          if (!coords.length) throw new Error(h.emails?.length
            ? 'Distribuidores bloqueados e sem coordenador para receber'
            : 'Sem e-mail de distribuidor nem coordenador cadastrado');
          toList = coords;
          ccList = cc.filter(ok).filter(e => !coords.includes(e));
        }

        const holdingNome  = h.holding;
        const tags = t => t.replace(/\{\{holding\}\}/gi, holdingNome)
                           .replace(/\{\{industria\}\}/gi, industria)
                           .replace(/\{\{referencia\}\}/gi, validacaoReferencia)
                           .replace(/\{\{prazo\}\}/gi, prazo);
        const assuntoFinal = tags(assunto);
        let corpoFinal     = tags(corpo);

        // Injeta tabela de dados de fechamento — dados chegam direto do frontend
        if (validacaoLinhas.length) {
          const tabelaHtml = buildValidacaoTable(validacaoLinhas, holdingNome, validacaoReferencia, modo);
          corpoFinal = corpoFinal.replace(/\{\{tabela_validacao\}\}/g, tabelaHtml);
        } else {
          corpoFinal = corpoFinal.replace(/\{\{tabela_validacao\}\}/g, '');
        }

        const raw = buildEmailRaw({
          to:      toList.join(', '),
          cc:      ccList.length  ? ccList.join(', ')  : null,
          bcc:     bccList.length ? bccList.join(', ') : null,
          subject: assuntoFinal,
          html:    corpoFinal,
        });

        await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });

        send({ tipo: 'enviado', holding: h.holding, indice: i + 1, total: holdings.length, totalEmails: toList.length, paraCoordenadores });
      } catch (err) {
        send({ tipo: 'erro', holding: h.holding, indice: i + 1, total: holdings.length, erro: err.message });
      }

      if (i < holdings.length - 1) await new Promise(r => setTimeout(r, 500));
    }

    send({ tipo: 'concluido', total: holdings.length });
  } catch (err) {
    send({ tipo: 'erro_fatal', erro: err.message });
  }
  res.end();
});

// ─── Dados parados ────────────────────────────────────────────────────────────
// Compara os arquivos diários da Batalha Naval (um por dia, por indústria) e acha os distribuidores
// cujas vendas não mudaram nada entre os dias (ex.: ACL / M Dias Saudáveis idêntica de 04/11 em diante).
// Cada arquivo vira um resumo (assinatura por distribuidor) guardado no Firestore em
// dados_parados_resumos/{fileId}: arquivo no Drive não muda, então é lido uma vez só.
const DP_LOOKBACK = 30;               // arquivos diários comparados por indústria
const DP_CACHE_TTL = 10 * 60 * 1000;
let _dpCache = null;                  // { payload, ts }

function dpDataDoArquivo(f) {
  const m = f.name.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : String(f.createdTime).slice(0, 10);
}

async function dpResumoArquivo(drive, db, tenant, f, data) {
  const ref = db.collection('dados_parados_resumos').doc(f.id);
  const doc = await ref.get();
  if (doc.exists) return doc.data();
  const resp = await drive.files.get({ fileId: f.id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  const wb   = XLSX.read(resp.data, { type: 'array' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets['Dados'] || wb.Sheets[wb.SheetNames[0]], { defval: null });
  const mesAtual = data.slice(0, 7);
  const porParc = new Map();
  for (const r of rows) {
    const nome = String(r.PARTNER_NAME || '').trim();
    if (!nome) continue;
    const dia = String(r.VENDA_DATA || '').slice(0, 10);
    const val = Number(r.VENDA_VALOR) || 0;
    const p = porParc.get(nome) || { linhas: [], u: '', v: 0 };
    p.linhas.push(`${dia}=${val.toFixed(2)}`);
    if (val !== 0 && dia > p.u) p.u = dia;
    if (dia.startsWith(mesAtual)) p.v += val;
    porParc.set(nome, p);
  }
  const p = [...porParc].map(([n, x]) => ({
    n, u: x.u, v: Math.round(x.v * 100) / 100,
    h: crypto.createHash('md5').update(x.linhas.sort().join(';')).digest('hex').slice(0, 12),
  }));
  const resumo = { tenant, data, arquivo: f.name, p, criadoEm: new Date().toISOString() };
  await ref.set(resumo);
  return resumo;
}

async function dpTenant(drive, db, tenant) {
  const folderId = getTenantFolders(tenant).batalha;
  if (!folderId) return { tenant, label: TENANT_LABELS[tenant], erro: 'Pasta da Batalha Naval não configurada' };
  const list = await drive.files.list({
    q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
    fields: 'files(id, name, createdTime)', orderBy: 'createdTime desc', pageSize: DP_LOOKBACK * 2,
    supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  // Um arquivo por dia: o mais recente daquela data, ignorando cópias "[OLD]"
  const porDia = new Map();
  for (const f of list.data.files || []) {
    if (/OLD/i.test(f.name)) continue;
    const d = dpDataDoArquivo(f);
    if (!porDia.has(d)) porDia.set(d, f);
  }
  const dias = [...porDia.keys()].sort().reverse().slice(0, DP_LOOKBACK);
  if (!dias.length) return { tenant, label: TENANT_LABELS[tenant], erro: 'Nenhum arquivo da Batalha Naval' };
  const resumos = [];
  for (let i = 0; i < dias.length; i += 6) {   // baixa no máximo 6 por vez
    const lote = dias.slice(i, i + 6);
    resumos.push(...await Promise.all(lote.map(d => dpResumoArquivo(drive, db, tenant, porDia.get(d), d))));
  }
  const mapas = resumos.map(r => new Map(r.p.map(x => [x.n, x])));
  const ultimo = resumos[0];
  const distribuidores = [];
  for (const atual of ultimo.p) {
    let k = 0;
    while (k + 1 < mapas.length && mapas[k + 1].get(atual.n)?.h === atual.h) k++;
    const desde = resumos[k].data;
    const diasParado = Math.round((Date.parse(ultimo.data) - Date.parse(desde)) / 86400000);
    distribuidores.push({
      nome: atual.n, desde, dias: diasParado,
      limite: k === mapas.length - 1 && mapas.length > 1,   // igual em todos os arquivos olhados: está parado há pelo menos isso
      ultimaVenda: atual.u || null, valorMes: atual.v,
    });
  }
  distribuidores.sort((a, b) => b.dias - a.dias || a.nome.localeCompare(b.nome, 'pt-BR'));
  return { tenant, label: TENANT_LABELS[tenant], ultimoArquivo: ultimo.arquivo, dataUltimo: ultimo.data,
           primeiroComparado: resumos[resumos.length - 1].data, arquivos: resumos.length, distribuidores };
}

// GET /api/dados-parados[?force=1] — todas as indústrias; o filtro de dias é feito na tela
app.get('/api/dados-parados', requireAuth, async (req, res) => {
  try {
    if (req.query.force !== '1' && _dpCache && Date.now() - _dpCache.ts < DP_CACHE_TTL) return res.json(_dpCache.payload);
    const drive = getDriveClient(true);
    const db    = getFirebaseAdmin().firestore();
    const industrias = await Promise.all(DASHBOARD_TENANTS.map(t =>
      dpTenant(drive, db, t).catch(e => ({ tenant: t, label: TENANT_LABELS[t], erro: e.message }))));
    const payload = { industrias, ts: new Date().toISOString() };
    _dpCache = { payload, ts: Date.now() };
    res.json(payload);
  } catch (err) {
    console.error('Erro /api/dados-parados:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Dashboard ────────────────────────────────────────────────────────────────

const DASHBOARD_TENANTS = ['bic','asa','bombril','cicopal','fini','fruki','gallo','gtex','kibon','peccin','unilever','mdias','mdiassaud','marilan'];
const DASHBOARD_NO_HOLDING = new Set(['mdias','marilan','asa','bombril','cicopal','fini','fruki','gallo','gtex','mdiassaud','kibon','peccin','unilever']);

// In-memory cache: evita múltiplas chamadas ao Drive em sequência rápida
const _dashCache = {}; // { 'YYYY-MM': { payload, ts } }
const DASH_CACHE_TTL = 5 * 60 * 1000; // 5 min
const DASH_DIA_VIRADA = 10; // até este dia do mês, o padrão é avaliar o mês anterior

// Período de referência da Batalha Naval no dashboard (horário de Brasília).
// ref: 'atual' | 'anterior' | undefined (padrão: anterior até o dia DASH_DIA_VIRADA)
function dashPeriodo(ref) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const y = Number(parts.find(p => p.type === 'year').value);
  const m = Number(parts.find(p => p.type === 'month').value);
  const d = Number(parts.find(p => p.type === 'day').value);

  if (ref !== 'atual' && ref !== 'anterior') ref = d <= DASH_DIA_VIRADA ? 'anterior' : 'atual';

  const fmt = (yy, mm) => `${yy}-${String(mm).padStart(2, '0')}`;
  const atual = fmt(y, m);
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const anterior = fmt(prevY, prevM);

  if (ref === 'anterior') {
    const ultimoDia = new Date(prevY, prevM, 0).getDate();
    return { ref, mesStr: anterior, diaRef: ultimoDia, atual, anterior };
  }
  return { ref, mesStr: atual, diaRef: d, atual, anterior };
}

async function dashDownloadParse(fileId, { sheetName = null, normalize = true } = {}) {
  const drive = getDriveClient(true);
  const resp = await drive.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'arraybuffer' }
  );
  const wb = XLSX.read(resp.data, { type: 'array' });
  const ws = sheetName
    ? (wb.Sheets[sheetName] || wb.Sheets[wb.SheetNames[0]])
    : wb.Sheets[wb.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(ws, { defval: null });
  return normalize ? raw.map(normalizeRow) : raw;
}

// Meses que o arquivo anterior nem buscava (ex.: escopo ampliado para 2024+) não contam como "Entrou".
function dashCortarEscopo(prevRows, currRows) {
  let minPrev = null;
  for (const r of prevRows) {
    const m = String(r.anoMes || '').trim().replace('-', '');
    if (m && (minPrev === null || m < minPrev)) minPrev = m;
  }
  if (minPrev === null) return currRows;
  return currRows.filter(r => String(r.anoMes || '').trim().replace('-', '') >= minPrev);
}

function dashCompareAnomalies(prevRows, currRows, noHolding) {
  currRows = dashCortarEscopo(prevRows, currRows);
  const keyFn = row => noHolding
    ? (row.customer || '').trim()
    : (row.holding || row.customer || '').trim();

  // Conjunto global do ano inteiro (todos os meses): chave → distribuidores (customer) dela
  const allKeys = rows => {
    const map = new Map(), customers = new Set();
    for (const row of rows) {
      const k = keyFn(row);
      if (!k) continue;
      const c = (row.customer || '').trim();
      if (!map.has(k)) map.set(k, new Set());
      if (c) { map.get(k).add(c); customers.add(c); }
    }
    return { map, customers };
  };

  const prev = allKeys(prevRows);
  const curr = allKeys(currRows);
  const gone = [], newH = [];

  // Só é anomalia se nem a chave nem nenhum distribuidor dela aparece no outro arquivo.
  // Evita falso "Saiu/Entrou" quando o holding muda (ex.: vazio → preenchido).
  const sumiu = (k, custs, outro) =>
    !outro.map.has(k) && ![...custs].some(c => outro.customers.has(c) || outro.map.has(c));

  for (const [k, custs] of prev.map) if (sumiu(k, custs, curr)) gone.push(k);
  for (const [k, custs] of curr.map) if (sumiu(k, custs, prev)) newH.push(k);

  gone.sort(); newH.sort();

  return {
    gone,
    newH,
    monthsRemoved: [],
    anomalyCount: gone.length + newH.length,
  };
}

function dashBnAlerts(rows, todayDay, mesStr) {
  // Partners: todos que aparecem no arquivo (qualquer mês) — sem vendas = sem linha no mês atual
  const partners = new Set();
  const idx = {};
  for (const r of rows) {
    const name = r.PARTNER_NAME || '';
    if (!name) continue;
    partners.add(name);
    if (r.VENDA_DATA && String(r.VENDA_DATA).slice(0, 7) === mesStr) {
      const dia = Number(String(r.VENDA_DATA).slice(8, 10));
      if (dia) {
        const key = name + '||' + dia;
        idx[key] = (idx[key] || 0) + Number(r.VENDA_VALOR_BRUTO || r.VENDA_VALOR || 0);
      }
    }
  }

  const BN_GAP = 4;
  const gapsList = [], atrasosList = [], semVendasList = [];

  for (const p of partners) {
    const saleDays = new Set();
    for (let d = 1; d <= todayDay; d++) {
      const key = p + '||' + d;
      if ((key in idx) && idx[key] !== 0) saleDays.add(d);
    }
    const noSale = saleDays.size === 0;
    if (noSale) { semVendasList.push(p); continue; }

    let gapStart = null, lastSaleDay = 0;
    let maxMidGap = 0;
    for (let d = 1; d <= todayDay; d++) {
      if (saleDays.has(d)) {
        if (gapStart !== null) maxMidGap = Math.max(maxMidGap, d - gapStart);
        gapStart = null;
        lastSaleDay = d;
      } else {
        if (gapStart === null) gapStart = d;
      }
    }
    const atraso = lastSaleDay > 0 ? todayDay - lastSaleDay : todayDay;
    if (maxMidGap >= BN_GAP) gapsList.push(p);
    if (atraso >= BN_GAP) {
      const lastSaleDate = `${mesStr}-${String(lastSaleDay).padStart(2, '0')}`;
      atrasosList.push({ name: p, lastSaleDate, atrasoDias: atraso });
    }
  }

  gapsList.sort();
  atrasosList.sort((a, b) => a.lastSaleDate.localeCompare(b.lastSaleDate));
  semVendasList.sort();

  return {
    total: partners.size,
    gaps: gapsList.length,
    atrasos: atrasosList.length,
    semVendas: semVendasList.length,
    gapsList,
    atrasosList,
    semVendasList,
  };
}

function dashHistoricoSem2024(rows) {
  const byCustomer = {};
  for (const row of rows) {
    const name = (row.customer || row.holding || '').trim();
    const anoMes = String(row.anoMes || '').trim().replace('-', '');
    if (!name || !anoMes) continue;
    if (!(name in byCustomer)) byCustomer[name] = false;
    if (parseInt(anoMes.substring(0, 4)) >= 2024) byCustomer[name] = true;
  }
  return Object.entries(byCustomer)
    .filter(([, has]) => !has)
    .map(([name]) => name)
    .sort();
}

async function dashListXlsx(drive, folderId) {
  const r = await drive.files.list({
    q: `'${folderId}' in parents and mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' and trashed=false`,
    fields: 'files(id, name, createdTime)',
    orderBy: 'createdTime desc',
    pageSize: 1000,
    includeItemsFromAllDrives: true,
    supportsAllDrives: true,
  });
  return r.data.files || [];
}

// Dois arquivos mais recentes do comparativo (por data no nome), ignorando históricos
async function dashComparativoPair(drive, folderId) {
  const all = await dashListXlsx(drive, folderId);
  const files = all
    .filter(f => !/historico/i.test(f.name) && extractDateFromName(f.name))
    .sort((a, b) => {
      const da = extractDateFromName(a.name).iso;
      const db = extractDateFromName(b.name).iso;
      return db < da ? -1 : db > da ? 1 : 0;
    });
  return { curr: files[0] || null, prev: files[1] || null };
}

async function dashLoadTenant(tenant, periodo) {
  const noHolding = DASHBOARD_NO_HOLDING.has(tenant);
  const folders = getTenantFolders(tenant);
  const drive = getDriveClient(true);
  const result = { comparativo: null, batalha: null, historico: null };

  const listFiles = folderId => dashListXlsx(drive, folderId);

  // ── Comparativo ──
  try {
    const all = await listFiles(folders.comparativo);
    const files = all
      .filter(f => !/historico/i.test(f.name) && extractDateFromName(f.name))
      .sort((a, b) => {
        const da = extractDateFromName(a.name).iso;
        const db = extractDateFromName(b.name).iso;
        return db < da ? -1 : db > da ? 1 : 0;
      });

    if (files.length >= 2) {
      const [curr, prev] = files;
      const [currRows, prevRows] = await Promise.all([
        dashDownloadParse(curr.id),
        dashDownloadParse(prev.id),
      ]);
      result.comparativo = {
        ...dashCompareAnomalies(prevRows, currRows, noHolding),
        currDate: extractDateFromName(curr.name)?.formatted,
        prevDate: extractDateFromName(prev.name)?.formatted,
        sameFile: curr.id === prev.id,
      };
    } else if (files.length === 1) {
      result.comparativo = { onlyOne: true, anomalyCount: 0, gone: [], newH: [], monthsRemoved: [] };
    } else {
      result.comparativo = { noFiles: true, anomalyCount: 0, gone: [], newH: [], monthsRemoved: [] };
    }
  } catch (e) {
    result.comparativo = { error: e.message, anomalyCount: 0 };
  }

  // ── Batalha Naval ──
  try {
    if (!folders.batalha) throw new Error('Folder não configurado');
    const files = await listFiles(folders.batalha);
    if (!files.length) throw new Error('Sem arquivo');
    const rows = await dashDownloadParse(files[0].id, { sheetName: 'Dados', normalize: false });
    result.batalha = {
      ...dashBnAlerts(rows, periodo.diaRef, periodo.mesStr),
      fileDate: files[0].createdTime
        ? new Date(files[0].createdTime).toLocaleDateString('pt-BR')
        : null,
    };
  } catch (e) {
    result.batalha = { error: e.message };
  }

  // ── Histórico ──
  try {
    if (!folders.historico) throw new Error('Folder não configurado');
    const files = await listFiles(folders.historico);
    if (!files.length) throw new Error('Sem arquivo');
    const rows = await dashDownloadParse(files[0].id, { sheetName: 'Histórico' });
    result.historico = { sem2024: dashHistoricoSem2024(rows) };
  } catch (e) {
    result.historico = { error: e.message };
  }

  return result;
}

app.get('/api/dashboard', requireAuth, async (req, res) => {
  const force = req.query.force === '1';
  const periodo = dashPeriodo(req.query.ref);
  const cached = _dashCache[periodo.mesStr];

  // ?stream=1 — NDJSON: uma linha por indústria assim que ela termina (frontend mostra progresso)
  if (req.query.stream === '1') {
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    const send = obj => res.write(JSON.stringify(obj) + '\n');
    send({ start: true, total: DASHBOARD_TENANTS.length });

    if (!force && cached && (Date.now() - cached.ts) < DASH_CACHE_TTL) {
      for (const t of DASHBOARD_TENANTS) send({ tenant: t, data: cached.payload.data[t] });
      send({ done: true, ts: cached.payload.ts, periodo });
      return res.end();
    }
    const data = {};
    await Promise.all(DASHBOARD_TENANTS.map(async t => {
      try {
        data[t] = await dashLoadTenant(t, periodo);
      } catch (e) {
        data[t] = { comparativo: { error: e.message, anomalyCount: 0 }, batalha: { error: e.message }, historico: { error: e.message } };
      }
      send({ tenant: t, data: data[t] });
    }));
    const payload = { data, ts: new Date().toISOString() };
    _dashCache[periodo.mesStr] = { payload, ts: Date.now() };
    send({ done: true, ts: payload.ts, periodo });
    return res.end();
  }

  if (!force && cached && (Date.now() - cached.ts) < DASH_CACHE_TTL) {
    return res.json({ ...cached.payload, periodo });
  }
  try {
    const settled = await Promise.allSettled(
      DASHBOARD_TENANTS.map(t => dashLoadTenant(t, periodo))
    );
    const data = {};
    settled.forEach((r, i) => {
      data[DASHBOARD_TENANTS[i]] = r.status === 'fulfilled'
        ? r.value
        : { comparativo: { error: r.reason?.message, anomalyCount: 0 }, batalha: { error: r.reason?.message }, historico: { error: r.reason?.message } };
    });
    const payload = { data, ts: new Date().toISOString() };
    _dashCache[periodo.mesStr] = { payload, ts: Date.now() };
    res.json({ ...payload, periodo });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Alertas Slack ────────────────────────────────────────────────────────────
// Config em Firestore: system_config/alertas_slack
//   { webhookUrl, autoAtivo, autoTipos[], atrasoMinDias, atrasoMaxDias, autoToken, autoArquivos{tenant: fileId}, ultimoAuto{...} }
// Disparo automático: monitor/backend/scripts/atualizar-todos.js chama POST /api/alertas/auto ao fim das cargas.

const ALERTA_TIPOS = {
  anomalias:      'Anomalias no comparativo',
  regressoes:     'Regressões de valor',
  atrasos:        'Atraso de vendas',
  semAtualizacao: 'Sem atualização',
};
const ALERTA_CFG_DEFAULT = {
  webhookUrl: '',
  autoAtivo: true,
  autoTipos: ['anomalias', 'regressoes'],
  atrasoMinDias: 10,
  atrasoMaxDias: null, // null = sem limite
};
const ALERTA_REGRESSAO_MIN = 1;    // R$ — ignora ruído de arredondamento
const ALERTA_REGRESSAO_PCT_MES_ABERTO = 0.5; // mês aberto: só quedas acima de 50%
const ALERTA_MAX_LINHAS    = 100;  // por tabela na mensagem

async function alertaGetCfg() {
  const db  = getFirebaseAdmin().firestore();
  const doc = await db.collection('system_config').doc('alertas_slack').get();
  return { ...ALERTA_CFG_DEFAULT, ...(doc.exists ? doc.data() : {}) };
}

async function alertaSetCfg(patch) {
  const db = getFirebaseAdmin().firestore();
  await db.collection('system_config').doc('alertas_slack').set(patch, { merge: true });
}

function alertaHoje() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  const iso = `${get('year')}-${get('month')}-${get('day')}`;
  return { iso, mes: iso.slice(0, 7) };
}

// Soma vendaValor por distribuidor (customer) + mês
function alertaSomaPorDistMes(rows) {
  const map = new Map();
  for (const r of rows) {
    const dist = (r.customer || r.holding || '').trim();
    const mes  = String(r.anoMes || '').trim();
    if (!dist || !mes) continue;
    const k = dist + '||' + mes;
    map.set(k, (map.get(k) || 0) + Number(r.vendaValor || 0));
  }
  return map;
}

// Distribuidor/mês cujo valor caiu do arquivo anterior para o atual (sumir = cair para 0)
function alertaRegressoes(prevRows, currRows, mesAberto) {
  const prev = alertaSomaPorDistMes(prevRows);
  const curr = alertaSomaPorDistMes(currRows);
  const out = [];
  for (const [k, vPrev] of prev) {
    const vCurr = curr.get(k) || 0;
    if (vPrev - vCurr < ALERTA_REGRESSAO_MIN) continue;
    const [dist, mes] = k.split('||');
    const aberto = mes === mesAberto;
    if (aberto && (vPrev - vCurr) / vPrev <= ALERTA_REGRESSAO_PCT_MES_ABERTO) continue;
    out.push({ dist, mes, aberto, prev: vPrev, curr: vCurr, diff: vCurr - vPrev });
  }
  return out.sort((a, b) => a.diff - b.diff);
}

// Distribuidores cujo valor do mês em aberto não mudou entre o arquivo anterior e o atual
function alertaSemAtualizacao(prevRows, currRows, mesAberto) {
  const prev = alertaSomaPorDistMes(prevRows.filter(r => String(r.anoMes).trim() === mesAberto));
  const curr = alertaSomaPorDistMes(currRows.filter(r => String(r.anoMes).trim() === mesAberto));
  const out = [];
  for (const [k, vCurr] of curr) {
    if (!prev.has(k)) continue;
    if (Math.abs(vCurr - prev.get(k)) < 0.01) out.push({ dist: k.split('||')[0], valor: vCurr });
  }
  return out.sort((a, b) => a.dist.localeCompare(b.dist));
}

// Dias desde a última venda (qualquer mês do arquivo da Batalha Naval) entre minDias e maxDias (inclusive; maxDias null = sem limite); ignora [DESCONTINUADO]
function alertaAtrasos(bnRows, hojeIso, minDias, maxDias) {
  const last = new Map();
  for (const r of bnRows) {
    const name = r.PARTNER_NAME || '';
    const valor = Number(r.VENDA_VALOR_BRUTO || r.VENDA_VALOR || 0);
    if (!name || !r.VENDA_DATA || !valor || /DESCONTINUADO/i.test(name)) continue;
    const d = String(r.VENDA_DATA).slice(0, 10);
    if (!last.has(name) || d > last.get(name)) last.set(name, d);
  }
  const hoje = Date.parse(hojeIso + 'T00:00:00Z');
  const out = [];
  for (const [dist, d] of last) {
    const dias = Math.round((hoje - Date.parse(d + 'T00:00:00Z')) / 86400000);
    if (dias >= minDias && (maxDias == null || dias <= maxDias)) out.push({ dist, ultimaVenda: d, dias });
  }
  return out.sort((a, b) => b.dias - a.dias);
}

// Coleta os alertas de uma indústria. skipFileId: pula se o comparativo atual já foi avisado.
// auto=true: sempre lê o comparativo para controlar o que já foi avisado, mesmo só com "atrasos".
async function alertaColetarTenant(tenant, tipos, cfg, { skipFileId, auto = false } = {}) {
  const drive   = getDriveClient(true);
  const folders = getTenantFolders(tenant);
  const hoje    = alertaHoje();
  const res     = { tenant, erros: [] };

  const precisaComp = tipos.some(t => t !== 'atrasos');
  if (precisaComp || auto) {
    try {
      const { curr, prev } = await dashComparativoPair(drive, folders.comparativo);
      if (!curr) throw new Error('sem arquivos de comparativo');
      res.currFileId = curr.id;
      res.currDate   = extractDateFromName(curr.name).formatted;
      res.currIso    = extractDateFromName(curr.name).iso;
      if (skipFileId && skipFileId === curr.id) { res.jaAvisado = true; return res; }
      if (!precisaComp) return alertaColetarAtrasos(res, drive, folders, hoje, cfg); // só atrasos
      if (!prev) throw new Error('só existe um arquivo de comparativo');
      res.prevDate = extractDateFromName(prev.name).formatted;
      const [currRows, prevRows] = await Promise.all([dashDownloadParse(curr.id), dashDownloadParse(prev.id)]);
      if (tipos.includes('anomalias')) {
        const a = dashCompareAnomalies(prevRows, currRows, DASHBOARD_NO_HOLDING.has(tenant));
        res.anomalias = { gone: a.gone, newH: a.newH };
      }
      if (tipos.includes('regressoes'))     res.regressoes     = alertaRegressoes(prevRows, currRows, hoje.mes);
      if (tipos.includes('semAtualizacao')) res.semAtualizacao = alertaSemAtualizacao(prevRows, currRows, hoje.mes);
    } catch (e) {
      res.erros.push(`Comparativo: ${e.message}`);
    }
  }

  if (tipos.includes('atrasos')) await alertaColetarAtrasos(res, drive, folders, hoje, cfg);
  return res;
}

async function alertaColetarAtrasos(res, drive, folders, hoje, cfg) {
  try {
    if (!folders.batalha) throw new Error('pasta não configurada');
    const files = await dashListXlsx(drive, folders.batalha);
    if (!files.length) throw new Error('sem arquivo');
    const rows = await dashDownloadParse(files[0].id, { sheetName: 'Dados', normalize: false });
    res.atrasos = alertaAtrasos(rows, hoje.iso, cfg.atrasoMinDias, cfg.atrasoMaxDias);
  } catch (e) {
    res.erros.push(`Batalha Naval: ${e.message}`);
  }
  return res;
}

const _brl = v => (v < 0 ? '-' : '') + 'R$ ' + Math.abs(Math.round(v)).toLocaleString('pt-BR');
const _fmtMes = m => { const [y, mm] = m.split('-'); return `${['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'][Number(mm) - 1]}/${y}`; };
const _fmtData = iso => iso.split('-').reverse().join('/');
const alertaFaixaAtraso = cfg => cfg.atrasoMaxDias != null ? `${cfg.atrasoMinDias} a ${cfg.atrasoMaxDias} dias` : `${cfg.atrasoMinDias}+ dias`;
const _corta = (t, n) => t.length > n ? t.slice(0, n - 1) + '…' : t;

function alertaContar(r) {
  return (r.anomalias ? r.anomalias.gone.length + r.anomalias.newH.length : 0)
    + (r.regressoes?.length || 0) + (r.atrasos?.length || 0) + (r.semAtualizacao?.length || 0);
}

// Uma tabela por tipo de alerta, com a indústria na 1ª coluna.
// Retorna { cab, secoes: [{ titulo, colunas, alinhaDir[], linhas[][] }], avisos[] }
function alertaMontarMensagem(resultados, tipos, { titulo, cfg }) {
  const nome = t => TENANT_LABELS[t] || t;
  const secoes = [];
  const add = (tipo, tituloSec, colunas, alinhaDir, linhas, { sempreTitulo = false } = {}) => {
    if (!tipos.includes(tipo) || !linhas.length) return;
    const extra = linhas.length - ALERTA_MAX_LINHAS;
    secoes.push({ titulo: tituloSec, colunas, alinhaDir, linhas: linhas.slice(0, ALERTA_MAX_LINHAS), rodape: extra > 0 ? `… e mais ${extra}` : '', sempreTitulo });
  };

  // Regressões: uma tabela por mês, do mais antigo para o mais recente
  const regs = resultados.flatMap(r => (r.regressoes || []).map(x => ({ ...x, ind: nome(r.tenant) })));
  const mesesReg = [...new Set(regs.map(x => x.mes))].sort();
  for (const mes of mesesReg) {
    const doMes = regs.filter(x => x.mes === mes).sort((a, b) => a.diff - b.diff);
    const total = doMes.reduce((s, x) => s + x.diff, 0);
    add('regressoes', `Regressões de valor — ${_fmtMes(mes)}${doMes[0].aberto ? ' (mês aberto)' : ''} · ${doMes.length} · total ${_brl(total)}`,
      ['Indústria', 'Distribuidor', 'Antes', 'Depois', 'Diferença'], [false, false, true, true, true],
      doMes.map(x => {
        const pct = x.prev > 0 ? ` (${(x.diff / x.prev * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%)` : '';
        return [x.ind, _corta(x.dist, 40), _brl(x.prev), _brl(x.curr), _brl(x.diff) + pct];
      }),
      { sempreTitulo: true });
  }

  add('anomalias', 'Anomalias no comparativo',
    ['Indústria', 'Distribuidor', 'Situação'], [false, false, false],
    resultados.flatMap(r => r.anomalias ? [
      ...r.anomalias.gone.map(d => [nome(r.tenant), _corta(d, 40), 'Saiu']),
      ...r.anomalias.newH.map(d => [nome(r.tenant), _corta(d, 40), 'Entrou']),
    ] : []));

  add('atrasos', `Atraso de vendas (${alertaFaixaAtraso(cfg)})`,
    ['Indústria', 'Distribuidor', 'Última venda', 'Dias'], [false, false, false, true],
    resultados.flatMap(r => (r.atrasos || []).map(x => ({ ...x, ind: nome(r.tenant) })))
      .sort((a, b) => a.ind.localeCompare(b.ind, 'pt-BR') || b.dias - a.dias)
      .map(x => [x.ind, _corta(x.dist, 40), _fmtData(x.ultimaVenda), String(x.dias)]));

  add('semAtualizacao', 'Sem atualização no mês aberto',
    ['Indústria', 'Distribuidor', 'Valor do mês'], [false, false, true],
    resultados.flatMap(r => (r.semAtualizacao || []).map(x => [nome(r.tenant), _corta(x.dist, 40), _brl(x.valor)])));

  const avisos = resultados.flatMap(r => r.erros.map(e => `:warning: ${nome(r.tenant)}: ${e}`));
  const cab = `:rotating_light: *${titulo}* — ${_fmtData(alertaHoje().iso)}`;
  return { cab, secoes, avisos, mostrarTitulo: tipos.length > 1 };
}

function _alertaTabela(colunas, alinhaDir, linhas) {
  const larg = colunas.map((c, i) => Math.max(c.length, ...linhas.map(l => l[i].length)));
  const fmt = l => l.map((c, i) => alinhaDir[i] ? c.padStart(larg[i]) : c.padEnd(larg[i])).join('  ').trimEnd();
  return [fmt(colunas), larg.map(n => '-'.repeat(n)).join('  '), ...linhas.map(fmt)];
}

// Monta as mensagens (até ~8000 caracteres cada); tabelas longas continuam na mensagem seguinte
function alertaPaginar({ cab, secoes, avisos, mostrarTitulo }) {
  const LIMITE = 8000; // Slack aceita até 40k no text; acima de ~8k fica ruim de ler
  const partes = [];
  for (const sec of secoes) {
    const [h1, h2, ...rows] = _alertaTabela(sec.colunas, sec.alinhaDir, sec.linhas);
    const titulo = mostrarTitulo || sec.sempreTitulo ? `*${sec.titulo}*\n` : '';
    let bloco = [];
    let primeiro = true;
    const fecha = () => {
      partes.push((primeiro ? titulo : '') + '```\n' + [h1, h2, ...bloco].join('\n') + '\n```');
      primeiro = false; bloco = [];
    };
    // Cada tabela vira um bloco do Slack (máx. 3000 caracteres): quebra em pedaços menores
    let tam = h1.length + h2.length + 10;
    for (const row of rows) {
      if (bloco.length && tam + row.length + 1 > ALERTA_BLOCO_MAX) { fecha(); tam = h1.length + h2.length + 10; }
      bloco.push(row); tam += row.length + 1;
    }
    if (sec.rodape) bloco.push(sec.rodape);
    if (bloco.length) fecha();
  }
  if (avisos.length) partes.push(avisos.join('\n'));
  if (!partes.length) partes.push(':white_check_mark: Nenhuma ocorrência encontrada.');

  const msgs = [];
  let atual = cab;
  for (const p of partes) {
    const junto = atual + '\n\n' + p;
    if ((junto.length > LIMITE || alertaBlocos(junto).length > 45) && atual !== cab) { msgs.push(atual); atual = p; }
    else atual += '\n\n' + p;
  }
  msgs.push(atual);
  return msgs;
}

const ALERTA_BLOCO_MAX = 2900;

// Converte a mensagem em blocos do Slack: cada trecho de texto e cada tabela (```) num bloco próprio.
// Vários ``` no mesmo "text" confundem o Slack (título vira código e tabela vira texto).
function alertaBlocos(text) {
  const blocos = [];
  const sec = t => blocos.push({ type: 'section', text: { type: 'mrkdwn', text: t } });
  text.split('```').forEach((seg, i) => {
    if (i % 2) { sec('```' + seg.replace(/^\n/, '').replace(/\n$/, '') + '```'); return; }
    let buf = '';
    for (const linha of seg.trim().split('\n')) {
      if (buf && buf.length + linha.length + 1 > ALERTA_BLOCO_MAX) { sec(buf); buf = ''; }
      buf += (buf ? '\n' : '') + linha.slice(0, ALERTA_BLOCO_MAX);
    }
    if (buf.trim()) sec(buf);
  });
  return blocos;
}

async function alertaEnviarSlack(webhookUrl, msgs) {
  if (!webhookUrl) throw new Error('Webhook do Slack não configurado (Alertas Slack → Configuração).');
  for (const text of msgs) {
    const blocks = alertaBlocos(text);
    const r = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.split('\n')[0], blocks }),
    });
    if (!r.ok) throw new Error(`Slack respondeu ${r.status}: ${await r.text()}`);
  }
}

const TENANT_LABELS = {
  bic: 'BIC', asa: 'Asa', bombril: 'Bombril', cicopal: 'Cicopal', fini: 'Fini', fruki: 'Fruki',
  gallo: 'Gallo', gtex: 'Gtex', kibon: 'Kibon', peccin: 'Peccin', unilever: 'Unilever',
  mdias: 'M Dias', mdiassaud: 'M Dias Saudáveis', marilan: 'Marilan',
};

function alertaValidarTipos(tipos) {
  const ok = (Array.isArray(tipos) ? tipos : []).filter(t => ALERTA_TIPOS[t]);
  if (!ok.length) throw new Error('Selecione ao menos um tipo de alerta.');
  return ok;
}

function alertaValidarTenants(tenants) {
  if (!Array.isArray(tenants) || !tenants.length) return DASHBOARD_TENANTS;
  return DASHBOARD_TENANTS.filter(t => tenants.includes(t));
}

// GET /api/alertas/config
app.get('/api/alertas/config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const cfg = await alertaGetCfg();
    res.json({
      tipos: ALERTA_TIPOS,
      autoAtivo: cfg.autoAtivo,
      autoTipos: cfg.autoTipos,
      atrasoMinDias: cfg.atrasoMinDias,
      atrasoMaxDias: cfg.atrasoMaxDias ?? null,
      webhookConfigurado: !!cfg.webhookUrl,
      webhookFinal: cfg.webhookUrl ? '…' + cfg.webhookUrl.slice(-6) : '',
      ultimoAuto: cfg.ultimoAuto || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/alertas/config — { autoAtivo, autoTipos, atrasoMinDias, atrasoMaxDias (null = sem limite), webhookUrl? }
app.put('/api/alertas/config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { autoAtivo, autoTipos, atrasoMinDias, atrasoMaxDias, webhookUrl } = req.body || {};
    const patch = {};
    if (typeof autoAtivo === 'boolean') patch.autoAtivo = autoAtivo;
    if (Array.isArray(autoTipos)) patch.autoTipos = autoTipos.filter(t => ALERTA_TIPOS[t]);
    if (atrasoMinDias !== undefined) {
      const n = Number(atrasoMinDias);
      if (!Number.isInteger(n) || n < 1 || n > 90) return res.status(400).json({ error: 'Dias de atraso deve ser entre 1 e 90.' });
      patch.atrasoMinDias = n;
    }
    if (atrasoMaxDias !== undefined) {
      if (atrasoMaxDias === null || atrasoMaxDias === '') patch.atrasoMaxDias = null;
      else {
        const n = Number(atrasoMaxDias);
        if (!Number.isInteger(n) || n < 1 || n > 365) return res.status(400).json({ error: 'Atraso máximo deve ser entre 1 e 365 dias (ou vazio para sem limite).' });
        patch.atrasoMaxDias = n;
      }
    }
    const cfgAtual = await alertaGetCfg();
    const min = patch.atrasoMinDias ?? cfgAtual.atrasoMinDias;
    const max = 'atrasoMaxDias' in patch ? patch.atrasoMaxDias : cfgAtual.atrasoMaxDias;
    if (max != null && max < min) return res.status(400).json({ error: 'Atraso máximo deve ser maior ou igual ao mínimo.' });
    if (typeof webhookUrl === 'string' && webhookUrl.trim()) {
      if (!/^https:\/\/hooks\.slack\.com\/services\//.test(webhookUrl.trim())) {
        return res.status(400).json({ error: 'URL inválida — deve começar com https://hooks.slack.com/services/' });
      }
      patch.webhookUrl = webhookUrl.trim();
    }
    await alertaSetCfg(patch);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/alertas/disparar — { tipos[], tenants?[], enviar: boolean }  (enviar=false → só prévia)
app.post('/api/alertas/disparar', requireAuth, requireAdmin, async (req, res) => {
  try {
    const tipos   = alertaValidarTipos(req.body?.tipos);
    const tenants = alertaValidarTenants(req.body?.tenants);
    const cfg     = await alertaGetCfg();
    const resultados = await Promise.all(tenants.map(t => alertaColetarTenant(t, tipos, cfg)));
    const msgs = alertaPaginar(alertaMontarMensagem(resultados, tipos, { titulo: 'Alerta BIC System (manual)', cfg }));
    if (req.body?.enviar) await alertaEnviarSlack(cfg.webhookUrl, msgs);
    res.json({
      enviado: !!req.body?.enviar,
      mensagens: msgs,
      resumo: resultados.map(r => ({ tenant: r.tenant, total: alertaContar(r), erros: r.erros })),
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// POST /api/alertas/auto — chamado pelo agendamento diário do monitor (monitor/backend/scripts) (header x-alertas-token)
// Só considera indústrias cujo comparativo mudou desde o último aviso automático.
app.post('/api/alertas/auto', async (req, res) => {
  try {
    const cfg   = await alertaGetCfg();
    const token = req.headers['x-alertas-token'];
    const valido = (process.env.ALERTAS_TOKEN && token === process.env.ALERTAS_TOKEN) || (cfg.autoToken && token === cfg.autoToken);
    if (!valido) return res.status(401).json({ error: 'Token inválido' });

    if (!cfg.autoAtivo || !cfg.autoTipos?.length) {
      return res.json({ enviado: false, motivo: 'Disparo automático desativado' });
    }
    const force = req.query.force === '1';
    const avisados = force ? {} : (cfg.autoArquivos || {});
    const resultados = await Promise.all(DASHBOARD_TENANTS.map(t =>
      alertaColetarTenant(t, cfg.autoTipos, cfg, { skipFileId: avisados[t], auto: true })));
    const novos = resultados.filter(r => !r.jaAvisado);

    const hoje = alertaHoje();
    // Indústria cujo comparativo mais recente não é de hoje: a carga não chegou
    for (const r of novos) {
      if (r.currIso && r.currIso !== hoje.iso) r.erros.push(`Carga de hoje não encontrada (último arquivo: ${r.currDate})`);
    }
    if (!novos.length) {
      return res.json({ enviado: false, motivo: 'Nenhum arquivo novo desde o último aviso' });
    }
    const msgs = alertaPaginar(alertaMontarMensagem(novos, cfg.autoTipos, { titulo: 'Alerta BIC System — carga diária', cfg }));
    await alertaEnviarSlack(cfg.webhookUrl, msgs);

    const autoArquivos = { ...(cfg.autoArquivos || {}) };
    for (const r of novos) if (r.currFileId) autoArquivos[r.tenant] = r.currFileId;
    const ultimoAuto = { ts: new Date().toISOString(), industrias: novos.length, ocorrencias: novos.reduce((s, r) => s + alertaContar(r), 0) };
    await alertaSetCfg({ autoArquivos, ultimoAuto });
    res.json({ enviado: true, ...ultimoAuto });
  } catch (e) {
    try { await alertaSetCfg({ ultimoAuto: { ts: new Date().toISOString(), erro: e.message } }); } catch {}
    res.status(500).json({ error: e.message });
  }
});

// ─── Armazenamento do Drive (Visão Geral, admin) ─────────────────────────────
// Inventário por ambiente/pasta e exclusão manual. Nada é apagado automaticamente.
// Pastas: todas as variáveis <PREFIXO>_GOOGLE_DRIVE_<TIPO>_FOLDER_ID do .env (sem prefixo = BIC).

function armPastas() {
  const out = [];
  for (const [k, v] of Object.entries(process.env)) {
    const m = k.match(/^(?:([A-Z0-9]+)_)?GOOGLE_DRIVE_(?:([A-Z_]+)_)?FOLDER_ID$/);
    if (!m || !v) continue;
    out.push({ ambiente: (m[1] || 'BIC').toLowerCase(), tipo: (m[2] || 'COMPARATIVO').toLowerCase(), id: v });
  }
  return out;
}

async function armListar(drive, q) {
  const files = [];
  let pageToken;
  do {
    const r = await drive.files.list({
      q, pageToken, pageSize: 1000,
      fields: 'nextPageToken, files(id, name, size, createdTime, parents)',
      supportsAllDrives: true, includeItemsFromAllDrives: true, corpora: 'allDrives',
    });
    files.push(...(r.data.files || []));
    pageToken = r.data.nextPageToken;
  } while (pageToken);
  return files;
}

// Itens na lixeira não aparecem na busca por pasta — busca geral e filtra pelos pais
async function armLixeira(drive, folderIds) {
  const set = new Set(folderIds);
  return (await armListar(drive, 'trashed = true')).filter(f => (f.parents || []).some(p => set.has(p)));
}

const armArquivo = f => ({ id: f.id, name: f.name, size: Number(f.size || 0), createdTime: f.createdTime, old: f.name.includes('[OLD]') });

// GET /api/armazenamento — resumo por ambiente (o front pede um ambiente por vez: ?ambiente=)
app.get('/api/armazenamento', requireAuth, requireAdmin, async (req, res) => {
  try {
    const pastas = armPastas();
    const ambientes = [...new Set(pastas.map(p => p.ambiente))].sort();
    const amb = String(req.query.ambiente || '');
    if (!amb) return res.json({ ambientes: ambientes.map(a => ({ id: a, label: TENANT_LABELS[a] || a })) });
    const doAmb = pastas.filter(p => p.ambiente === amb);
    if (!doAmb.length) return res.status(404).json({ error: 'Ambiente não encontrado.' });

    const drive = getDriveClient(true);
    const lixo  = await armLixeira(drive, doAmb.map(p => p.id));
    const resumo = await Promise.all(doAmb.map(async p => {
      const ativos = await armListar(drive, `'${p.id}' in parents and trashed = false`);
      const lix = lixo.filter(f => f.parents.includes(p.id));
      const soma = a => a.reduce((s, f) => s + Number(f.size || 0), 0);
      const datas = ativos.map(f => f.createdTime).sort();
      return {
        tipo: p.tipo,
        arquivos: ativos.length, bytes: soma(ativos),
        old: ativos.filter(f => f.name.includes('[OLD]')).length, oldBytes: soma(ativos.filter(f => f.name.includes('[OLD]'))),
        lixeira: lix.length, lixeiraBytes: soma(lix),
        maisAntigo: datas[0] || null, maisNovo: datas.at(-1) || null,
      };
    }));
    res.json({ ambiente: amb, label: TENANT_LABELS[amb] || amb, pastas: resumo.sort((a, b) => b.bytes - a.bytes) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/armazenamento/arquivos?ambiente=&tipo=&lixeira=1 — arquivos de uma pasta (mais antigos primeiro)
app.get('/api/armazenamento/arquivos', requireAuth, requireAdmin, async (req, res) => {
  try {
    const p = armPastas().find(x => x.ambiente === req.query.ambiente && x.tipo === req.query.tipo);
    if (!p) return res.status(404).json({ error: 'Pasta não encontrada.' });
    const drive = getDriveClient(true);
    const files = req.query.lixeira === '1'
      ? await armLixeira(drive, [p.id])
      : await armListar(drive, `'${p.id}' in parents and trashed = false`);
    res.json({ arquivos: files.map(armArquivo).sort((a, b) => a.createdTime.localeCompare(b.createdTime)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/armazenamento/excluir — { ids[], definitivo } · só arquivos das pastas configuradas
app.post('/api/armazenamento/excluir', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))] : [];
    const definitivo = req.body?.definitivo === true;
    if (!ids.length) return res.status(400).json({ error: 'Nenhum arquivo selecionado.' });
    if (ids.length > 2000) return res.status(400).json({ error: 'Máximo de 2000 arquivos por vez.' });

    const permitidas = new Set(armPastas().map(p => p.id));
    const drive = getDriveClient(false);
    const ok = [], erros = [];
    const fila = [...ids];
    const worker = async () => {
      for (let id = fila.shift(); id; id = fila.shift()) {
        try {
          const f = (await drive.files.get({ fileId: id, fields: 'id, name, size, parents', supportsAllDrives: true })).data;
          if (!(f.parents || []).some(p => permitidas.has(p))) throw new Error('fora das pastas do sistema');
          if (definitivo) await drive.files.delete({ fileId: id, supportsAllDrives: true });
          else await drive.files.update({ fileId: id, requestBody: { trashed: true }, supportsAllDrives: true });
          ok.push({ id, name: f.name, size: Number(f.size || 0) });
        } catch (e) {
          erros.push({ id, erro: e.message });
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    console.log(`[Armazenamento] ${req.user?.email || '?'} ${definitivo ? 'excluiu definitivamente' : 'mandou para a lixeira'} ${ok.length} arquivo(s); ${erros.length} erro(s).`);
    res.json({ excluidos: ok.length, bytes: ok.reduce((s, f) => s + f.size, 0), erros });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// SPA fallback — qualquer rota desconhecida serve o index.html (requer auth)
app.get('*', (req, res) => {
  const token = req.cookies?.token;
  if (!token) return res.redirect('/login');
  try {
    jwt.verify(token, JWT_SECRET);
    res.sendFile(path.join(__dirname, '..', 'index.html'));
  } catch {
    res.clearCookie('token').redirect('/login');
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`BIC Portal rodando em http://localhost:${PORT}`);
  console.log(`Acesso na rede: http://<SEU_IP_LOCAL>:${PORT}`);
});
