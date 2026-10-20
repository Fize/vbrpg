import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

describe("api config", () => {
  it("reads the database url and derives development origins", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://localhost:5432/vbrpg",
      AUTH_TOKEN_SECRET: "test-secret-that-is-long-enough",
    });

    expect(config.databaseUrl).toBe("postgres://localhost:5432/vbrpg");
    expect(config.trustedOrigins.length).toBeGreaterThan(0);
    expect(config.sessionCookieSecure).toBe(false);
    // Capacity tuning is per process; the old fixed 10 stays the default.
    expect(config.databasePoolMax).toBe(10);
    // Brute-force guards keep their production defaults unless a test run says otherwise.
    expect(config.loginIpLimitPerMinute).toBe(10);
    expect(config.loginAccountLimitPerMinute).toBe(5);
  });

  it("takes the database pool size from the environment", () => {
    expect(loadConfig({ NODE_ENV: "test", DATABASE_POOL_MAX: "40" }).databasePoolMax).toBe(40);
    expect(() => loadConfig({ NODE_ENV: "test", DATABASE_POOL_MAX: "0" })).toThrow();
  });

  it("requires the master key and https origins in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/PLATFORM_CREDENTIAL_KEY/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        PLATFORM_CREDENTIAL_KEY: "YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE=",
      }),
    ).toThrow(/TRUSTED_WEB_ORIGINS/);
  });
});
