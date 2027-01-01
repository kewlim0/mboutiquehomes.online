require('dotenv').config(process.env.ENV_FILE ? { path: process.env.ENV_FILE } : undefined);
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const repo = require('./repo');
const rentals = require('./rentals');
const upcoming = require('./upcoming');
const v = require('./validate');
const leads = require('./leads');
const explore = require('./explore');
const stats = require('./stats');

const isProd = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;
const COOKIE = 'luxe_admin';
const SESSION_HOURS = 12;                 // signed in on a device that is not remembered
const REMEMBER_DAYS = 30;                 // "remember this device" on the sign-in page

// REMOTE_DB=1 means this copy of the app is connected to the LIVE database (through an SSH tunnel).
// Uploaded images are stored on this machine's disk, not on the live server, so uploads are disabled
// in that mode to avoid live listings pointing at files that only exist locally.
const REMOTE_DB = process.env.REMOTE_DB === '1';

if (!process.env.JWT_SECRET) {
  console.warn('⚠ 未设置 JWT_SECRET，后台登录不可用。请运行 npm run set-admin');
}

const app = express();
app.set('trust proxy', 1); // behind nginx on the VPS
// CSP is off because the pages load Tailwind / FontAwesome / fonts from CDNs and use inline handlers.
app.use(helmet({ contentSecurityPolicy: false }));
const jsonSmall = express.json({ limit: '200kb' }), jsonBig = express.json({ limit: '3mb' });
app.use((req, res, next) => (req.path === '/api/admin/upcoming-import' ? jsonBig : jsonSmall)(req, res, next));   // a file with thousands of owners is bigger than a normal form
app.use(cookieParser());

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- public API ----------
app.get('/api/content', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await repo.getContent());
}));

// ---------- ad landing page form ----------
const leadLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 6, standardHeaders: true, legacyHeaders: false,
  message: { error: '提交太多次了，请稍后再试' } });
app.post('/api/lead', leadLimiter, wrap(async (req, res) => {
  const origin = req.get('origin');
  if (origin && new URL(origin).host !== req.get('host')) return res.status(403).json({ error: '来源不被允许' });
  try {
    const { id } = await leads.addLead(req.body, req);
    res.json({ ok: true, id });
  } catch (e) {
    if (e instanceof leads.LeadError) return e.message === 'spam' ? res.json({ ok: true }) : res.status(400).json({ error: e.message });
    throw e;
  }
}));

// ---------- admin auth ----------
// Who is signed in? Reads the session cookie, then checks the admin still exists and is active in the database,
// so disabling or deleting an admin cuts off their open session immediately.
async function currentAdmin(req) {
  try {
    const { sub } = jwt.verify(req.cookies[COOKIE], process.env.JWT_SECRET);
    const admin = await repo.getAdmin(Number(sub));
    return admin && admin.active ? admin : null;
  } catch (e) {
    return null; // no / invalid cookie, or the database is not reachable
  }
}

const requireAdmin = wrap(async (req, res, next) => {
  const admin = await currentAdmin(req);
  if (!admin) return res.status(401).json({ error: '请先登录' });
  req.admin = admin;
  next();
});

const dbStatus = require('./db-status');

const requireOwner = (req, res, next) => (
  req.admin && req.admin.owner ? next() : res.status(403).json({ error: '只有所有者可以管理其他管理员' })
);

// Reject cross-site writes (cookies are also SameSite=Strict)
function sameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin && new URL(origin).host !== req.get('host')) {
    return res.status(403).json({ error: '来源不被允许' });
  }
  next();
}

// A 6-digit passcode has only 1,000,000 combinations, so guessing is limited hard (failed attempts only):
//  - per IP:  5 wrong tries / 15 minutes
//  - overall: 15 wrong tries / hour across ALL IPs (stops attackers who rotate addresses)
// The limits are held in memory and reset when the app restarts.
const limitOpts = { standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true };
const ipLoginLimiter = rateLimit({
  ...limitOpts,
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: { error: '输错次数太多，请 15 分钟后再试' },
});
const globalLoginLimiter = rateLimit({
  ...limitOpts,
  windowMs: 60 * 60 * 1000,
  limit: 15,
  keyGenerator: () => 'all-visitors',
  message: { error: '后台因多次输错已暂时锁定，请 1 小时后再试' },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Each admin has their own passcode: the one that matches tells us who is signing in.
app.post('/api/admin/login', sameOrigin, ipLoginLimiter, globalLoginLimiter, wrap(async (req, res) => {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ error: '服务器还没设置登录密钥，请在服务器上运行 npm run set-admin' });
  }
  const passcode = String((req.body && req.body.passcode) ?? '');
  if (!/^\d{6}$/.test(passcode)) return res.status(400).json({ error: '请输入 6 位数字密码' });

  const admins = await repo.getAdminsWithHash({ activeOnly: true });
  const everyone = await repo.listAdmins();
  if (everyone.length === 0) {
    return res.status(503).json({ error: '后台密码尚未设置，请在服务器上运行 npm run set-admin' });
  }

  let who = null;
  for (const a of admins) {
    if (await bcrypt.compare(passcode, a.hash)) { who = a; break; }
  }
  if (!who) {
    await sleep(600); // slows down automated guessing
    return res.status(401).json({ error: '密码不对，请再试一次' });
  }

  await repo.touchAdminLogin(who.id);
  const hours = req.body && req.body.remember === true ? REMEMBER_DAYS * 24 : SESSION_HOURS;
  const token = jwt.sign({ sub: String(who.id) }, process.env.JWT_SECRET, { expiresIn: `${hours}h` });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: isProd,
    maxAge: hours * 3600 * 1000,
  });
  res.json({ ok: true });
}));

app.post('/api/admin/logout', sameOrigin, (req, res) => {
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({ ok: true, remoteDb: REMOTE_DB, admin: { id: req.admin.id, name: req.admin.name, owner: req.admin.owner } });
});

// ---------- admin API (login required) ----------
const admin = express.Router();
admin.use(sameOrigin, requireAdmin);

const idParam = (req) => Number.parseInt(req.params.id, 10);
const notFound = (res) => res.status(404).json({ error: '找不到这条记录' });

// ----- managing admins (owner), changing your own passcode (everyone) -----
const bcryptCost = 12;

async function passcodeInUse(code, exceptId) {
  const all = await repo.getAdminsWithHash();
  for (const a of all) {
    if (a.id !== exceptId && await bcrypt.compare(code, a.hash)) return true;
  }
  return false;
}

admin.get('/admins', requireOwner, wrap(async (req, res) => {
  res.json({ admins: await repo.listAdmins() });
}));

admin.post('/admins', requireOwner, wrap(async (req, res) => {
  const name = v.adminName(req.body && req.body.name);
  const code = v.passcode(req.body && req.body.passcode);
  if (await passcodeInUse(code)) return res.status(400).json({ error: '这个密码已经有人在用，请换一个' });
  const id = await repo.createAdmin(name, await bcrypt.hash(code, bcryptCost));
  res.status(201).json({ id });
}));

admin.put('/admins/:id', requireOwner, wrap(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const target = await repo.getAdmin(id);
  if (!target) return notFound(res);
  const fields = {};
  if (req.body && 'name' in req.body) fields.name = v.adminName(req.body.name);
  if (req.body && 'active' in req.body) {
    if (typeof req.body.active !== 'boolean') return res.status(400).json({ error: '参数不正确' });
    if (!req.body.active && (target.owner || target.id === req.admin.id)) {
      return res.status(400).json({ error: '不能停用所有者或你自己的账号' });
    }
    fields.active = req.body.active;
  }
  await repo.updateAdmin(id, fields);
  res.json({ ok: true });
}));

