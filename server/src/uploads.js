import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { wrap, getMemberEvent } from './lib.js';

const { UPLOAD_DIR, PUBLIC_URL, RAILWAY_ENVIRONMENT, RAILWAY_VOLUME_MOUNT_PATH } = process.env;

// On Railway the container disk is wiped on every deploy, so uploads must live on an attached volume.
const storagePersistent = Boolean(UPLOAD_DIR) && (!RAILWAY_ENVIRONMENT || (RAILWAY_VOLUME_MOUNT_PATH && path.resolve(UPLOAD_DIR).startsWith(path.resolve(RAILWAY_VOLUME_MOUNT_PATH))));
if (UPLOAD_DIR && !storagePersistent) console.error('UPLOAD_DIR is not on a persistent volume; uploads are disabled');
const MAX_BYTES = 25 * 1024 * 1024;
const EVENT_BUCKETS = new Set(['receipts', 'event-photos', 'chat-media']);
const USER_BUCKETS = new Set(['feedback', 'avatars']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_RE = new RegExp(`^(${UUID})/(${UUID}(?:\\.[a-z0-9]{1,8})?)$`, 'i');
const INLINE_TYPES = /^(image\/(png|jpe?g|gif|webp|avif|heic|heif)|video\/|audio\/|application\/pdf)/i;

const bucketDir = (bucket) => path.join(UPLOAD_DIR, bucket);

export async function removeEventFiles(eventId) {
  if (!UPLOAD_DIR) return;
  for (const bucket of EVENT_BUCKETS) {
    await fs.rm(path.join(bucketDir(bucket), eventId), { recursive: true, force: true }).catch(() => {});
  }
}

export function registerUploadRoutes(app, pool, requireAuth) {
  // Raw body upload: POST /uploads/:bucket?path=<ownerId>/<uuid>.<ext>
  app.post(
    '/uploads/:bucket',
    requireAuth,
    express.raw({ type: () => true, limit: MAX_BYTES }),
    wrap(async (req, res) => {
      if (!storagePersistent) return res.status(503).json({ error: 'file storage is not configured' });
      const { bucket } = req.params;
      const match = FILE_RE.exec(String(req.query.path ?? ''));
      if (!match || !(EVENT_BUCKETS.has(bucket) || USER_BUCKETS.has(bucket))) return res.status(400).json({ error: 'invalid bucket or path' });
      // Photo/video sharing was removed from the app: inside a trip only expense receipts may be uploaded.
      // Photo/video sharing was removed: inside a trip only receipts may be uploaded
      // (expense receipts, and receipt images attached in the chat).
      if (bucket === 'event-photos') return res.status(403).json({ error: 'only receipts can be uploaded' });
      const contentType = String(req.headers['content-type'] ?? '');
      if (bucket === 'chat-media' && !/^image\//i.test(contentType)) return res.status(415).json({ error: 'only receipt images can be attached' });
      if (bucket === 'receipts' && !/^(image\/|application\/pdf)/i.test(contentType)) {
        return res.status(415).json({ error: 'a receipt must be an image' });
      }
      const [, ownerId, fileName] = match;

      if (EVENT_BUCKETS.has(bucket)) {
        if (!(await getMemberEvent(pool, ownerId, req.userId))) return res.status(404).json({ error: 'event not found' });
      } else if (ownerId.toLowerCase() !== String(req.userId).toLowerCase()) {
        return res.status(403).json({ error: 'not allowed' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'empty file' });

      const dir = path.join(bucketDir(bucket), ownerId);
      await fs.mkdir(dir, { recursive: true });
      try {
        await fs.writeFile(path.join(dir, fileName), req.body, { flag: 'wx' });
      } catch (err) {
        if (err.code === 'EEXIST') return res.status(409).json({ error: 'file already exists' });
        throw err;
      }
      await fs.writeFile(path.join(dir, `${fileName}.type`), String(req.headers['content-type'] ?? 'application/octet-stream'));

      const base = PUBLIC_URL || `${req.headers['x-forwarded-proto'] ?? req.protocol}://${req.headers.host}`;
      res.status(201).json({ url: `${base}/files/${bucket}/${ownerId}/${fileName}` });
    })
  );

  // Public read. Paths contain two random UUIDs, same exposure model as the old public buckets.
  app.get('/files/:bucket/:ownerId/:fileName', wrap(async (req, res) => {
    if (!UPLOAD_DIR) return res.status(404).end();
    const { bucket, ownerId, fileName } = req.params;
    if (!(EVENT_BUCKETS.has(bucket) || USER_BUCKETS.has(bucket)) || !FILE_RE.test(`${ownerId}/${fileName}`)) return res.status(404).end();
    const file = path.join(bucketDir(bucket), ownerId, fileName);
    let type = 'application/octet-stream';
    try {
      type = (await fs.readFile(`${file}.type`, 'utf8')).trim() || type;
    } catch {
      /* no sidecar: keep default */
    }
    res.setHeader('Content-Type', type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', INLINE_TYPES.test(type) ? 'inline' : 'attachment');
    res.sendFile(file, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  }));
}

// ---- one-time job: back up every uploaded video to Google Drive, then remove it from the app ----
// Videos are sent to the owner's Apps Script web app (scripts/drive-upload.gs) into the
// "יחלוקו סרטונים" Drive folder. A video is deleted here only after Drive confirmed it.
// Needs DRIVE_UPLOAD_URL and DRIVE_UPLOAD_KEY; without them nothing is touched.
const VIDEO_URL_SQL = `'\\.(mp4|mov|webm|m4v|3gp|3g2|mkv|avi|mpe?g|ogv)([?#]|$)'`;
const JOB_KEY = 'backup-and-remove-videos-2026-12';
const DRIVE_FOLDER = 'יחלוקו סרטונים';
const IS_VIDEO_MSG = `m.media_url is not null and (coalesce(m.media_meta->>'type', '') ilike 'video/%' or m.media_url ~* ${VIDEO_URL_SQL})`;
const IS_VIDEO_PHOTO = `(p->>'type' = 'video' or coalesce(p->>'url', '') ~* ${VIDEO_URL_SQL})`;

const lastSegment = (url) => String(url ?? '').split(/[?#]/)[0].split('/').pop();
const safeName = (s) => String(s ?? '').replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 120);

async function videoNamesFromDb(pool) {
  const { rows } = await pool.query(`
    select m.media_url as url, m.media_meta->>'name' as name, m.created_at as at, e.title
      from group_messages m join events e on e.id = m.event_id where ${IS_VIDEO_MSG}
    union all
    select m.media_url, m.media_meta->>'name', m.created_at, e.title
      from chat_messages m join events e on e.id = m.event_id where ${IS_VIDEO_MSG}
    union all
    select p->>'url', p->>'name', coalesce((p->>'uploaded_at')::timestamptz, e.created_at), e.title
      from events e, jsonb_array_elements(e.photos) p where ${IS_VIDEO_PHOTO}`);
  const byFile = new Map();
  for (const r of rows) byFile.set(lastSegment(r.url), r);
  return byFile;
}

async function listVideoFilesOnDisk() {
  const found = [];
  for (const bucket of ['chat-media', 'event-photos']) {
    let owners = [];
    try {
      owners = await fs.readdir(bucketDir(bucket));
    } catch {
      continue;
    }
    for (const owner of owners) {
      const dir = path.join(bucketDir(bucket), owner);
      const files = await fs.readdir(dir).catch(() => []);
      for (const f of files.filter((name) => name.endsWith('.type'))) {
        const type = (await fs.readFile(path.join(dir, f), 'utf8').catch(() => '')).trim();
        if (/^video\//i.test(type)) found.push({ bucket, owner, file: f.slice(0, -'.type'.length), dir, type });
      }
    }
  }
  return found;
}

async function sendToDrive(name, bytes, type) {
  const res = await fetch(process.env.DRIVE_UPLOAD_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: process.env.DRIVE_UPLOAD_KEY, name, folder: DRIVE_FOLDER, latest: false, type, data: bytes.toString('base64') }),
    redirect: 'follow',
  });
  const text = await res.text();
  if (!text.startsWith('ok')) throw new Error(`Drive answered: ${text.slice(0, 120)}`);
}

export async function backupAndRemoveVideosOnce(pool) {
  try {
    await pool.query('create table if not exists app_maintenance (key text primary key, done_at timestamptz not null default now())');
    if ((await pool.query('select 1 from app_maintenance where key = $1', [JOB_KEY])).rows[0]) return;
    if (!process.env.DRIVE_UPLOAD_URL || !process.env.DRIVE_UPLOAD_KEY) {
      console.log('video backup: DRIVE_UPLOAD_URL / DRIVE_UPLOAD_KEY not set — videos left untouched');
      return;
    }

    const names = await videoNamesFromDb(pool);
    const files = UPLOAD_DIR ? await listVideoFilesOnDisk() : [];
    let saved = 0;
    let failed = 0;
    for (const v of files) {
      const info = names.get(v.file);
      const ext = path.extname(v.file) || '.mp4';
      const date = info?.at ? new Date(info.at).toISOString().slice(0, 10) : '';
      const base = info ? [info.title, date, info.name ? path.parse(info.name).name : v.file.slice(0, 8)] : [v.bucket, v.owner.slice(0, 8), v.file.slice(0, 8)];
      const name = `${safeName(base.filter(Boolean).join(' - '))}${ext}`;
      try {
        await sendToDrive(name, await fs.readFile(path.join(v.dir, v.file)), v.type);
        await fs.rm(path.join(v.dir, v.file), { force: true });
        await fs.rm(path.join(v.dir, `${v.file}.type`), { force: true });
        saved++;
      } catch (err) {
        failed++;
        console.error(`video backup failed for ${v.bucket}/${v.owner}/${v.file}: ${err.message}`);
      }
    }
    if (failed > 0) {
      console.error(`video backup: ${saved} saved to Drive, ${failed} failed — will retry on next start; nothing removed from chats yet`);
      return;
    }

    const removedNote = "'🎬 הסרטון הוסר'";
    const group = await pool.query(
      `update group_messages m set media_url = null, media_meta = null, content = coalesce(content, ${removedNote}) where ${IS_VIDEO_MSG}`
    );
    const priv = await pool.query(
      `update chat_messages m set media_url = null, media_meta = null, content = coalesce(content, ${removedNote}) where ${IS_VIDEO_MSG}`
    );
    const events = await pool.query(
      `update events set photos = coalesce((select jsonb_agg(p) from jsonb_array_elements(photos) p where not ${IS_VIDEO_PHOTO}), '[]'::jsonb)
       where exists (select 1 from jsonb_array_elements(photos) p where ${IS_VIDEO_PHOTO})`
    );
    await pool.query('insert into app_maintenance (key) values ($1) on conflict do nothing', [JOB_KEY]);
    console.log(
      `removed uploaded videos: ${saved} backed up to Drive folder "${DRIVE_FOLDER}"; cleared ${group.rowCount} group messages, ${priv.rowCount} private messages, ${events.rowCount} trip galleries`
    );
  } catch (err) {
    console.error('video backup failed (will retry on next start):', err.message);
  }
}
