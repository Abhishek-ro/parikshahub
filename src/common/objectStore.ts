import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { env } from './config.js';

export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  ensureReady(): Promise<void>;
}

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();

  async put(key: string, body: Buffer): Promise<void> {
    this.objects.set(key, Buffer.from(body));
  }

  async get(key: string): Promise<Buffer | null> {
    return this.objects.get(key) ?? null;
  }

  async ensureReady(): Promise<void> {}
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code ?? '';
      if (attempt >= 25 || !RETRY_CODES.has(code)) {
        await fs.rm(from, { force: true }).catch(() => undefined);
        throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 4 + attempt * 4));
    }
  }
}

export class FsObjectStore implements ObjectStore {
  constructor(private readonly dir: string) {}

  private pathFor(key: string): string {
    return path.join(this.dir, ...key.split('/'));
  }

  async put(key: string, body: Buffer): Promise<void> {
    const target = this.pathFor(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(temp, body);
    await renameWithRetry(temp, target);
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.pathFor(key));
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async ensureReady(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
  }
}

export interface S3Settings {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  forcePathStyle: boolean;
}

export function s3SettingsFromEnv(): S3Settings {
  return {
    endpoint: env('S3_ENDPOINT', 'http://localhost:8333'),
    region: env('S3_REGION', 'us-east-1'),
    accessKey: env('S3_ACCESS_KEY', 'parikshahub'),
    secretKey: env('S3_SECRET_KEY', 'parikshahub-secret'),
    bucket: env('S3_BUCKET', 'parikshahub'),
    forcePathStyle: env('S3_FORCE_PATH_STYLE', 'true') === 'true',
  };
}

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;

  constructor(private readonly settings: S3Settings) {
    this.client = new S3Client({
      endpoint: settings.endpoint,
      region: settings.region,
      forcePathStyle: settings.forcePathStyle,
      credentials: { accessKeyId: settings.accessKey, secretAccessKey: settings.secretKey },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async ensureReady(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.settings.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.settings.bucket }));
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.settings.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.settings.bucket, Key: key }));
      if (!res.Body) {
        return null;
      }
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') {
        return null;
      }
      throw err;
    }
  }
}

export function createObjectStore(): ObjectStore {
  const mode = env('OBJECT_STORE', 's3');
  if (mode === 'memory') {
    return new MemoryObjectStore();
  }
  if (mode.startsWith('fs:')) {
    return new FsObjectStore(mode.slice(3));
  }
  return new S3ObjectStore(s3SettingsFromEnv());
}