admin.delete('/admins/:id', requireOwner, wrap(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const target = await repo.getAdmin(id);
  if (!target) return notFound(res);
  if (target.owner || target.id === req.admin.id) return res.status(400).json({ error: '不能删除所有者或你自己的账号' });
  await repo.deleteAdmin(id);
  res.json({ ok: true });
}));

// The owner can set anybody's passcode; everybody else can only change their own, and must give the current one.
admin.put('/admins/:id/passcode', wrap(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const isSelf = id === req.admin.id;
  if (!isSelf && !req.admin.owner) return res.status(403).json({ error: '只能修改自己的密码' });

  const target = (await repo.getAdminsWithHash()).find((a) => a.id === id);
  if (!target) return notFound(res);

  if (isSelf) {
    const current = String((req.body && req.body.currentPasscode) ?? '');
    if (!/^\d{6}$/.test(current) || !(await bcrypt.compare(current, target.hash))) {
      await sleep(600);
      return res.status(403).json({ error: '当前密码不对' });
    }
  }
  const code = v.passcode(req.body && req.body.passcode, '新密码');
  if (await passcodeInUse(code, id)) return res.status(400).json({ error: '这个密码已经有人在用，请换一个' });
  await repo.setAdminPasscode(id, await bcrypt.hash(code, bcryptCost));
  res.json({ ok: true });
}));

// ----- scheduled hero banners (which picture shows depends on date and day/night, GMT+8) -----
admin.get('/hero-banners', wrap(async (req, res) => {
  res.json({ banners: await repo.listHeroBanners() });
}));
admin.post('/hero-banners', wrap(async (req, res) => {
  res.status(201).json({ id: await repo.createHeroBanner(v.heroBanner(req.body)) });
}));
admin.put('/hero-banners/:id', wrap(async (req, res) => {
  (await repo.updateHeroBanner(idParam(req), v.heroBanner(req.body))) ? res.json({ ok: true }) : notFound(res);
}));
admin.delete('/hero-banners/:id', wrap(async (req, res) => {
  (await repo.deleteHeroBanner(idParam(req))) ? res.json({ ok: true }) : notFound(res);
}));

admin.put('/hero', wrap(async (req, res) => {
  await repo.setHero(v.image(req.body && req.body.img, '横幅照片'));
  res.json({ ok: true });
}));

admin.get('/owner-phones', wrap(async (req, res) => {
  noStore(res);
  res.json({ phones: await repo.getOwnerPhones() });
}));

admin.post('/properties', wrap(async (req, res) => {
  res.status(201).json({ id: await repo.createProperty(v.property(req.body)) });
}));
// drag-and-drop in the dashboard: the listing ids in the order they should be shown (must come before /properties/:id)
admin.put('/properties/order', wrap(async (req, res) => {
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((n) => Number.isInteger(n) && n > 0) || new Set(ids).size !== ids.length) {
    throw new v.HttpError(400, '排序数据无效');
  }
  res.json({ ok: true, order: await repo.setPropertyOrder(ids) });
}));
admin.put('/properties/:id', wrap(async (req, res) => {
  (await repo.updateProperty(idParam(req), v.property(req.body))) ? res.json({ ok: true }) : notFound(res);
}));
admin.delete('/properties/:id', wrap(async (req, res) => {
  (await repo.deleteProperty(idParam(req))) ? res.json({ ok: true }) : notFound(res);
}));

// health report for the /db page (owner only, read-only)
admin.get('/db-status', requireOwner, wrap(async (req, res) => {
  noStore(res);
  res.json(await dbStatus.collect(require('./db'), { uploadDir: repo.UPLOAD_DIR, remoteDb: REMOTE_DB }));
}));

// SIM / phone lines for /tracker/ (any signed-in admin)
admin.get('/sims', wrap(async (req, res) => { noStore(res); res.json({ sims: await repo.listSims() }); }));
admin.post('/sims', wrap(async (req, res) => { res.status(201).json({ sim: await repo.createSim(v.sim(req.body)) }); }));
admin.put('/sims/:id', wrap(async (req, res) => {
  const sim = await repo.updateSim(idParam(req), v.sim(req.body));
  sim ? res.json({ sim }) : notFound(res);
}));
admin.delete('/sims/:id', wrap(async (req, res) => {
  (await repo.deleteSim(idParam(req))) ? res.json({ ok: true }) : notFound(res);
}));

// Owners to follow up for /tracker/upcoming/ (any signed-in admin)
admin.get('/upcoming', wrap(async (req, res) => { noStore(res); res.json(await upcoming.listAll()); }));
admin.post('/upcoming', wrap(async (req, res) => { res.status(201).json({ owner: await upcoming.create(upcoming.owner(req.body)) }); }));
admin.put('/upcoming/:id', wrap(async (req, res) => {
  const o = await upcoming.update(idParam(req), upcoming.owner(req.body));
  o ? res.json({ owner: o }) : notFound(res);
}));
admin.post('/upcoming-projects', wrap(async (req, res) => { res.status(201).json({ project: await upcoming.createProject(upcoming.project(req.body)) }); }));
admin.put('/upcoming-projects/:id', wrap(async (req, res) => {
  const p = await upcoming.updateProject(idParam(req), upcoming.project(req.body));
  p ? res.json({ project: p }) : notFound(res);
}));
admin.delete('/upcoming-projects/:id', wrap(async (req, res) => { (await upcoming.removeProject(idParam(req))) ? res.json({ ok: true }) : notFound(res); }));
admin.post('/upcoming-import', wrap(async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  res.json(await upcoming.importRows(Number(b.projectId), b.rows, ['update', 'replace'].includes(b.mode) ? b.mode : 'skip'));
}));
admin.post('/upcoming/:id/followed', wrap(async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
  const o = await upcoming.markFollowed(idParam(req), { nextFollowup: upcoming.dateOrNull(b.nextFollowup, '下次跟进日'), note });
  o ? res.json({ owner: o }) : notFound(res);
}));
admin.delete('/upcoming/:id', wrap(async (req, res) => { (await upcoming.remove(idParam(req))) ? res.json({ ok: true }) : notFound(res); }));

