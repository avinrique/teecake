import { createHash } from 'node:crypto';

export function decodeImage(dataUrl: string, prefix = 'media') {
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif|avif);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw new Error('Unsupported or invalid image data');

  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.toString('base64') !== match[2]) throw new Error('Invalid image encoding');

  const extension = match[1] === 'jpeg' ? 'jpg' : match[1];
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 24);
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) || 'media';
  return { filename: `${safePrefix}_${hash}.${extension}`, bytes };
}

export async function replaceInlineImages(
  value: unknown,
  save: (dataUrl: string) => Promise<string>,
): Promise<any> {
  if (typeof value === 'string' && value.startsWith('data:image/')) return save(value);
  if (Array.isArray(value)) return Promise.all(value.map(item => replaceInlineImages(item, save)));
  if (value && typeof value === 'object') {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) =>
      [key, await replaceInlineImages(item, save)] as const
    ));
    return Object.fromEntries(entries);
  }
  return value;
}
