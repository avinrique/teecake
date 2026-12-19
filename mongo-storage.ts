import { type Binary, MongoClient, MongoServerError } from 'mongodb';
import { createHash, randomUUID } from 'node:crypto';

type State = Record<string, any>;

export class StateConflict extends Error {}

export function connectStorage(uri: string) {
  const client = new MongoClient(uri, { maxPoolSize: 5, serverSelectionTimeoutMS: 5000 });
  const db = client.db(process.env.MONGODB_DB || 'teecake');
  const states = db.collection<{ _id: string; version: string; state: State }>('site');
  const images = db.collection<{ _id: string; base64?: string; bytes?: Binary }>('images');
  const sessions = db.collection<{ _id: string; email: string; expires: Date }>('sessions');
  const attempts = db.collection<{ _id: string; count: number; expires: Date }>('loginAttempts');

  const versions = new WeakMap<State, string>();
  let ready: Promise<unknown>;
  function prepare() {
    ready ??= Promise.all([
      sessions.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
      attempts.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    ]).catch(error => {
      ready = undefined;
      throw error;
    });
    return ready;
  }

  const sessionId = (token: string) => createHash('sha256').update(token).digest('hex');

  return {
    close: () => client.close(),
    async readState() {
      const document = await states.findOne({ _id: 'shared' });
      if (!document) return {};
      versions.set(document.state, document.version);
      return document.state;
    },
    async writeState(state: State, previous: State) {
      const previousVersion = versions.get(previous);
      const version = randomUUID();
      if (previousVersion) {
        const result = await states.updateOne({ _id: 'shared', version: previousVersion }, { $set: { state, version } });
        if (!result.matchedCount) throw new StateConflict();
      } else {
        try {
          await states.insertOne({ _id: 'shared', state, version });
        } catch (error) {
          if (error instanceof MongoServerError && error.code === 11000) throw new StateConflict();
          throw error;
        }
      }
    },
    async saveImage(filename: string, bytes: Buffer) {
      await images.updateOne({ _id: filename }, { $setOnInsert: { base64: bytes.toString('base64') } }, { upsert: true });
    },
    async readImage(filename: string) {
      const image = await images.findOne({ _id: filename });
      if (image?.base64) return Buffer.from(image.base64, 'base64');
      return image?.bytes?.value();
    },
    async readSession(token: string) {
      if (!token) return null;
      return sessions.findOne({ _id: sessionId(token), expires: { $gt: new Date() } });
    },
    async deleteSession(token: string) {
      if (token) await sessions.deleteOne({ _id: sessionId(token) });
    },
    async saveSession(token: string, email: string, expires: number) {
      await prepare();
      await sessions.insertOne({ _id: sessionId(token), email, expires: new Date(expires) });
    },
    async recordAttempt(ip: string, now: number) {
      await prepare();
      const windowMs = 15 * 60 * 1000;
      const bucket = Math.floor(now / windowMs);
      const filter = { _id: `${ip}:${bucket}` };
      const update = { $inc: { count: 1 }, $setOnInsert: { expires: new Date((bucket + 1) * windowMs) } };
      const entry = await attempts.findOneAndUpdate(filter, update, { upsert: true, returnDocument: 'after' })
        .catch(error => {
          if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
          return attempts.findOneAndUpdate(filter, update, { returnDocument: 'after' });
        });
      return entry.count;
    },
  };
}
