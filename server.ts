import 'dotenv/config';
import express from "express";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { fileURLToPath } from "node:url";

import { decodeImage, replaceInlineImages } from './image-storage.ts';
import { connectStorage, StateConflict } from './mongo-storage.ts';

export async function startServer(serverless = false) {
  const app = express();
  const mongo = process.env.MONGODB_URI ? connectStorage(process.env.MONGODB_URI) : null;
  if (serverless && !mongo) throw new Error('MONGODB_URI is required on Vercel');

  app.disable('x-powered-by');

  if (serverless || process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (serverless || req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  // Reject browser writes originating from a different site.
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin) {
      try {
        if (new URL(req.headers.origin).host !== req.get('host')) {
          return res.status(403).json({ error: 'Cross-site changes are not allowed' });
        }
      } catch { return res.status(403).json({ error: 'Invalid origin' }); }
    }
    next();
  });

  const configuredAdmins = [1, 2].map(index => ({
    email: (process.env[`ADMIN_${index}_EMAIL`] || '').trim().toLowerCase(),
    password: process.env[`ADMIN_${index}_PASSWORD`] || '',
  }));
  const adminsReady = configuredAdmins.every(admin => admin.email && admin.password.length >= 12)
    && configuredAdmins[0].email !== configuredAdmins[1].email;
  const salt = crypto.randomBytes(32);
  const admins = adminsReady ? configuredAdmins.map(admin => ({
    email: admin.email, hash: crypto.scryptSync(admin.password, salt, 64),
  })) : [];
  const sessions = new Map<string, { email: string; expires: number }>();
  const attempts = new Map<string, { count: number; expires: number }>();
  const ttl = 12 * 60 * 60 * 1000;
  const cookieName = 'teecake_admin';
  // Database sessions outlive a restart, so tie them to the current credentials:
  // changing an admin email or password signs every existing session out.
  const credentialVersion = crypto.createHash('sha256').update(JSON.stringify(configuredAdmins)).digest('hex');
  const storedToken = (token: string) => token ? `${token}.${credentialVersion}` : '';
  function tokenFor(req: express.Request) {
    return (req.headers.cookie || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1) || '';
  }
  async function sessionFor(req: express.Request) {
    const token = tokenFor(req);
    if (mongo) return mongo.readSession(storedToken(token));
    const session = sessions.get(token);
    if (!session || session.expires <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    return session;
  }
  app.get('/api/auth/session', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const session = await sessionFor(req);
      return res.json({ isAdmin: Boolean(session), email: session?.email || null });
    } catch (error) { next(error); }
  });
  app.post('/api/auth/login', express.json({ limit: '10kb' }), async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (!adminsReady) return res.status(503).json({ error: 'Admin accounts have not been configured yet.' });
      const now = Date.now();
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      let limited: boolean;
      if (mongo) {
        limited = await mongo.recordAttempt(ip, now) > 10;
      } else {
        for (const [key, value] of attempts) if (value.expires <= now) attempts.delete(key);
        const attempt = attempts.get(ip) || { count: 0, expires: now + 15 * 60 * 1000 };
        limited = attempt.count >= 10 || attempts.size > 10000;
        if (!limited) {
          attempt.count++;
          attempts.set(ip, attempt);
        }
      }
      if (limited) return res.status(429).json({ error: 'Too many login attempts. Try again in 15 minutes.' });
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (password.length > 1024) return res.status(401).json({ error: 'Incorrect email or password.' });
      const hash = crypto.scryptSync(password, salt, 64);
      const admin = admins.find(candidate => candidate.email === email && crypto.timingSafeEqual(hash, candidate.hash));
      if (!admin) return res.status(401).json({ error: 'Incorrect email or password.' });
      const token = crypto.randomBytes(32).toString('hex');
      if (mongo) {
        await mongo.deleteSession(storedToken(tokenFor(req)));
        await mongo.saveSession(storedToken(token), admin.email, now + ttl);
      } else {
        for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
        sessions.delete(tokenFor(req));
        sessions.set(token, { email: admin.email, expires: now + ttl });
      }
      res.cookie(cookieName, token, { httpOnly: true, sameSite: 'strict', secure: serverless || req.secure, maxAge: ttl, path: '/' });
      return res.json({ success: true, email: admin.email });
    } catch (error) { next(error); }
  });
  app.post('/api/auth/logout', async (req, res, next) => {
    try {
      if (mongo) await mongo.deleteSession(storedToken(tokenFor(req)));
      else sessions.delete(tokenFor(req));
      res.clearCookie(cookieName, { httpOnly: true, sameSite: 'strict', secure: serverless || req.secure, path: '/' });
      return res.json({ success: true });
    } catch (error) { next(error); }
  });
  app.use('/api', async (req, res, next) => {
    try {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      if (!(await sessionFor(req))) return res.status(401).json({ error: 'Admin login required.' });
      next();
    } catch (error) { next(error); }
  });

  // Large bodies (dish photos) are only read after the admin check above.
  app.use('/api', express.json({ limit: '50mb' }));

  // Determine production vs development mode early
  const distPath = path.join(process.cwd(), "dist");
  const isStartScript = process.env.npm_lifecycle_event === "start";
  const isDevScript = process.env.npm_lifecycle_event === "dev";
  const hasDist = fs.existsSync(distPath) && fs.existsSync(path.join(distPath, "index.html"));
  const isProduction = isStartScript || process.env.NODE_ENV === "production" || (!isDevScript && hasDist);

  // Persistent storage directories for cross-device shared synchronization
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), "data"));
  const dataFilePath = path.join(dataDir, "shared-app-state.json");
  const publicUploadsDir = path.join(process.cwd(), "public", "uploads");
  const dataUploadsDir = path.join(dataDir, "uploads");
  const distUploadsDir = path.join(process.cwd(), "dist", "uploads");
  const allUploadDirs = [dataUploadsDir, publicUploadsDir, distUploadsDir];

  if (!mongo) allUploadDirs.forEach((dir) => {
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (e) {
        console.warn("Could not create directory:", dir, e);
      }
    }
  });

  // Direct multi-directory static resolver with automatic cross-directory syncing
  app.use("/uploads", async (req, res, next) => {
    try {
      const requestedFile = path.basename(req.path);
      if (!requestedFile || requestedFile === "/" || requestedFile === ".") {
        return next();
      }

      if (mongo) {
        if (!/^[a-zA-Z0-9_-]+\.(png|jpe?g|webp|gif|avif)$/i.test(requestedFile)) return next();
        const bytes = await mongo.readImage(requestedFile);
        if (!bytes) return next();
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=604800');
        return res.type(path.extname(requestedFile)).send(Buffer.from(bytes));
      }

      for (const dir of allUploadDirs) {
        const full = path.join(dir, requestedFile);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          const authoritative = path.join(dataUploadsDir, requestedFile);
          if (dir !== dataUploadsDir && !fs.existsSync(authoritative)) {
            try { atomicWrite(authoritative, fs.readFileSync(full)); } catch (error) { console.warn('Could not migrate legacy upload:', requestedFile); }
          }
          res.type(path.extname(requestedFile));
          res.setHeader('X-Content-Type-Options', 'nosniff');
          // Uploads are never rewritten in place: a new photo always gets a new name.
          return res.sendFile(full, { maxAge: '7d' });
        }
      }
      // If not directly found by exact filename, check self-healing fallback
      next();
    } catch (e) {
      next(e);
    }
  });

  // If an uploaded image file is missing, return 404 without copying or duplicating files on disk
  app.use("/uploads", (req, res) => {
    res.status(404).type("text/plain").send("Upload not found");
  });

  // Helper to extract base64 images into physical files on disk
  async function extractAndSaveBase64(dataUri: string, prefix = 'media'): Promise<string> {
    if (!dataUri || typeof dataUri !== 'string') return dataUri;
    if (!dataUri.startsWith('data:image/')) return dataUri;

    const { filename, bytes: buffer } = decodeImage(dataUri, prefix);
    // A URL is acknowledged only after the authoritative write succeeds.
    if (mongo) {
      if (buffer.length > 3_200_000) throw new Error('Image exceeds the hosted upload limit');
      await mongo.saveImage(filename, buffer);
    } else {
      atomicWrite(path.join(dataUploadsDir, filename), buffer);
    }
    return `/uploads/${filename}`;
  }

  function atomicWrite(destination: string, content: string | Buffer) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, content, { flag: 'wx', flush: true });
      fs.renameSync(temporary, destination);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  // Health check endpoints for Cloud Run / GCP liveliness & readiness probes
  app.get(["/api/health", "/healthz", "/_health"], (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  // Dedicated direct image upload endpoint
  app.post("/api/upload", async (req, res) => {
    try {
      const { dataUrl, filename } = req.body || {};
      if (typeof dataUrl !== 'string' || !/^data:image\/(png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl)) {
        return res.status(400).json({ error: "Missing dataUrl" });
      }
      let cleanPrefix = 'dish';
      if (filename && typeof filename === 'string') {
        const parsed = path.parse(filename).name.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 45);
        cleanPrefix = parsed.startsWith('dish_') ? parsed : `dish_${parsed}`;
      }
      const savedUrl = await extractAndSaveBase64(dataUrl, cleanPrefix);
      return res.json({ success: true, url: savedUrl });
    } catch (err) {
      console.error("Error in /api/upload:", err);
      return res.status(500).json({ error: "Upload failed" });
    }
  });

  const DEFAULT_LIBRARY_PRESETS = [
    {
      id: 'preset-charlotte',
      title: 'Strawberry Rose Charlotte',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1565958011703-44f9829ba187?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-chocolate',
      title: 'Triple Valrhona Ganache',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1578985545062-69928b1d9587?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-pistachio-tart',
      title: 'Pistachio Raspberry Tart',
      category: 'Tarts & Pies',
      url: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-croissant',
      title: 'Flaky Golden Croissant',
      category: 'Artisan Breads',
      url: 'https://images.unsplash.com/photo-1555507036-ab1f4038808a?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-macarons',
      title: 'Parisian Macarons Tower',
      category: 'Macarons & Petite Treats',
      url: 'https://images.unsplash.com/photo-1569864358642-9d1684040f43?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-cupcake',
      title: 'Madagascar Vanilla Cupcake',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1587668178277-295251f900ce?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-sourdough',
      title: 'Rustic Sourdough Boule',
      category: 'Artisan Breads',
      url: 'https://images.unsplash.com/photo-1589367920969-ab8e050bbb04?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-lemon-meringue',
      title: 'Meyer Lemon Meringue Tartlet',
      category: 'Tarts & Pies',
      url: 'https://images.unsplash.com/photo-1519869325930-281384150729?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-rose-cake',
      title: 'Rosewater Lychee Tea Cake',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1535141192574-5d4897c13136?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-pecan-tart',
      title: 'Salted Caramel Pecan Tart',
      category: 'Tarts & Pies',
      url: 'https://images.unsplash.com/photo-1550617931-e17a7b70dce2?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-danish',
      title: 'Wild Blueberry Cream Danish',
      category: 'Artisan Breads',
      url: 'https://images.unsplash.com/photo-1549520018-d7318ff02a9c?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-opera',
      title: 'Matcha Espresso Opera Cake',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-redvelvet',
      title: 'Velvet Truffle Swirl Cake',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1586788680434-30d324b2d46f?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-galette',
      title: 'Almond Peach Rustic Galette',
      category: 'Tarts & Pies',
      url: 'https://images.unsplash.com/photo-1562440499-64c9a111f713?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-hazelnut',
      title: 'Dark Chocolate Hazelnut Crunch',
      category: 'Cakes & TeaCakes',
      url: 'https://images.unsplash.com/photo-1606890737304-57a1ca8a5b62?auto=format&fit=crop&w=800&q=80',
    },
    {
      id: 'preset-focaccia',
      title: 'Artisan Herb & Olive Focaccia',
      category: 'Savory Creations',
      url: 'https://images.unsplash.com/photo-1586444248902-2f64eddc13df?auto=format&fit=crop&w=800&q=80',
    },
  ];

  function getSavedState(): any {
    return mongo ? mongo.readState() : readLocalState();
  }

  function readLocalState(): any {
    let found = false;
    for (const file of [dataFilePath, path.join(dataDir, 'shared-app-state.backup.json')]) {
      if (!fs.existsSync(file)) continue;
      found = true;
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch (error) { console.warn('Could not read saved state:', file); }
    }
    if (found) throw new Error('Saved state and backup are unreadable; refusing to overwrite them');
    return {};
  }

  async function saveStateDirect(state: any, previous: any) {
    state.stateRevision ||= previous.stateRevision || previous.serverSavedAt || crypto.randomUUID();
    if (mongo) return mongo.writeState(state, previous);
    const current = readLocalState();
    if (JSON.stringify(current) !== JSON.stringify(previous)) {
      throw new StateConflict();
    }
    const backup = Object.keys(previous).length ? previous : state;
    atomicWrite(path.join(dataDir, 'shared-app-state.backup.json'), JSON.stringify(backup, null, 2));
    atomicWrite(dataFilePath, JSON.stringify(state, null, 2));
  }

  function contentSecurityPolicy(nonce: string) {
    return [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}'`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'self'",
    ].join('; ');
  }

  function stateScript(state: any) {
    const json = JSON.stringify(state).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    return `<script id="server-app-state">window.__SERVER_APP_STATE__ = ${json};</script>`;
  }

  // Pastry Library API: GET all photos (presets + user uploads)
  app.get("/api/library-photos", async (_req, res) => {
    try {
      const state = await getSavedState();
      const photos = Array.isArray(state.libraryPhotos)
        ? state.libraryPhotos
        : DEFAULT_LIBRARY_PRESETS;
      return res.json({ success: true, photos });
    } catch (err) {
      console.error("Error fetching library photos:", err);
      return res.status(500).json({ error: "Failed to fetch library photos" });
    }
  });

  // Pastry Library API: POST new photo(s) to library
  app.post("/api/library-photos", async (req, res) => {
    try {
      const { photo, photos, dataUrl, title, category } = req.body || {};
      const previous = await getSavedState();
      const state = { ...previous };
      let currentPhotos: any[] = Array.isArray(state.libraryPhotos)
        ? [...state.libraryPhotos]
        : [...DEFAULT_LIBRARY_PRESETS];

      const toAdd: any[] = [];

      if (Array.isArray(photos)) {
        for (const [idx, p] of photos.entries()) {
          let url = p.url;
          if (url && typeof url === 'string' && url.startsWith('data:image/')) {
            url = await extractAndSaveBase64(url, `lib_${p.id || idx}`);
          }
          toAdd.push({
            id: p.id || `lib-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            title: p.title || 'Pastry Photo',
            category: p.category || 'Custom Uploads',
            url,
            isCustom: true,
            addedAt: p.addedAt || Date.now(),
          });
        }
      } else if (photo) {
        let url = photo.url;
        if (url && typeof url === 'string' && url.startsWith('data:image/')) {
          url = await extractAndSaveBase64(url, `lib_${photo.id || 'new'}`);
        }
        toAdd.push({
          id: photo.id || `lib-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          title: photo.title || 'Pastry Photo',
          category: photo.category || 'Custom Uploads',
          url,
          isCustom: true,
          addedAt: photo.addedAt || Date.now(),
        });
      } else if (dataUrl) {
        const savedUrl = await extractAndSaveBase64(dataUrl, 'lib');
        toAdd.push({
          id: `lib-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          title: title || 'Custom Pastry Photo',
          category: category || 'Custom Uploads',
          url: savedUrl,
          isCustom: true,
          addedAt: Date.now(),
        });
      }

      if (toAdd.length === 0) {
        return res.status(400).json({ error: "No photo provided to add" });
      }

      // Add to front of list
      currentPhotos = [...toAdd, ...currentPhotos];
      state.libraryPhotos = currentPhotos;
      state.serverSavedAt = new Date().toISOString();
      await saveStateDirect(state, previous);

      return res.json({ success: true, added: toAdd, photos: currentPhotos });
    } catch (err) {
      if (err instanceof StateConflict) {
        return res.status(409).json({ error: 'The website changed in another session. Reload before saving again.' });
      }
      console.error("Error adding to library:", err);
      return res.status(500).json({ error: "Failed to add photo to library" });
    }
  });

  // Pastry Library API: DELETE photo from library by ID
  app.delete("/api/library-photos/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const previous = await getSavedState();
      const state = { ...previous };
      let currentPhotos: any[] = Array.isArray(state.libraryPhotos)
        ? [...state.libraryPhotos]
        : [...DEFAULT_LIBRARY_PRESETS];

      currentPhotos = currentPhotos.filter((p) => p.id !== id);
      state.libraryPhotos = currentPhotos;
      state.serverSavedAt = new Date().toISOString();
      await saveStateDirect(state, previous);

      return res.json({ success: true, deletedId: id, photos: currentPhotos });
    } catch (err) {
      if (err instanceof StateConflict) {
        return res.status(409).json({ error: 'The website changed in another session. Reload before saving again.' });
      }
      console.error("Error deleting photo from library:", err);
      return res.status(500).json({ error: "Failed to delete photo from library" });
    }
  });

  // Pastry Library API: RESET to default presets
  app.post("/api/library-photos/reset", async (_req, res) => {
    try {
      const previous = await getSavedState();
      const state = { ...previous };
      state.libraryPhotos = [...DEFAULT_LIBRARY_PRESETS];
      state.serverSavedAt = new Date().toISOString();
      await saveStateDirect(state, previous);
      return res.json({ success: true, photos: DEFAULT_LIBRARY_PRESETS });
    } catch (err) {
      if (err instanceof StateConflict) {
        return res.status(409).json({ error: 'The website changed in another session. Reload before saving again.' });
      }
      console.error("Error resetting library:", err);
      return res.status(500).json({ error: "Failed to reset library" });
    }
  });

  // Shared Data API: GET server-synchronized app state
  app.get("/api/app-data", async (_req, res) => {
    try {
      const state = await getSavedState();
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ exists: Object.keys(state).length > 0, data: state });
    } catch (err) {
      console.error("Error reading shared data:", err);
      return res.status(500).json({ error: "Failed to read shared app state" });
    }
  });

  // Shared Data API: POST server-synchronized app state
  app.post("/api/app-data", async (req, res) => {
    try {
      const payload = req.body;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return res.status(400).json({ error: "Invalid payload" });
      }

      const prevState = await getSavedState();
      const expectedRevision = req.get('if-match');
      if (expectedRevision && expectedRevision !== (prevState.stateRevision || prevState.serverSavedAt || 'new')) {
        return res.status(409).json({ error: 'The website changed in another session. Reload before saving again.' });
      }

      const stateToSave: any = {
        ...prevState,
        ...payload,
        serverSavedAt: new Date().toISOString(),
      };

      // Deep merge backdropSettings so customUploadedImages and selectedWallpaperIds are preserved
      if (prevState.backdropSettings && payload.backdropSettings) {
        stateToSave.backdropSettings = {
          ...prevState.backdropSettings,
          ...payload.backdropSettings,
          customUploadedImages: Array.isArray(payload.backdropSettings.customUploadedImages)
            ? payload.backdropSettings.customUploadedImages
            : (prevState.backdropSettings.customUploadedImages || []),
          selectedWallpaperIds: Array.isArray(payload.backdropSettings.selectedWallpaperIds)
            ? payload.backdropSettings.selectedWallpaperIds
            : (prevState.backdropSettings.selectedWallpaperIds || []),
        };
      }

      const storedState = await replaceInlineImages(stateToSave, extractAndSaveBase64);
      storedState.stateRevision = crypto.randomUUID();
      await saveStateDirect(storedState, prevState);

      return res.json({ success: true, savedAt: storedState.serverSavedAt, data: storedState });
    } catch (err) {
      if (err instanceof StateConflict) {
        return res.status(409).json({ error: 'The website changed in another session. Reload before saving again.' });
      }
      console.error("Error saving shared data:", err);
      return res.status(500).json({ error: "Failed to persist shared app state" });
    }
  });

  // Helper to serve index.html with latest server state dynamically injected
  async function serveInjectedIndexHtml(filePath: string, res: express.Response) {
    try {
      if (!fs.existsSync(filePath)) {
        return res.status(200).send("<!doctype html><html><head><title>TeeCake Creations</title></head><body><div id='root'>Loading...</div></body></html>");
      }
      let html = fs.readFileSync(filePath, "utf-8");
      if (mongo || fs.existsSync(dataFilePath)) {
        const script = stateScript(await getSavedState());
        if (html.includes('<script id="server-app-state">')) {
          html = html.replace(/<script id="server-app-state">[\s\S]*?<\/script>/, () => script);
        } else {
          html = html.replace('</head>', `  ${script}\n</head>`);
        }
      }
      const nonce = crypto.randomBytes(16).toString('base64');
      html = html.replace('<script id="server-app-state">', () => `<script id="server-app-state" nonce="${nonce}">`);
      res.setHeader('Content-Security-Policy', contentSecurityPolicy(nonce));
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      return res.send(html);
    } catch (e) {
      console.error("Error serving injected index.html:", e);
      return res.sendFile(filePath);
    }
  }

  // Never send stack traces or file paths to the browser.
  const handleError: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = Number(error?.status) >= 400 && Number(error?.status) < 500 ? Number(error.status) : 500;
    if (status === 500) console.error('Request failed:', error);
    res.status(status).json({ error: status === 413 ? 'That upload is too large.' : status === 500 ? 'Something went wrong.' : 'Invalid request.' });
  };
  app.use('/api', (_req, res, next) => _req.path === '/teecake' ? next() : res.status(404).json({ error: 'Not found' }));

  if (serverless) {
    app.use(handleError);
    app.get(["/", "/index.html", "/admin", "/login", "/api/teecake"], (_req, res) => serveInjectedIndexHtml(path.join(distPath, "index.html"), res));
    return app;
  }

  if (isProduction) {
    app.use(express.static(distPath, { index: false }));
    app.get("*", (req, res) => {
      // Do not handle uploads or assets with index.html
      if (req.path.startsWith("/uploads/") || req.path.startsWith("/assets/")) {
        return res.status(404).send("Not found");
      }
      const indexPath = path.join(distPath, "index.html");
      return serveInjectedIndexHtml(indexPath, res);
    });
  } else {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true, allowedHosts: true },
        appType: "spa",
      });

      // Intercept HTML page requests in dev mode to inject window.__SERVER_APP_STATE__
      app.use(async (req, res, next) => {
        const isHtml = req.method === "GET" && (req.headers.accept?.includes("text/html") || req.path === "/" || req.path === "/index.html" || /^\/(?:admin|login)\/?$/i.test(req.path));
        if (isHtml && !req.path.startsWith("/api/") && !req.path.startsWith("/uploads/")) {
          try {
            const template = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf-8");
            let html = await vite.transformIndexHtml(req.originalUrl || "/", template);
            if (mongo || fs.existsSync(dataFilePath)) {
              const script = stateScript(await getSavedState());
              if (html.includes('<script id="server-app-state">')) {
                html = html.replace(/<script id="server-app-state">[\s\S]*?<\/script>/, () => script);
              } else {
                html = html.replace('</head>', `  ${script}\n</head>`);
              }
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
            return res.status(200).send(html);
          } catch (e) {
            return next(e);
          }
        }
        next();
      });

      app.use(vite.middlewares);
    } catch (err) {
      console.warn("Could not start Vite dev middleware, falling back to static files:", err);
      app.use(express.static(distPath, { index: false }));
      app.get("*", (_req, res) => serveInjectedIndexHtml(path.join(distPath, "index.html"), res));
    }
  }

  app.use(handleError);

  // Determine port: In AI Studio / Cloud Run, Nginx reverse-proxies port 8080 to internal port 3000.
  // Determine port:
  // In development container, Nginx reverse-proxies NGINX_PORT (8080) to internal port 3000 (DEFAULT_APP_PORT).
  // In production Cloud Run (Shared App), there is no Nginx: Cloud Run sends traffic directly to process.env.PORT (typically 8080).
  const portArgIndex = process.argv.indexOf("--port");
  const cliPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? parseInt(process.argv[portArgIndex + 1], 10) : NaN;

  let PORT = 3000;
  if (!isNaN(cliPort)) {
    PORT = cliPort;
  } else if (process.env.APP_PORT) {
    PORT = parseInt(process.env.APP_PORT, 10);
  } else if (process.env.NGINX_PORT) {
    // Development container with Nginx on port 8080 -> App must listen on internal port 3000
    PORT = parseInt(process.env.DEFAULT_APP_PORT || "3000", 10);
  } else if (process.env.PORT) {
    // Production Cloud Run (Shared App URL) -> App must listen on process.env.PORT (8080)
    PORT = parseInt(process.env.PORT, 10);
  } else {
    PORT = 3000;
  }

  // HOST=127.0.0.1 keeps the app reachable only through the reverse proxy on the same machine.
  const HOST = process.env.HOST || "0.0.0.0";
  const server = app.listen(PORT, HOST, () => {
    console.log(`Server running on http://${HOST}:${PORT} (production: ${isProduction})`);
  });

  // If in production and PORT is not 3000, also bind 3000 so any internal health checks or proxies succeed
  let secondaryServer: any = null;
  if (PORT !== 3000 && !process.env.NGINX_PORT) {
    try {
      secondaryServer = app.listen(3000, HOST, () => {
        console.log(`Secondary listener active on http://0.0.0.0:3000`);
      });
      secondaryServer.on("error", (e: any) => {
        console.log("Secondary port 3000 not bound:", e.message);
      });
    } catch (e) {}
  }

  const shutdown = () => {
    server.close(async () => {
      await mongo?.close();
      if (secondaryServer) {
        secondaryServer.close(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