// Rental units, tenants and monthly bills for /tracker/bill/ and /tracker/tenants/ (any signed-in admin)
admin.get('/rentals', wrap(async (req, res) => { noStore(res); res.json(await rentals.listAll()); }));
admin.post('/rental-units', wrap(async (req, res) => { res.status(201).json({ unit: await rentals.createUnit(rentals.unit(req.body)) }); }));
admin.put('/rental-units/:id', wrap(async (req, res) => {
  const unit = await rentals.updateUnit(idParam(req), rentals.unit(req.body));
  unit ? res.json({ unit }) : notFound(res);
}));
admin.delete('/rental-units/:id', wrap(async (req, res) => { (await rentals.deleteUnit(idParam(req))) ? res.json({ ok: true }) : notFound(res); }));
admin.post('/rental-tenants', wrap(async (req, res) => { res.status(201).json({ tenant: await rentals.createTenant(rentals.tenant(req.body)) }); }));
admin.put('/rental-tenants/:id', wrap(async (req, res) => {
  const tenant = await rentals.updateTenant(idParam(req), rentals.tenant(req.body));
  tenant ? res.json({ tenant }) : notFound(res);
}));
admin.delete('/rental-tenants/:id', wrap(async (req, res) => { (await rentals.deleteTenant(idParam(req))) ? res.json({ ok: true }) : notFound(res); }));
admin.post('/rental-bills', wrap(async (req, res) => { res.status(201).json({ bill: await rentals.createBill(rentals.bill(req.body)) }); }));
admin.put('/rental-bills/:id', wrap(async (req, res) => {
  const bill = await rentals.updateBill(idParam(req), rentals.bill(req.body));
  bill ? res.json({ bill }) : notFound(res);
}));
admin.delete('/rental-bills/:id', wrap(async (req, res) => { (await rentals.deleteBill(idParam(req))) ? res.json({ ok: true }) : notFound(res); }));
admin.put('/rental-bills/:id/received', wrap(async (req, res) => {
  const bill = await rentals.setBillReceived(idParam(req), !!(req.body && req.body.received));
  bill ? res.json({ bill }) : notFound(res);
}));
admin.put('/rental-items/:id/status', wrap(async (req, res) => {
  const bill = await rentals.setItemStatus(idParam(req), req.body && req.body.status);
  bill ? res.json({ bill }) : notFound(res);
}));

// Tenancy agreement of a unit: upload (PDF or a photo), view, remove. Admin only; the files are not reachable any other way.
fs.mkdirSync(rentals.AGREEMENT_DIR, { recursive: true });
const agreementUpload = multer({
  storage: multer.diskStorage({
    destination: rentals.AGREEMENT_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(18).toString('hex') + '.tmp'),
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});
// the real type, from the first bytes (the type the browser reports can be faked)
function detectAgreementType(file) {
  const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(1032); const n = fs.readSync(fd, b, 0, 1032, 0); fs.closeSync(fd);
  const head = b.subarray(0, n);
  if (head.includes(Buffer.from('%PDF-')) && head.indexOf('%PDF-') < 1024) return { ext: 'pdf', type: 'application/pdf' };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' };
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', type: 'image/png' };
  if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP') return { ext: 'webp', type: 'image/webp' };
  return null;
}
admin.post('/rental-units/:id/agreement', (req, res, next) => {
  if (REMOTE_DB) return res.status(403).json({ error: '当前连接的是线上数据库，本地不能上传合同（文件只会存在你的电脑里）。请到线上后台上传。' });
  next();
}, agreementUpload.single('file'), wrap(async (req, res) => {
  const unitId = idParam(req);
  if (!req.file) return res.status(400).json({ error: '没有收到文件' });
  const drop = () => fs.unlink(req.file.path, () => {});
  const kind = detectAgreementType(req.file.path);
  if (!kind) { drop(); return res.status(400).json({ error: '只支持 PDF，或 JPG / PNG / WebP 照片' }); }
  if (!(await rentals.agreementRow(unitId))) { drop(); return notFound(res); }
  const finalName = req.file.filename.replace(/\.tmp$/, '.' + kind.ext);
  fs.renameSync(req.file.path, path.join(rentals.AGREEMENT_DIR, finalName));
  // browsers send the name as latin1 bytes: turn it back so Chinese file names survive
  let name = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 150) || ('tenancy-agreement.' + kind.ext);
  if (!/\.[A-Za-z0-9]{2,5}$/.test(name)) name += '.' + kind.ext;
  const unit = await rentals.setAgreement(unitId, { file: finalName, name, type: kind.type, size: req.file.size });
  res.status(201).json({ unit });
}));
admin.get('/rental-units/:id/agreement', wrap(async (req, res) => {
  const a = await rentals.getAgreement(idParam(req));
  if (!a || !fs.existsSync(a.file)) return notFound(res);
  noStore(res);
  res.set({ 'Content-Type': a.type, 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(a.name)}`, 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox" });
  res.sendFile(a.file);
}));
admin.delete('/rental-units/:id/agreement', wrap(async (req, res) => {
  const unit = await rentals.clearAgreement(idParam(req));
  unit ? res.json({ unit }) : notFound(res);
}));

// Passport photos of a unit: any number per unit (the page sends them one after the other, several at once from the photo picker).
// Admin only; stored in private-files/passports (not under uploads/ or public/) and only handed out by the routes below.
fs.mkdirSync(rentals.PASSPORT_DIR, { recursive: true });
const passportUpload = multer({
  storage: multer.diskStorage({
    destination: rentals.PASSPORT_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(18).toString('hex') + (file.fieldname === 'thumb' ? '.thumb.tmp' : '.tmp')),
  }),
  limits: { fileSize: 15 * 1024 * 1024, files: 2 },
}).fields([{ name: 'file', maxCount: 1 }, { name: 'thumb', maxCount: 1 }]);   // thumb = a small JPEG made by the browser so the gallery loads fast
admin.post('/rental-units/:id/passports', (req, res, next) => {
  if (REMOTE_DB) return res.status(403).json({ error: '当前连接的是线上数据库，本地不能上传护照照片（文件只会存在你的电脑里）。请到线上后台上传。' });
  next();
}, passportUpload, wrap(async (req, res) => {
  const unitId = idParam(req);
  const f = req.files && req.files.file && req.files.file[0];
  const t = req.files && req.files.thumb && req.files.thumb[0];
  const dropAll = () => { for (const x of [f, t]) if (x) fs.unlink(x.path, () => {}); };
  if (!f) { dropAll(); return res.status(400).json({ error: '没有收到照片' }); }
  const kind = detectAgreementType(f.path);
  if (!kind || kind.ext === 'pdf') { dropAll(); return res.status(400).json({ error: '护照只支持 JPG / PNG / WebP 照片（iPhone 的 HEIC 请先改成「兼容性最佳」或转成 JPG）' }); }
  if (!(await rentals.agreementRow(unitId))) { dropAll(); return notFound(res); }
  if ((await rentals.passportCount(unitId)) >= rentals.MAX_PASSPORTS_PER_UNIT) { dropAll(); return res.status(400).json({ error: `每个单位最多 ${rentals.MAX_PASSPORTS_PER_UNIT} 张护照照片` }); }
  const base = f.filename.replace(/\.tmp$/, '');
  const finalName = base + '.' + kind.ext;
  fs.renameSync(f.path, path.join(rentals.PASSPORT_DIR, finalName));
  // the thumbnail must really be a small JPEG, otherwise it is simply dropped and the gallery falls back to the full photo
  let thumbName = null;
  if (t) {
    let ok = false;
    try { const fd = fs.openSync(t.path, 'r'); const b = Buffer.alloc(3); fs.readSync(fd, b, 0, 3, 0); fs.closeSync(fd); ok = t.size <= 400 * 1024 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff; } catch (e) { ok = false; }
    if (ok) { thumbName = base + '.thumb.jpg'; fs.renameSync(t.path, path.join(rentals.PASSPORT_DIR, thumbName)); } else fs.unlink(t.path, () => {});
  }
  let name = Buffer.from(f.originalname || '', 'latin1').toString('utf8').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 150) || ('passport.' + kind.ext);
  if (!/\.[A-Za-z0-9]{2,5}$/.test(name)) name += '.' + kind.ext;
  const unit = await rentals.addPassport(unitId, { file: finalName, thumb: thumbName, name, type: kind.type, size: f.size });
  res.status(201).json({ unit });
}));
admin.get('/rental-units/:id/passports/:pid', wrap(async (req, res) => {
  const pid = Number.parseInt(req.params.pid, 10);
  const p = Number.isInteger(pid) && pid > 0 ? await rentals.getPassport(idParam(req), pid) : null;
  if (!p) return notFound(res);
  const useThumb = req.query.thumb === '1' && p.thumb && fs.existsSync(p.thumb);
  const file = useThumb ? p.thumb : p.file;
  if (!fs.existsSync(file)) return notFound(res);
  noStore(res);
  res.set({ 'Content-Type': useThumb ? 'image/jpeg' : p.type, 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(p.name)}`, 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'" });
  res.sendFile(file);
}));
admin.delete('/rental-units/:id/passports/:pid', wrap(async (req, res) => {
  const pid = Number.parseInt(req.params.pid, 10);
  const unit = Number.isInteger(pid) && pid > 0 ? await rentals.deletePassport(idParam(req), pid) : null;
  unit ? res.json({ unit }) : notFound(res);
}));

// Floor-plan PDFs of an Upcoming Listing project: upload (PDF only), view, remove. Admin only; the files are not reachable any other way.
fs.mkdirSync(upcoming.FLOORPLAN_DIR, { recursive: true });
const floorplanUpload = multer({
  storage: multer.diskStorage({
    destination: upcoming.FLOORPLAN_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(18).toString('hex') + '.tmp'),
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});
admin.post('/upcoming-projects/:id/files', (req, res, next) => {
  if (REMOTE_DB) return res.status(403).json({ error: '当前连接的是线上数据库，本地不能上传 PDF（文件只会存在你的电脑里）。请到线上后台上传。' });
  next();
}, floorplanUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有收到文件' });
  const drop = () => fs.unlink(req.file.path, () => {});
  const kind = detectAgreementType(req.file.path);   // the real type from the first bytes (the one the browser reports can be faked)
  if (!kind || kind.ext !== 'pdf') { drop(); return res.status(400).json({ error: '只支持 PDF 文件' }); }
  const finalName = req.file.filename.replace(/\.tmp$/, '.pdf');
  const dest = path.join(upcoming.FLOORPLAN_DIR, finalName);
  fs.renameSync(req.file.path, dest);
  // browsers send the name as latin1 bytes: turn it back so Chinese file names survive
  let name = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 150) || 'floor-plan.pdf';
  if (!/\.pdf$/i.test(name)) name += '.pdf';
  let file;
  try { file = await upcoming.addFile(idParam(req), { file: finalName, name, size: req.file.size }); }
  catch (err) { fs.unlink(dest, () => {}); throw err; }
  if (!file) { fs.unlink(dest, () => {}); return notFound(res); }
  res.status(201).json({ file });
}));
admin.get('/upcoming-files/:id', wrap(async (req, res) => {
  const f = await upcoming.getFile(idParam(req));
  if (!f || !fs.existsSync(f.file)) return notFound(res);
  noStore(res);
  res.set({ 'Content-Type': 'application/pdf', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'" });
  res.sendFile(f.file);
}));
admin.delete('/upcoming-files/:id', wrap(async (req, res) => { (await upcoming.removeFile(idParam(req))) ? res.json({ ok: true }) : notFound(res); }));

admin.post('/team', wrap(async (req, res) => {
  res.status(201).json({ id: await repo.createTeamMember(v.teamMember(req.body)) });
}));
admin.put('/team/:id', wrap(async (req, res) => {
  (await repo.updateTeamMember(idParam(req), v.teamMember(req.body))) ? res.json({ ok: true }) : notFound(res);
}));
admin.delete('/team/:id', wrap(async (req, res) => {
  (await repo.deleteTeamMember(idParam(req))) ? res.json({ ok: true }) : notFound(res);
}));

// Image upload: stored in /uploads, the response gives the path to save in the database.
fs.mkdirSync(repo.UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: repo.UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + '.tmp'),
  }),
  limits: { fileSize: 6 * 1024 * 1024, files: 1 },
});

