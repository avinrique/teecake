import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { decodeImage, replaceInlineImages } from '../image-storage.ts';
import { connectStorage } from '../mongo-storage.ts';

const uri = process.env.MONGODB_URI;
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
if (!uri && !dryRun) throw new Error('Set MONGODB_URI before importing TeeCake data');
const dataDir = resolve(args.find(arg => arg !== '--dry-run') || process.env.DATA_DIR || 'data');
const originalState = JSON.parse(await readFile(join(dataDir, 'shared-app-state.json'), 'utf8'));
if (!originalState || typeof originalState !== 'object' || Array.isArray(originalState) || !Object.keys(originalState).length) {
  throw new Error('Expected a non-empty TeeCake state object');
}

const files = new Map<string, Buffer>();
const uploadDirs = [join(dataDir, 'uploads'), resolve('public/uploads'), resolve('dist/uploads')];
for (const directory of uploadDirs) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile() || files.has(entry.name) || !/^[a-zA-Z0-9_-]+\.(png|jpe?g|webp|gif|avif)$/i.test(entry.name)) continue;
    const bytes = await readFile(join(directory, entry.name));
    if (bytes.length > 4_400_000) throw new Error(`Image exceeds the Vercel response limit: ${entry.name}`);
    files.set(entry.name, bytes);
  }
}

const state = await replaceInlineImages(originalState, async dataUrl => {
  const { filename, bytes } = decodeImage(dataUrl);
  if (bytes.length > 4_400_000) throw new Error(`Image exceeds the Vercel response limit: ${filename}`);
  files.set(filename, bytes);
  return `/uploads/${filename}`;
});

const missing = new Set<string>();
function verifyImageReferences(value: unknown) {
  if (typeof value === 'string' && value.startsWith('/uploads/')) {
    const name = value.slice('/uploads/'.length).split(/[?#]/, 1)[0];
    if (!files.has(name)) missing.add(name);
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(verifyImageReferences);
  }
}
verifyImageReferences(state);
if (missing.size) console.warn(`${missing.size} image URLs have no local upload and will be preserved:\n${[...missing].join("\n")}`);

if (dryRun) {
  console.log(`Ready to import TeeCake state and ${files.size} photos.`);
  process.exit(0);
}

const storage = connectStorage(uri);
try {
  if (Object.keys(await storage.readState()).length) throw new Error('The destination already has TeeCake state');
  for (const [name, bytes] of files) await storage.saveImage(name, bytes);
  state.stateRevision ||= randomUUID();
  await storage.writeState(state, {});
  console.log(`Imported TeeCake state and ${files.size} photos.`);
} finally {
  await storage.close();
}
