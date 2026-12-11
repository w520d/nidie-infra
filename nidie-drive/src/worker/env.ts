export interface Env {
  DRIVE: R2Bucket;
  ASSETS?: Fetcher;
  DB: D1Database;
  ADMIN_USERNAME: string;
  ADMIN_PASSWORD: string;
  JWT_SECRET: string;
  TURNSTILE_ENABLED?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  // WebDAV credentials, separate from the web admin login. The password can
  // be reset from the settings UI; a reset stores a PBKDF2 hash in D1 meta
  // (webdav_password_hash) which then takes precedence over this secret.
  WEBDAV_USER?: string;
  WEBDAV_PASSWORD?: string;
  // R2 S3 direct upload (presigned PUTs, admin session only). All three
  // secrets must be set or direct upload stays disabled and uploads keep
  // relaying through the Worker exactly as before. See docs/direct-upload.md.
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_S3_ENDPOINT?: string;
}

export interface Variables {
  username: string;
  /** 'session' = admin cookie, 'pat' = Personal Access Token. */
  authType?: 'session' | 'pat';
  tokenId?: string;
  scopes?: string[];
}

export type AppEnv = { Bindings: Env; Variables: Variables };