// Decide the real image type from the file's first bytes (the browser-supplied type can be faked)
function detectImageExt(file) {
  const b = fs.readFileSync(file, { flag: 'r' }).subarray(0, 12);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'webp';
  if (b.subarray(0, 4).toString() === 'GIF8') return 'gif';
  return null;
}

admin.post('/upload', (req, res, next) => {
  if (REMOTE_DB) {
    return res.status(403).json({ error: '当前连接的是线上数据库，本地不能上传图片（图片只会存在你的电脑里，线上会变成破图）。请到线上后台上传，或粘贴图片链接。' });
  }
  next();
}, upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有收到图片' });
  const ext = detectImageExt(req.file.path);
  if (!ext) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: '只支持 JPG、PNG、WebP、GIF 图片' });
  }
  const finalName = req.file.filename.replace(/\.tmp$/, '.' + ext);
  fs.renameSync(req.file.path, path.join(repo.UPLOAD_DIR, finalName));
  res.status(201).json({ url: `uploads/${finalName}` });
});

// Video upload: any phone video; the server converts it to MP4 in the background and the page asks for the progress.
const videos = require('./videos');
const videoUpload = multer({
  storage: multer.diskStorage({
    destination: videos.TMP_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + '.upload'),
  }),
  limits: { fileSize: 300 * 1024 * 1024, files: 1 },
});
admin.post('/upload-video', (req, res, next) => {
  if (REMOTE_DB) {
    return res.status(403).json({ error: '当前连接的是线上数据库，本地不能上传视频。请到线上后台上传。' });
  }
  videos.isAvailable().then((ok) => (ok ? next() : res.status(503).json({ error: '服务器还没有安装视频转换工具（ffmpeg），暂时不能上传视频。' })), next);
}, videoUpload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有收到视频' });
  res.status(202).json({ jobId: videos.submit(req.file.path) });
});
admin.get('/video-jobs/:id', (req, res) => {
  const st = /^[a-f0-9]{24}$/.test(req.params.id) ? videos.status(req.params.id) : null;
  st ? res.json(st) : res.status(404).json({ error: '找不到这个视频任务（可能服务器重启过，请重新上传）' });
});

