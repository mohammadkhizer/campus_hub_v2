import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Redis } from '@upstash/redis';

export interface ErasureLedgerEntry {
  erasedUserIdHmac: string;
  erasedAt: string;
}

export interface LedgerRedisClient {
  hset: (key: string, kv: Record<string, string>) => Promise<any>;
  hgetall: (key: string) => Promise<Record<string, string> | null>;
}

export function getLedgerEnvScope(): string {
  return (process.env.VERCEL_ENV || process.env.NODE_ENV || 'development').toLowerCase();
}

export function getErasureLedgerRedisKey(envScope = getLedgerEnvScope()): string {
  return `erasure_ledger:${envScope}:entries`;
}

export function getErasureLedgerPath(envScope = getLedgerEnvScope()): string {
  return process.env.ERASURE_LEDGER_PATH
    ? path.resolve(process.env.ERASURE_LEDGER_PATH)
    : path.resolve('backups', `erasure-ledger.${envScope}.jsonl`);
}

export function getLedgerHmacSecret(): string {
  const secret = process.env.ERASURE_LEDGER_HMAC_SECRET;
  if (!secret || secret.length < 32) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('ERASURE_LEDGER_HMAC_SECRET (min 32 chars) is required in production.');
    }
    return secret || 'dev-only-erasure-ledger-hmac-secret-32c';
  }
  return secret;
}

export function computeUserIdHmac(userId: string, secret = getLedgerHmacSecret()): string {
  return crypto.createHmac('sha256', secret).update(userId, 'utf8').digest('hex');
}

function getDefaultRedisClient(): LedgerRedisClient | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const client = new Redis({ url, token });
  return {
    hset: (key, kv) => client.hset(key, kv),
    hgetall: (key) => client.hgetall(key) as Promise<Record<string, string> | null>,
  };
}

/**
 * Records a keyed-HMAC erasure entry BEFORE any deletion occurs.
 * - Uses HSET (idempotent on retries, no TTL).
 * - Separates Preview / Production / Dev keys by environment scope.
 * - In production, Upstash Redis is mandatory (throws if unavailable).
 */
export async function recordErasureInLedger(
  userId: string,
  options: {
    redisClient?: LedgerRedisClient | null;
    ledgerPath?: string;
    hmacSecret?: string;
    envScope?: string;
  } = {}
): Promise<ErasureLedgerEntry> {
  const envScope = options.envScope || getLedgerEnvScope();
  const secret = options.hmacSecret || getLedgerHmacSecret();
  const erasedUserIdHmac = computeUserIdHmac(userId, secret);
  const entry: ErasureLedgerEntry = {
    erasedUserIdHmac,
    erasedAt: new Date().toISOString(),
  };

  const isProd = process.env.NODE_ENV === 'production';
  const redis = options.redisClient !== undefined ? options.redisClient : getDefaultRedisClient();

  if (redis) {
    const redisKey = getErasureLedgerRedisKey(envScope);
    // No TTL: persistent hash entry keyed by HMAC (safe & idempotent on retries)
    await redis.hset(redisKey, { [erasedUserIdHmac]: entry.erasedAt });
    return entry;
  }

  if (isProd) {
    throw new Error('Upstash Redis is required in production to persist the erasure ledger.');
  }

  // Non-production local file fallback (deduplicated by HMAC)
  const ledgerPath = options.ledgerPath || getErasureLedgerPath(envScope);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const existing = readLocalLedgerFile(ledgerPath);
  if (!existing.some((e) => e.erasedUserIdHmac === erasedUserIdHmac)) {
    fs.appendFileSync(ledgerPath, JSON.stringify(entry) + '\n', 'utf8');
  }
  return entry;
}

function readLocalLedgerFile(ledgerPath: string): ErasureLedgerEntry[] {
  if (!fs.existsSync(ledgerPath)) return [];
  return fs
    .readFileSync(ledgerPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ErasureLedgerEntry);
}

/**
 * Reads the durable erasure ledger.
 * Throws if the ledger cannot be read OR if it is empty (unless allowEmpty=true).
 */
