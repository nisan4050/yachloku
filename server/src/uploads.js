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
      if (bucket === 'event-photos' || bucket === 'chat-media') return res.status(403).json({ error: 'only receipts can be uploaded' });
      if (bucket === 'receipts' && !/^(image\/|application\/pdf)/i.test(String(req.headers['content-type'] ?? ''))) {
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

// ---- one-time cleanup: remove every video users uploaded (chat attachments and trip photos) ----
const VIDEO_URL_SQL = `'\\.(mp4|mov|webm|m4v|3gp|3g2|mkv|avi|mpe?g|ogv)([?#]|$)'`;
const CLEANUP_KEY = 'remove-uploaded-videos-2026-12';

async function deleteVideoFilesOnDisk() {
  let removed = 0;
  for (const bucket of ['chat-media', 'event-photos']) {
    let owners = [];
    try {
      owners = await fs.readdir(bucketDir(bucket));
    } catch {
      continue;
    }
    for (const owner of owners) {
      const dir = path.join(bucketDir(bucket), owner);
      let files = [];
      try {
        files = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const f of files.filter((name) => name.endsWith('.type'))) {
        const type = await fs.readFile(path.join(dir, f), 'utf8').catch(() => '');
        if (!/^video\//i.test(type.trim())) continue;
        await fs.rm(path.join(dir, f.slice(0, -'.type'.length)), { force: true }).catch(() => {});
        await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
        removed++;
      }
    }
  }
  return removed;
}

export async function removeUploadedVideosOnce(pool) {
  try {
    await pool.query('create table if not exists app_maintenance (key text primary key, done_at timestamptz not null default now())');
    const { rows } = await pool.query('select 1 from app_maintenance where key = $1', [CLEANUP_KEY]);
    if (rows[0]) return;

    const isVideoMsg = `media_url is not null and (coalesce(media_meta->>'type', '') ilike 'video/%' or media_url ~* ${VIDEO_URL_SQL})`;
    const removedNote = "'🎬 הסרטון הוסר'";
    const group = await pool.query(
      `update group_messages set media_url = null, media_meta = null, content = coalesce(content, ${removedNote}) where ${isVideoMsg}`
    );
    const priv = await pool.query(
      `update chat_messages set media_url = null, media_meta = null, content = coalesce(content, ${removedNote}) where ${isVideoMsg}`
    );
    const isVideoPhoto = `(p->>'type' = 'video' or coalesce(p->>'url', '') ~* ${VIDEO_URL_SQL})`;
    const events = await pool.query(
      `update events set photos = coalesce((select jsonb_agg(p) from jsonb_array_elements(photos) p where not ${isVideoPhoto}), '[]'::jsonb)
       where exists (select 1 from jsonb_array_elements(photos) p where ${isVideoPhoto})`
    );
    const files = UPLOAD_DIR ? await deleteVideoFilesOnDisk() : 0;

    await pool.query('insert into app_maintenance (key) values ($1) on conflict do nothing', [CLEANUP_KEY]);
    console.log(
      `removed uploaded videos: ${group.rowCount} group messages, ${priv.rowCount} private messages, ${events.rowCount} trip galleries, ${files} files`
    );
  } catch (err) {
    console.error('video cleanup failed (will retry on next start):', err.message);
  }
}