// public listing data for /CH/explore (no agent names, source links or photos, see explore.js)
app.get('/api/explore/list', (req, res) => explore.send(req, res, explore.list(req.query)));
app.get('/api/explore/pins', (req, res) => explore.send(req, res, explore.pins(req.query)));
app.get('/api/explore/group', (req, res) => explore.send(req, res, explore.group(req.query)));
app.get('/api/explore/item', (req, res) => explore.send(req, res, explore.item(req.query.id)));
app.get('/api/explore/places', (req, res) => explore.send(req, res, explore.places()));
app.get('/api/explore/route', wrap(async (req, res) => {
  const d = await explore.route(req.query, req.ip);
  if (d.error) return res.status(d.error === 'not found' ? 404 : 503).set('Cache-Control', 'no-store').json(d);
  explore.send(req, res, d);
}));
// visit statistics for malaianjiashouji.com (stats.js): the page reports what is opened and tapped; a signed-in admin's
// own visits are left out. The report is read by malaianjiashouji.com/admin.
const statLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: false, legacyHeaders: false, message: '' });
const STAT_ORIGIN = /^https:\/\/(?:www\.)?(?:malaianjiashouji\.com|mboutiquehomes\.online)$|^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;
app.post('/api/explore/t', statLimiter, express.text({ type: 'text/plain', limit: '20kb' }), (req, res) => {   // sendBeacon can only send text
  const origin = req.get('origin');
  if (typeof req.body === 'string') { try { req.body = JSON.parse(req.body); } catch { req.body = null; } }
  let admin = false;
  try { admin = !!jwt.verify(req.cookies[COOKIE], process.env.JWT_SECRET); } catch { admin = false; }
  if ((!origin || STAT_ORIGIN.test(origin)) && !admin) stats.record(req, req.body);
  res.status(204).end();
});
app.get('/api/explore/admin/stats', sameOrigin, requireAdmin, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await stats.report(req.query));
}));
const duel = require('./duel');
app.get('/api/explore/admin/duel', sameOrigin, requireAdmin, (req, res) => res.set('Cache-Control', 'no-store').json(duel.deck(req.query)));
app.get('/api/explore/admin/duel/matches', sameOrigin, requireAdmin, (req, res) => res.set('Cache-Control', 'no-store').json(duel.matches()));
app.post('/api/explore/admin/duel/matches', sameOrigin, requireAdmin, express.json({ limit: '2kb' }), (req, res) => { const r = duel.save(req.body); res.status(r.error ? 400 : 200).json(r); });
app.post('/api/explore/admin/duel/remove', sameOrigin, requireAdmin, express.json({ limit: '2kb' }), (req, res) => res.json(duel.remove(req.body)));
// 收录房源 (addlisting.js): the admin pastes an iProperty link in the developer view of malaianjiashouji.com
const addListing = require('./addlisting');
app.post('/api/explore/admin/add', sameOrigin, requireAdmin, express.json({ limit: '4kb' }), (req, res) => {
  const d = addListing.start(req.body && req.body.url);
  res.status(d.error ? 400 : 202).set('Cache-Control', 'no-store').json(d);
});
app.get('/api/explore/admin/add/:job', sameOrigin, requireAdmin, (req, res) => {
  const d = addListing.status(req.params.job);
  d ? res.set('Cache-Control', 'no-store').json(d) : res.status(404).json({ error: '找不到这个收录任务（服务器可能重启过）' });
});
// 路程对比 (trip.js): the admin, or the video maker on the Pi with its own key (these two answers only)
const trip = require('./trip');
const tripLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: false, legacyHeaders: false, message: { error: 'busy' } });
const adminOrTripKey = (req, res, next) => (trip.keyOk(req) ? next() : requireAdmin(req, res, next));
app.get('/api/explore/admin/trip', tripLimiter, sameOrigin, adminOrTripKey, wrap(async (req, res) => {
  const d = await trip.trip(req.query);
  res.status(d.error ? (d.error === 'route' ? 503 : 404) : 200).set('Cache-Control', 'no-store').json(d);
}));
app.get('/api/explore/admin/trip/find', tripLimiter, sameOrigin, adminOrTripKey, (req, res) => res.set('Cache-Control', 'no-store').json(trip.find(req.query)));
app.post('/api/explore/admin/trip/video', tripLimiter, sameOrigin, adminOrTripKey, express.json({ limit: '2kb' }), wrap(async (req, res) => {
  const d = await trip.video(req.body);
  res.status(d.error ? (d.error === 'busy' ? 429 : d.error === 'route' ? 503 : 404) : 202).set('Cache-Control', 'no-store').json(d);
}));
app.get('/api/explore/admin/trip/video/:id', sameOrigin, adminOrTripKey, (req, res) => {
  if (req.query.file !== undefined) { const f = trip.file(req.params.id); return f ? res.set('Cache-Control', 'no-store').download(f, '路程对比-' + req.params.id + '.mp4') : res.status(404).json({ error: 'not ready' }); }
  const d = trip.status(req.params.id); res.status(d.error ? 404 : 200).set('Cache-Control', 'no-store').json(d);
});
app.post('/api/explore/admin/trip/share', tripLimiter, sameOrigin, adminOrTripKey, express.json({ limit: '2kb' }), wrap(async (req, res) => {
  const d = await trip.share(req.body);
  res.status(d.error ? (d.error === 'route' ? 503 : 404) : 200).set('Cache-Control', 'no-store').json(d);
}));
// the share page (public): only a pair + place the admin has shared or recorded; nothing but the map's data
const routeLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: false, legacyHeaders: false, message: { error: 'busy' } });
app.get('/api/explore/share', routeLimiter, (req, res) => { const d = trip.shared(req.query); res.status(d.error ? 404 : 200).set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').json(d); });
app.get('/api/explore/share/video', routeLimiter, (req, res) => {
  const f = trip.sharedVideo(req.query);
  if (!f) return res.status(404).json({ error: 'no video' });
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').download(f, '路线对比.mp4', { headers: { 'Content-Type': 'video/mp4' } });
});
app.get('/explore/route', (req, res) => res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').sendFile(path.join(__dirname, '..', 'public', 'explore', 'trip.html')));
app.get('/explore/admin/trip', (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, '..', 'public', 'explore', 'trip.html')));
app.get('/explore/admin/compare', (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, '..', 'public', 'explore', 'compare.html')));
app.get('/explore/admin', (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, '..', 'public', 'explore', 'admin.html')));
app.use('/api/admin', admin);
app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

// ---------- shareable listing links ----------
// /listing/12 is the home page with that listing's detail sheet already open. Messaging apps (WhatsApp, Instagram,
// Facebook...) do not run JavaScript when they build a link preview, so the server writes the preview tags
// (title, price line, cover picture) into the HTML itself.
const escHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function listingPreviewTags(p, origin, lang = 'zh') {
  const en = lang === 'en';
  const price = p.type === 'rent'
    ? `RM ${p.priceRM.toLocaleString('en-US')} ${en ? '/ month' : '/ 月'}`
    : (p.priceRM >= 100000 && p.priceRM < 1000000)                  // six digits: thousands (790000 -> 790K / 790 千)
      ? (en ? `RM ${Math.floor(p.priceRM / 100) / 10}K` : `RM ${Math.floor(p.priceRM / 100) / 10} 千`)
      : en ? `RM ${(p.priceRM / 1000000).toFixed(2)}M` : `RM ${(p.priceRM / 10000).toFixed(0)} 万`;
  const name = en ? p.title.en : p.title.zh;
  const title = `${name} | m.boutiquehomes`;
  const description = [price, en ? p.beds.en : p.beds.zh, `${p.areaSqft.toLocaleString('en-US')} sqft`, en ? p.location.en : p.location.zh].filter(Boolean).join(' · ');
  const cover = p.photos && p.photos.length ? p.photos[0] : p.img;
  const image = /^https?:\/\//i.test(cover) ? cover : `${origin}/${cover.replace(/^\/+/, '')}`;
  const url = `${origin}/${en ? 'EN' : 'CH'}/listing/${p.code || p.id}`;
  return {
    title,
    tags: [
      `<link rel="canonical" href="${escHtml(url)}">`,
      '<meta property="og:type" content="website">',
      '<meta property="og:site_name" content="m.boutiquehomes">',
      `<meta property="og:locale" content="${en ? 'en_US' : 'zh_CN'}">`,
      `<meta property="og:title" content="${escHtml(title)}">`,
      `<meta property="og:description" content="${escHtml(description)}">`,
      `<meta property="og:url" content="${escHtml(url)}">`,
      `<meta property="og:image" content="${escHtml(image)}">`,
      `<meta property="og:image:alt" content="${escHtml(name)}">`,
      '<meta name="twitter:card" content="summary_large_image">',
      `<meta name="twitter:title" content="${escHtml(title)}">`,
      `<meta name="twitter:description" content="${escHtml(description)}">`,
      `<meta name="twitter:image" content="${escHtml(image)}">`,
      `<meta name="description" content="${escHtml(description)}">`,
    ].join('\n    '),
  };
}

