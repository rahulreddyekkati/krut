// Runs before every test file. auth.ts refuses to load without JWT_SECRET, and the
// cron routes compare against CRON_SECRET.
process.env.JWT_SECRET ??= "test-jwt-secret-do-not-use-in-prod";
process.env.CRON_SECRET ??= "test-cron-secret";
// Keep the real mailer from ever opening an SMTP connection during tests.
delete process.env.SMTP_HOST;

// Routes log heavily (rollover traces, handled errors); keep test output readable.
// Set TEST_LOGS=1 to see them.
import { vi } from "vitest";
if (!process.env.TEST_LOGS) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
}
