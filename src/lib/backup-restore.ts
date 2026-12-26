import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { EJSON } from 'bson';

export interface BackupIndexMeta {
  key: Record<string, any>;
  name?: string;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, any>;
}

export interface BackupCollectionMeta {
  file: string;
  count: number;
  sha256: string;
  indexes?: BackupIndexMeta[];
}

export interface BackupManifest {
  version: number;
  encrypted: boolean;
  createdAt: string;
  collections: Record<string, BackupCollectionMeta>;
}

export interface BackupSourceClient {
  listCollections: () => Promise<string[]>;
  readCollection: (name: string) => Promise<any[]>;
  listIndexes?: (name: string) => Promise<any[]>;
}

export interface RestoreTargetClient {
  isCollectionEmpty: (name: string) => Promise<boolean>;
  insertCollection: (name: string, docs: any[]) => Promise<void>;
  createIndex?: (
    name: string,
    key: Record<string, any>,
    options: Record<string, any>
  ) => Promise<void>;
}

export interface ExportOptions {
  encryptionKey: string;
}

export interface RestoreOptions {
  targetUri: string;
  primaryUri?: string;
  encryptionKey: string;
  collections?: string[];
  dryRun?: boolean;
  allowNonEmpty?: boolean;
}

function deriveAesKey(secret: string): Buffer {
  if (!secret || secret.length < 16) {
    throw new Error('A backup encryption key (min 16 chars) is required.');
  }
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

function encryptPayload(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  });
}

function decryptPayload(envelopeRaw: string, key: Buffer): string {
  const envelope = JSON.parse(envelopeRaw);
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const data = Buffer.from(envelope.data, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Normalizes a MongoDB connection URI to (sorted hosts + database name),
 * ignoring credentials, query parameters, trailing slashes, and protocol differences.
 */
export function normalizeMongoTarget(uri: string): string {
  const trimmed = uri.trim();
  const schemeMatch = trimmed.match(/^(mongodb(?:\+srv)?):\/\/(.+)$/i);
  if (!schemeMatch) {
    return trimmed.toLowerCase();
  }
  const rest = schemeMatch[2];
  const atIdx = rest.lastIndexOf('@');
  const hostAndPath = atIdx >= 0 ? rest.slice(atIdx + 1) : rest;
  const [authorityPath] = hostAndPath.split('?');
  const slashIdx = authorityPath.indexOf('/');
  const hostsRaw = slashIdx >= 0 ? authorityPath.slice(0, slashIdx) : authorityPath;
  const dbName = slashIdx >= 0 ? authorityPath.slice(slashIdx + 1).replace(/\/+$/, '') : '';
  const hosts = hostsRaw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .sort()
    .join(',');
  return `${hosts}/${dbName.toLowerCase()}`;
}

export async function exportCollectionsToDir(
  source: BackupSourceClient,
  outDir: string,
  onlyCollections?: string[],
  options?: ExportOptions
): Promise<BackupManifest> {
  const key = deriveAesKey(options?.encryptionKey || '');
  fs.mkdirSync(outDir, { recursive: true });

  const allCollections = await source.listCollections();
  const targetCollections = onlyCollections?.length
    ? allCollections.filter((c) => onlyCollections.includes(c))
    : allCollections.filter((c) => !c.startsWith('system.'));

  const manifest: BackupManifest = {
    version: 2,
    encrypted: true,
    createdAt: new Date().toISOString(),
    collections: {},
  };

  for (const colName of targetCollections) {
    const docs = await source.readCollection(colName);
    const serialized = EJSON.stringify(docs, { relaxed: false });
    const encryptedEnvelope = encryptPayload(serialized, key);
    const fileName = `${colName}.json.enc`;
    const filePath = path.join(outDir, fileName);

    fs.writeFileSync(filePath, encryptedEnvelope, 'utf8');

    let indexes: BackupIndexMeta[] | undefined;
    if (source.listIndexes) {
      const rawIndexes = await source.listIndexes(colName);
      indexes = rawIndexes
        .filter((idx: any) => !(idx.key && Object.keys(idx.key).length === 1 && idx.key._id === 1))
        .map((idx: any) => ({
          key: idx.key,
          ...(idx.name ? { name: idx.name } : {}),
          ...(idx.unique ? { unique: true } : {}),
          ...(idx.sparse ? { sparse: true } : {}),
          ...(idx.expireAfterSeconds !== undefined ? { expireAfterSeconds: idx.expireAfterSeconds } : {}),
          ...(idx.partialFilterExpression ? { partialFilterExpression: idx.partialFilterExpression } : {}),
        }));
    }

    manifest.collections[colName] = {
      file: fileName,
      count: docs.length,
      sha256: sha256Hex(encryptedEnvelope),
      ...(indexes && indexes.length > 0 ? { indexes } : {}),
    };
  }

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export async function restoreCollectionsFromDir(
  target: RestoreTargetClient,
  backupDir: string,
  options: RestoreOptions
): Promise<{ restoredCollections: string[]; dryRun: boolean }> {
  const {
    targetUri,
    primaryUri,
    encryptionKey,
    collections,
    dryRun = false,
    allowNonEmpty = false,
  } = options;

  if (!targetUri) {
    throw new Error('targetUri is required for restore.');
  }

  if (primaryUri && normalizeMongoTarget(targetUri) === normalizeMongoTarget(primaryUri)) {
    throw new Error(
      'Refusing to restore over the primary MONGODB_URI target. Restore to a separate cluster/database.'
    );
  }

  const key = deriveAesKey(encryptionKey);

  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found at ${manifestPath}`);
  }

  const manifest: BackupManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const available = Object.keys(manifest.collections);
  const toRestore = collections?.length
    ? available.filter((c) => collections.includes(c))
    : available;

  const restoredCollections: string[] = [];

  for (const colName of toRestore) {
    const meta = manifest.collections[colName];
    const filePath = path.join(backupDir, meta.file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing backup file for collection ${colName}: ${filePath}`);
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const actualHash = sha256Hex(raw);
    if (actualHash !== meta.sha256) {
      throw new Error(`Checksum mismatch for ${colName}: expected ${meta.sha256}, got ${actualHash}`);
    }

    const plaintext = manifest.encrypted ? decryptPayload(raw, key) : raw;
    const docs = EJSON.parse(plaintext) as any[];
    if (!Array.isArray(docs)) {
      throw new Error(`Invalid backup payload for ${colName}: expected array.`);
    }

    if (!dryRun) {
      const empty = await target.isCollectionEmpty(colName);
      if (!empty && !allowNonEmpty) {
        throw new Error(
          `Target collection "${colName}" is not empty. Restore into a clean target database.`
        );
      }
      if (docs.length > 0) {
        await target.insertCollection(colName, docs);
      }
      if (target.createIndex && meta.indexes) {
        for (const idx of meta.indexes) {
          const { key: idxKey, ...idxOpts } = idx;
          await target.createIndex(colName, idxKey, idxOpts);
        }
      }
    }

    restoredCollections.push(colName);
  }

  return { restoredCollections, dryRun };
}