// /CH and /EN are the home page, /CH/listings and /EN/listings the listings page, in that language
// (the page itself reads the language from the address). <base href="/"> keeps its relative files working.
async function sendSitePage(res, file) {
  let html = await fs.promises.readFile(path.join(__dirname, '..', 'public', file), 'utf8');
  html = html.replace('<head>', '<head>\n    <base href="/">');
  res.set('Cache-Control', 'no-cache').type('html').send(html);
}
// the plain address (no language) goes to English: / -> /EN, /listings -> /EN/listings, /listing/<code> -> /EN/listing/<code>
const toEnglish = (req, p) => `${p}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`;
app.get('/', (req, res) => res.redirect(302, toEnglish(req, '/EN')));
app.get(/^\/listings\/?$/, (req, res) => res.redirect(302, toEnglish(req, '/EN/listings')));
app.get(/^\/(?:CH|EN)\/?$/i, wrap((req, res) => sendSitePage(res, 'index.html')));
app.get(/^\/(?:CH|EN)\/listings\/?$/i, wrap((req, res) => sendSitePage(res, 'listings/index.html')));

// /listing/<code> (language = the visitor's own), /CH/listing/<code> (中文), /EN/listing/<code> (English)
app.get(/^\/(?:(CH|EN)\/)?listing\/([A-Za-z0-9]+)\/?$/i, wrap(async (req, res) => {
  const prefix = req.params[0] ? req.params[0].toUpperCase() : '';
  const ref = String(req.params[1]);
  if (!prefix) return res.redirect(302, toEnglish(req, `/EN/listing/${ref}`));
  const lang = prefix === 'EN' ? 'en' : 'zh';
  const origin = `${req.protocol}://${req.get('host')}`;
  // old links with the plain number (/listing/6) are sent on to the private code
  if (/^\d+$/.test(ref)) {
    const old = await repo.getPropertyById(Number(ref));
    if (old && old.code) return res.redirect(301, `/${prefix || 'EN'}/listing/${old.code}`);
  }
  let html = await fs.promises.readFile(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  // the page lives at /listing/<code>, so its relative links (style.css, img/...) must still point at the site root
  html = html.replace('<head>', '<head>\n    <base href="/">');
  const property = /^[a-z0-9]{6,16}$/.test(ref) ? await repo.getPropertyByCode(ref) : null;
  if (property) {
    const preview = listingPreviewTags(property, origin, lang);
    html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escHtml(preview.title)}</title>`).replace('</head>', `    ${preview.tags}\n</head>`);
  }
  res.set('Cache-Control', 'no-cache').type('html').send(html);
}));

// /CH/explore: Chinese listing browser with a map
app.get(/^\/(?:CH\/)?explore\/?$/i, wrap((req, res) => sendSitePage(res, 'explore/index.html')));
// /EN/explore (malaianjiashouji.com/en through nginx): the same page in English, made by scripts/make-explore-en.js
app.get(/^\/EN\/explore\/?$/i, wrap((req, res) => sendSitePage(res, 'explore/index.en.html')));
// the Chinese / English page of an address on malaianjiashouji.com; each language's links point at its own copy
const EXPLORE_AREA_EN = { klcc: 'KLCC', montkiara: 'Mont Kiara', ampang: 'Ampang', bukittunku: 'Bukit Tunku', damansara: 'Damansara Heights', kepong: 'Kepong', desaparkcity: 'Desa ParkCity' };
async function explorePage(en, rest) {
  let html = await fs.promises.readFile(path.join(__dirname, '..', 'public', en ? 'explore/index.en.html' : 'explore/index.html'), 'utf8');
  const site = 'https://malaianjiashouji.com';
  return html.replace('<head>', '<head>\n    <base href="/">')
    .replace(/<link rel="alternate" hreflang="zh" href="[^"]*"><link rel="alternate" hreflang="en" href="[^"]*"><link rel="alternate" hreflang="x-default" href="[^"]*">/,
      `<link rel="alternate" hreflang="zh" href="${site}${rest}"><link rel="alternate" hreflang="en" href="${site}/en${rest}"><link rel="alternate" hreflang="x-default" href="${site}${rest}">`);
}
// search engines (malaianjiashouji.com/robots.txt and /sitemap.xml come here through nginx)
app.get('/explore/robots.txt', (req, res) => res.type('text/plain').set('Cache-Control', 'public, max-age=3600')
  .send('User-agent: *\nAllow: /\n\nSitemap: https://malaianjiashouji.com/sitemap.xml\n'));
app.get('/explore/sitemap.xml', (req, res) => res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(explore.sitemap()));
// /<area>/<number>: a shared listing (e.g. /mont-kiara/61f5166e05); the page opens it by itself. Old /p/<number> links move to it. The link preview names the listing and shows its first photo, linked straight to the photo site as on the page (no copy is served, no agent).
app.get(/^\/(?:(en)\/)?(p|klcc|mont-kiara|ampang|bukit-tunku|damansara-heights|kepong|desa-parkcity)\/([0-9a-f]{10})\/?$/, wrap(async (req, res) => {
  const en = !!req.params[0], lp = en ? '/en' : '', id = req.params[2], d = explore.item(id).item, at = d && explore.SLUG[d.area];
  if (at && at !== req.params[1]) return res.redirect(301, `${lp}/${at}/${id}` + (req.query.dev === '1' ? '?dev=1' : ''));      // ?dev=1 (from the admin page) stays      // the right area, also for old /p/ links
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let html = await explorePage(en, `/${at || req.params[1]}/${id}`);
  const url = `https://malaianjiashouji.com${lp}/${at}/${id}`;
  if (!d) html = html.replace('</head>', '<meta name="robots" content="noindex">\n</head>');      // gone: the page only says so
  if (d && en) {
    const rm = 'RM ' + Number(d.price).toLocaleString('en-US') + (d.kind === 'rent' ? ' /mo' : '');
    const t = `${d.project} · ${d.kind === 'rent' ? 'For rent' : 'For sale'} ${rm}`, sub = [d.beds ? d.beds + ' bed' : '', d.baths ? d.baths + ' bath' : '', d.sqft ? Number(d.sqft).toLocaleString('en-US') + ' sq ft' : ''].filter(Boolean).join(' · ');
    const desc = `${d.project} (${EXPLORE_AREA_EN[d.area] || ''}, Kuala Lumpur) ${d.kind === 'rent' ? 'for rent' : 'for sale'}, ${rm}${sub ? ', ' + sub : ''}. See where it is and the listings around it on the map; our advisors arrange viewings.`;
    html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${url}">`)
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(desc)}">`)
      .replace(/<title>[^<]*<\/title>/, `<title>${esc(t)} · Malaianjiashouji</title>`)
      .replace('</head>', `<meta property="og:title" content="${esc(t)}">\n<meta property="og:description" content="${esc((sub ? sub + ' · ' : '') + 'Malaianjiashouji · Kuala Lumpur homes')}">\n<meta property="og:url" content="${url}">\n<meta property="og:image" content="${esc(d.photo || (d.photos || [])[0] || 'https://malaianjiashouji.com/explore/app/icon-512.png')}">\n</head>`);
  } else if (d) {
    const rm = 'RM ' + Number(d.price).toLocaleString('en-US') + (d.kind === 'rent' ? ' /月' : '');
    const t = `${d.project} · ${d.kind === 'rent' ? '出租' : '出售'} ${rm}`, sub = [d.beds ? d.beds + ' 房' : '', d.baths ? d.baths + ' 卫' : '', d.sqft ? Number(d.sqft).toLocaleString('en-US') + ' 平方尺' : ''].filter(Boolean).join(' · ');
    const AREA_CN = { klcc: 'KLCC 城中城', montkiara: 'Mont Kiara 满家乐', ampang: 'Ampang 安邦', bukittunku: 'Bukit Tunku 东姑山', damansara: 'Damansara Heights 白沙罗高原', kepong: 'Kepong 甲洞', desaparkcity: 'Desa ParkCity 白沙罗花园城' };
    const desc = `${d.project}（吉隆坡 ${AREA_CN[d.area] || ''}）${d.kind === 'rent' ? '出租' : '出售'} ${rm}${sub ? '，' + sub : ''}。在地图上看位置和周边房源，马来安家手记中文顾问协助看房。`;
    html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${url}">`)      // each listing is its own page for search engines
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(desc)}">`)
      .replace(/<title>[^<]*<\/title>/, `<title>${esc(t)} · 马来安家手记</title>`)
      .replace('</head>', `<meta property="og:title" content="${esc(t)}">\n<meta property="og:description" content="${esc((sub ? sub + ' · ' : '') + '马来安家手记 · 吉隆坡租售房源')}">\n<meta property="og:url" content="https://malaianjiashouji.com/${at}/${id}">\n<meta property="og:image" content="${esc(d.photo || (d.photos || [])[0] || 'https://malaianjiashouji.com/explore/app/icon-512.png')}">\n</head>`);
  }
  res.set('Cache-Control', 'no-cache').type('html').send(html);
}));

