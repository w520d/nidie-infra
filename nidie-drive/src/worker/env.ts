export interface Env {
  DRIVE: R2Bucket;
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
}

export interface Variables {
  username: string;
}

export type AppEnv = { Bindings: Env; Variables: Variables };
