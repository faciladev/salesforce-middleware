declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    COURIER: DurableObjectNamespace;
    ADMIN_TOKEN: string;
    ALERT_WEBHOOK_URL: string;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