// /<area>: a shared area (e.g. /desa-parkcity); the page opens the map on that area with all its listings
app.get(/^\/(?:(en)\/)?(klcc|mont-kiara|ampang|bukit-tunku|damansara-heights|kepong|desa-parkcity)\/?$/, wrap(async (req, res) => {
  const en = !!req.params[0], slug = req.params[1], k = Object.keys(explore.SLUG).find((a) => explore.SLUG[a] === slug);
  const AREA_CN = { klcc: 'KLCC 城中城', montkiara: 'Mont Kiara 满家乐', ampang: 'Ampang 安邦', bukittunku: 'Bukit Tunku 东姑山', damansara: 'Damansara Heights 白沙罗高原', kepong: 'Kepong 甲洞', desaparkcity: 'Desa ParkCity 白沙罗花园城' };
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const all = explore.get().items.filter((x) => x.area === k && !x.com), r = all.filter((x) => x.kind === 'rent').length, ph = all.find((x) => x.photo);
  const url = `https://malaianjiashouji.com${en ? '/en' : ''}/${slug}`;
  const t = en ? `${EXPLORE_AREA_EN[k]} homes for rent and sale` : `${AREA_CN[k]} 全部租售房源`;
  const desc = en ? `${all.length} homes in ${EXPLORE_AREA_EN[k]}, Kuala Lumpur (${r} for rent, ${all.length - r} for sale). See them on the map; our advisors arrange viewings.`
    : `吉隆坡 ${AREA_CN[k]} 共 ${all.length} 套房源（出租 ${r} 套，出售 ${all.length - r} 套），在地图上看位置，价格同时显示人民币，马来安家手记中文顾问协助看房。`;
  let html = await explorePage(en, `/${slug}`);
  html = html
    .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${url}">`)
    .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(desc)}">`)
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(t)} · ${en ? 'Malaianjiashouji' : '马来安家手记'}</title>`)
    .replace('</head>', `<meta property="og:title" content="${esc(t)}">\n<meta property="og:description" content="${esc(desc)}">\n<meta property="og:url" content="${url}">\n<meta property="og:image" content="${esc((ph && ph.photo) || 'https://malaianjiashouji.com/explore/app/icon-512.png')}">\n</head>`);
  res.set('Cache-Control', 'no-cache').type('html').send(html);
}));

// /<area>/<condo>: a shared condo (e.g. /desa-parkcity/park-place); the page opens that condo with all its listings
app.get(/^\/(?:(en)\/)?(klcc|mont-kiara|ampang|bukit-tunku|damansara-heights|kepong|desa-parkcity)\/([a-z0-9-]+)\/?$/, wrap(async (req, res) => {
  const en = !!req.params[0], slug = req.params[1], cs = req.params[2], k = Object.keys(explore.SLUG).find((a) => explore.SLUG[a] === slug);
  const pslug = (n) => String(n || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const all = explore.get().items.filter((x) => x.area === k && !x.com && pslug(x.project) === cs);
  let html = await explorePage(en, `/${slug}/${cs}`);
  if (!all.length) html = html.replace('</head>', '<meta name="robots" content="noindex">\n</head>');
  else {
    const AREA_CN = { klcc: 'KLCC 城中城', montkiara: 'Mont Kiara 满家乐', ampang: 'Ampang 安邦', bukittunku: 'Bukit Tunku 东姑山', damansara: 'Damansara Heights 白沙罗高原', kepong: 'Kepong 甲洞', desaparkcity: 'Desa ParkCity 白沙罗花园城' };
    const r = all.filter((x) => x.kind === 'rent').length, ph = all.find((x) => x.photo), name = all[0].project;
    const url = `https://malaianjiashouji.com${en ? '/en' : ''}/${slug}/${cs}`, t = en ? `${name}: homes for rent and sale` : `${name} 全部租售房源`;
    const desc = en ? `${all.length} homes at ${name} (${EXPLORE_AREA_EN[k]}, Kuala Lumpur): ${r} for rent, ${all.length - r} for sale. Our advisors arrange viewings.`
      : `${name}（吉隆坡 ${AREA_CN[k]}）共 ${all.length} 套房源：出租 ${r} 套，出售 ${all.length - r} 套。价格同时显示人民币，马来安家手记中文顾问协助看房。`;
    html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${url}">`)
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(desc)}">`)
      .replace(/<title>[^<]*<\/title>/, `<title>${esc(t)} · ${en ? 'Malaianjiashouji' : '马来安家手记'}</title>`)
      .replace('</head>', `<meta property="og:title" content="${esc(t)}">\n<meta property="og:description" content="${esc(desc)}">\n<meta property="og:url" content="${url}">\n<meta property="og:image" content="${esc((ph && ph.photo) || 'https://malaianjiashouji.com/explore/app/icon-512.png')}">\n</head>`);
  }
  res.set('Cache-Control', 'no-cache').type('html').send(html);
}));

// ---------- admin pages ----------
// /admin           the login page (public). A signed-in admin is sent straight to the dashboard.
// /admin/dashboard the control panel. The server only sends it to a signed-in admin; everybody else is redirected
//                  to /admin, so the panel's HTML and script never reach (or flash in front of) a visitor.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PRIVATE_ADMIN_DIR = path.join(__dirname, '..', 'private', 'admin');
const noStore = (res) => res.set('Cache-Control', 'no-store');

// pages that send you to the login page first and bring you back after you sign in (/admin/?next=/tracker/)
const NEXT_PAGES = ['/tracker/', '/tracker/sim/', '/tracker/bill/', '/tracker/tenants/', '/tracker/upcoming/', '/db'];

