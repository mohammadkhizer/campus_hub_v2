import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongod: MongoMemoryServer | null = null;
let activeUri: string | null = null;

/**
 * Refuses to run against any database unless its host is `localhost`
 * and its database name ends with `_test`.
 */
export function assertSafeLocalTestMongoUri(uri: string): { uri: string; dbName: string } {
  if (!uri || typeof uri !== 'string') {
    throw new Error('Test MongoDB URI is missing.');
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`Invalid Test MongoDB URI: ${uri}`);
  }

  if (parsed.protocol !== 'mongodb:') {
    throw new Error(`Refusing non-local MongoDB protocol "${parsed.protocol}". Only mongodb:// on localhost is allowed.`);
  }

  if (parsed.hostname.toLowerCase() !== 'localhost') {
    throw new Error(
      `Refusing to run real-DB tests against host "${parsed.hostname}". Host must be "localhost".`
    );
  }

  const dbName = parsed.pathname.replace(/^\//, '').split('/')[0] || '';
  if (!dbName || !dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run real-DB tests against database "${dbName}". Database name must end with "_test".`
    );
  }

  return { uri, dbName };
}

export async function startRealTestMongo(): Promise<string> {
  if (activeUri && mongoose.connection.readyState === 1) {
    return activeUri;
  }

  let uri = process.env.MONGODB_TEST_URI?.trim();
  if (!uri) {
    mongod = await MongoMemoryServer.create({
      instance: {
        ip: '127.0.0.1',
        dbName: 'campus_hub_test',
      },
    });
    const rawUri = mongod.getUri('campus_hub_test');
    const parsed = new URL(rawUri);
    parsed.hostname = 'localhost';
    uri = parsed.toString();
  }

  assertSafeLocalTestMongoUri(uri);
  activeUri = uri;

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  return uri;
}

export async function stopRealTestMongo(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (mongod) {
    await mongod.stop();
    mongod = null;
  }
  activeUri = null;
}