export async function readDurableErasureLedger(
  options: {
    redisClient?: LedgerRedisClient | null;
    ledgerPath?: string;
    envScope?: string;
    allowEmpty?: boolean;
  } = {}
): Promise<ErasureLedgerEntry[]> {
  const envScope = options.envScope || getLedgerEnvScope();
  const isProd = process.env.NODE_ENV === 'production';
  const redis = options.redisClient !== undefined ? options.redisClient : getDefaultRedisClient();

  let entries: ErasureLedgerEntry[] = [];

  if (redis) {
    const redisKey = getErasureLedgerRedisKey(envScope);
    const map = await redis.hgetall(redisKey);
    if (!map) {
      throw new Error(`Erasure ledger unavailable or uninitialized for scope "${envScope}".`);
    }
    entries = Object.entries(map).map(([erasedUserIdHmac, erasedAt]) => ({
      erasedUserIdHmac,
      erasedAt,
    }));
  } else if (isProd) {
    throw new Error('Upstash Redis is required in production to read the erasure ledger.');
  } else {
    const ledgerPath = options.ledgerPath || getErasureLedgerPath(envScope);
    if (!fs.existsSync(ledgerPath)) {
      throw new Error(`Erasure ledger file not found at ${ledgerPath}`);
    }
    entries = readLocalLedgerFile(ledgerPath);
  }

  if (entries.length === 0 && !options.allowEmpty) {
    throw new Error(
      'Erasure ledger is empty. Refusing to treat an empty ledger as a successful replay; pass allowEmpty=true only if zero erasures have ever occurred.'
    );
  }

  return entries;
}

/**
 * Replays erasures against a restored database by matching user IDs via HMAC.
 * Safe and idempotent if run multiple times.
 */
export async function replayErasureLedger(
  dbAdapter: {
    listUserIds: () => Promise<string[]>;
    eraseUserById: (userId: string) => Promise<void>;
  },
  options: {
    redisClient?: LedgerRedisClient | null;
    ledgerPath?: string;
    hmacSecret?: string;
    envScope?: string;
    allowEmpty?: boolean;
  } = {}
): Promise<{ ledgerCount: number; reErasedCount: number }> {
  const entries = await readDurableErasureLedger(options);
  const secret = options.hmacSecret || getLedgerHmacSecret();
  const hmacSet = new Set(entries.map((e) => e.erasedUserIdHmac));

  const userIds = await dbAdapter.listUserIds();
  let reErasedCount = 0;

  for (const uid of userIds) {
    const h = computeUserIdHmac(uid, secret);
    if (hmacSet.has(h)) {
      await dbAdapter.eraseUserById(uid);
      reErasedCount += 1;
    }
  }

  return { ledgerCount: entries.length, reErasedCount };
}

/**
 * Exports the erasure ledger encrypted (AES-256-GCM) with SHA-256 checksum for off-account storage.
 */
export async function exportEncryptedLedgerToDir(
  outDir: string,
  encryptionKey: string,
  options: {
    redisClient?: LedgerRedisClient | null;
    ledgerPath?: string;
    envScope?: string;
  } = {}
): Promise<{ file: string; count: number; sha256: string }> {
  if (!encryptionKey || encryptionKey.length < 16) {
    throw new Error('A backup encryption key (min 16 chars) is required.');
  }
  const entries = await readDurableErasureLedger({ ...options, allowEmpty: true });
  const key = crypto.createHash('sha256').update(encryptionKey, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(entries);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = JSON.stringify({
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  });

  fs.mkdirSync(outDir, { recursive: true });
  const file = 'erasure-ledger.json.enc';
  fs.writeFileSync(path.join(outDir, file), envelope, 'utf8');
  const sha256 = crypto.createHash('sha256').update(envelope, 'utf8').digest('hex');
  fs.writeFileSync(
    path.join(outDir, 'erasure-ledger.manifest.json'),
    JSON.stringify({ file, count: entries.length, sha256, exportedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );
  return { file, count: entries.length, sha256 };
}