app.get('/admin', wrap(async (req, res) => {
  noStore(res);
  // Always use the trailing-slash URL so every relative link on the page resolves the same way
  if (!req.originalUrl.startsWith('/admin/')) return res.redirect(301, '/admin/' + (req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''));
  const next = typeof req.query.next === 'string' && NEXT_PAGES.includes(req.query.next) ? req.query.next : null;
  if (await currentAdmin(req)) return res.redirect(next || '/admin/dashboard');
  res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html'));
}));

app.get('/admin/dashboard', wrap(async (req, res) => {
  noStore(res);
  if (!(await currentAdmin(req))) return res.redirect('/admin/');
  res.sendFile(path.join(PRIVATE_ADMIN_DIR, 'dashboard.html'));
}));

app.use(
  '/admin/app',
  wrap(async (req, res, next) => ((await currentAdmin(req)) ? next() : res.status(401).type('text/plain').send('请先登录'))),
  express.static(PRIVATE_ADMIN_DIR, { index: false, setHeaders: (res) => noStore(res) })
);

// /db: database status dashboard. Owner only; anybody else is sent to the login page.
const PRIVATE_DB_DIR = path.join(__dirname, '..', 'private', 'db');
app.get('/db', wrap(async (req, res) => {
  noStore(res);
  const who = await currentAdmin(req);
  if (!who) return res.redirect('/admin/?next=%2Fdb');
  if (!who.owner) return res.status(403).type('text/plain').send('只有所有者可以查看数据库状态');
  res.sendFile(path.join(PRIVATE_DB_DIR, 'index.html'));
}));
app.use(
  '/db/app',
  wrap(async (req, res, next) => {
    const who = await currentAdmin(req);
    return who && who.owner ? next() : res.status(401).type('text/plain').send('请先登录');
  }),
  express.static(PRIVATE_DB_DIR, { index: false, setHeaders: (res) => noStore(res) })
);

// /temporary/live-update: a progress board. The owner's Mac POSTs a snapshot to /temporary/live-update/api with a secret token
// (LIVE_UPDATE_TOKEN in .env). Reading the board needs no sign-in (it only holds file names and byte counts); search engines are told to skip it.
const liveUpdate = require('./live-update');
const LIVE_UPDATE_TOKEN = process.env.LIVE_UPDATE_TOKEN || '';
const PRIVATE_LIVE_DIR = path.join(__dirname, '..', 'private', 'live-update');
const liveTokenLimiter = rateLimit({            // wrong tokens only: 30 per 10 minutes per address
  windowMs: 10 * 60 * 1000, max: 30, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  message: { error: '请求太频繁，请稍后再试' },
});
app.post('/temporary/live-update/api', liveTokenLimiter, (req, res) => {
  noStore(res);
  if (!LIVE_UPDATE_TOKEN) return res.status(503).json({ error: 'LIVE_UPDATE_TOKEN is not set on the server' });
  if (!liveUpdate.tokenMatches(req.get('authorization'), LIVE_UPDATE_TOKEN)) return res.status(401).json({ error: 'bad token' });
  try {
    liveUpdate.ingest(req.body);
  } catch (err) {
    if (err instanceof liveUpdate.BadSnapshot) return res.status(400).json({ error: err.message });
    throw err;
  }
  res.json({ ok: true });
});
app.get('/temporary/live-update/api', (req, res) => {
  noStore(res);
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.json(liveUpdate.snapshot());
});
app.get('/temporary/live-update', (req, res) => {
  noStore(res);
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(PRIVATE_LIVE_DIR, 'index.html'));
});

// /tracker/: SIM / phone line tracker. Real phone numbers live in the database, so the page and its API need an admin sign-in.
const PRIVATE_TRACKER_DIR = path.join(__dirname, '..', 'private', 'tracker');
app.get('/tracker', wrap(async (req, res) => {
  noStore(res);
  if (!req.originalUrl.startsWith('/tracker/')) return res.redirect(301, '/tracker/');
  if (!(await currentAdmin(req))) return res.redirect('/admin/?next=%2Ftracker%2F');
  res.sendFile(path.join(PRIVATE_TRACKER_DIR, 'index.html'));
}));
// /tracker/sim/: the SIM tracker itself (the dashboard at /tracker/ links to it)
app.get('/tracker/sim', wrap(async (req, res) => {
  noStore(res);
  if (!req.originalUrl.startsWith('/tracker/sim/')) return res.redirect(301, '/tracker/sim/');
  if (!(await currentAdmin(req))) return res.redirect('/admin/?next=%2Ftracker%2Fsim%2F');
  res.sendFile(path.join(PRIVATE_TRACKER_DIR, 'sim', 'index.html'));
}));

// /tracker/bill/ and /tracker/tenants/: rental bills and tenant details (same sign-in as the rest of /tracker/)
for (const page of ['bill', 'tenants', 'upcoming']) {
  app.get('/tracker/' + page, wrap(async (req, res) => {
    noStore(res);
    if (!req.originalUrl.startsWith(`/tracker/${page}/`)) return res.redirect(301, `/tracker/${page}/`);
    if (!(await currentAdmin(req))) return res.redirect(`/admin/?next=%2Ftracker%2F${page}%2F`);
    res.sendFile(path.join(PRIVATE_TRACKER_DIR, page, 'index.html'));
  }));
}

// ---------- static site ----------
app.use('/uploads', express.static(repo.UPLOAD_DIR, { maxAge: '30d', immutable: true, index: false }));
app.use(express.static(PUBLIC_DIR));

// Unknown pages get a branded 404 page (API paths already returned JSON 404 above)
app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, '..', 'public', '404.html'));
});

// ---------- errors ----------
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? (/\/upload-video$/.test(req.path) ? '视频不能超过 300MB' : /\/(agreement|files)$/.test(req.path) ? '文件不能超过 20MB' : /\/passports$/.test(req.path) ? '每张照片不能超过 15MB' : '图片不能超过 6MB') : '上传失败' });
  }
  if (err instanceof v.HttpError) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: '服务器出错了，请稍后再试' });
});

repo.ensurePropertyVideos().then(() => repo.sweepAbandonedVideos()).catch(() => {});
setInterval(() => repo.sweepAbandonedVideos().catch(() => {}), 6 * 3600 * 1000).unref();
repo.ensurePropertyPhotos().catch((err) => console.warn('⚠ 照片表暂时无法准备（数据库连不上？）：', err.message));
repo.ensurePropertyColumns().catch((err) => console.warn('⚠ 房型字段暂时无法准备（数据库连不上？）：', err.message));
repo.ensureHeroBanners().catch((err) => console.warn('⚠ 横幅表暂时无法准备（数据库连不上？）：', err.message));
upcoming.ensureUpcoming().catch((err) => console.warn('⚠ 业主跟进表暂时无法准备（数据库连不上？）：', err.message));
rentals.ensureRentals().catch((err) => console.warn('⚠ 租赁账单表暂时无法准备（数据库连不上？）：', err.message));
repo.ensureSims().catch((err) => console.warn('⚠ SIM 表暂时无法准备（数据库连不上？）：', err.message));
leads.ensureLeads().catch((err) => console.warn('⚠ 登记表暂时无法准备（数据库连不上？）：', err.message));
repo.ensureAdmins().catch((err) => console.warn('⚠ 管理员表暂时无法准备（数据库连不上？）：', err.message));

app.listen(PORT, () => {
  console.log(`m.boutiquehomes running on http://localhost:${PORT}`);
  if (REMOTE_DB) {
    console.warn('\n⚠⚠⚠  当前连接的是【线上数据库】：你在后台做的任何修改都会直接影响真实网站！  ⚠⚠⚠\n');
  }
});
