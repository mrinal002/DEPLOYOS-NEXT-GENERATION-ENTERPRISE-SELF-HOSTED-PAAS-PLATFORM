import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { Config } from '../core/config.js';
import { log } from '../core/infra.js';

/** Signs upload and download URLs, so agents never hold storage credentials. */
@Injectable()
export class Objects implements OnApplicationBootstrap {
  private s3?: S3Client;
  private head?: S3Client;
  constructor(private config: Config) {
    if (!config.S3_ENDPOINT || !config.S3_BUCKET || !config.S3_ACCESS_KEY || !config.S3_SECRET_KEY) return;
    const base = {
      region: config.S3_REGION,
      forcePathStyle: true,
      credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
    };
    this.s3 = new S3Client({ ...base, endpoint: config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT });
    this.head = new S3Client({ ...base, endpoint: config.S3_ENDPOINT });
  }
  /** Creates the bucket on a new installation. A storage outage must not stop the control plane from starting. */
  onApplicationBootstrap() {
    if (!this.head) return;
    const Bucket = this.config.S3_BUCKET;
    void this.head
      .send(new HeadBucketCommand({ Bucket }))
      .catch(() => this.head!.send(new CreateBucketCommand({ Bucket })))
      .catch((err) => log.error({ err, Bucket }, 'object storage is not ready, so backups will fail'));
  }
  get enabled() {
    return !!this.s3;
  }
  uploadUrl = (Key: string) =>
    getSignedUrl(this.s3!, new PutObjectCommand({ Bucket: this.config.S3_BUCKET, Key }), { expiresIn: 21600 });
  downloadUrl = (Key: string) =>
    getSignedUrl(this.s3!, new GetObjectCommand({ Bucket: this.config.S3_BUCKET, Key }), { expiresIn: 21600 });
  size = async (Key: string) =>
    (await this.head!.send(new HeadObjectCommand({ Bucket: this.config.S3_BUCKET, Key }))).ContentLength ?? 0;
}
