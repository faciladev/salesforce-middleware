declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    COURIER: DurableObjectNamespace;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
