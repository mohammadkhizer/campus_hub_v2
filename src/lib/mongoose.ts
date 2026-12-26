import mongoose from 'mongoose';
import { env } from './env';
import { logger } from './logger';

const MONGODB_URI = env.MONGODB_URI;
const MONGODB_BACKUP_URI = env.MONGODB_BACKUP_URI;

/**
 * Global is used here to maintain a cached connection across hot reloads in development.
 * This prevents connections from growing exponentially during API Route usage.
 */
let cached = (global as any).mongoose;

if (!cached) {
  cached = (global as any).mongoose = { conn: null, promise: null, isBackup: false };
}

async function dbConnect() {
  if (cached.conn) {
    return cached.conn;
  }

  if (!MONGODB_URI) {
    throw new Error('MONGODB_URI is not defined. Check your environment configuration.');
  }

  if (!cached.promise) {
    const opts = {
      bufferCommands: false,
      serverSelectionTimeoutMS: 5000, 
      socketTimeoutMS: 10000,
      family: 4, // Force IPv4 to avoid potential DNS issues
      maxPoolSize: 10,
      minPoolSize: 2,
      maxIdleTimeMS: 30000,
      heartbeatFrequencyMS: 10000,
    };

    logger.info('DB: Creating new connection promise');
    cached.promise = mongoose.connect(MONGODB_URI, opts).then((m) => {
      logger.info('✅ DB: Connected to Primary');
      cached.isBackup = false;
      return m;
    }).catch((err) => {
      logger.error('❌ DB: Primary Connection Failed (automatic failover disabled)', { error: err.message, skipPersist: true });
      cached.promise = null;
      throw err;
    });
  }

  try {
    cached.conn = await cached.promise;
  } catch (e: any) {
    cached.promise = null;
    throw e;
  }

  return cached.conn;
}

export function isUsingBackup() {
  return cached.isBackup;
}

export default dbConnect;
