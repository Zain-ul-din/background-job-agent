import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { seedRole, setupTestDb } from "./helpers/db";

// Only the Gmail API is mocked, so these assert on the real MIME message.
const send = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/email/gmail-client", () => ({
  createGmailClient: async () => ({ users: { messages: { send } } }),
}));

const { applyJobUsingEmail } = await import("../src/lib/apply-job");

const classification = {
  classification: "relevant" as const,
  confidence: 0.9,
  recommendedRole: "frontend-engineer",
};
const PDF = "%PDF-1.4 fake resume";
const dir = mkdtempSync(join(tmpdir(), "resume-"));
const resume = join(dir, "My_Resume.pdf");

const sentMime = () =>
  Buffer.from(send.mock.calls[0][0].requestBody.raw, "base64url").toString();

beforeAll(async () => {
  writeFileSync(resume, PDF);
  await setupTestDb();
  await seedRole();
});
beforeEach(() => {
  send.mockReset().mockResolvedValue({ data: { threadId: "t1" } });
  vi.unstubAllEnvs();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true });
});

describe("applyJobUsingEmail", () => {
  it("attaches the resume when RESUME_PATH is set", async () => {
    vi.stubEnv("RESUME_PATH", resume);

    await applyJobUsingEmail("jobs@techcorp.io", classification);

    const mime = sentMime();
    expect(mime).toContain("Content-Type: application/pdf; name=My_Resume.pdf");
    expect(mime).toContain("Content-Disposition: attachment; filename=My_Resume.pdf");
    expect(mime).toContain(Buffer.from(PDF).toString("base64"));
    expect(mime).toContain("love to apply for this role");
  });

  it("sends without an attachment when RESUME_PATH is empty", async () => {
    vi.stubEnv("RESUME_PATH", "");

    await applyJobUsingEmail("jobs@techcorp.io", classification);

    expect(sentMime()).not.toContain("Content-Disposition: attachment");
  });

  it("does not send when the resume file is missing", async () => {
    vi.stubEnv("RESUME_PATH", join(dir, "nope.pdf"));

    await expect(
      applyJobUsingEmail("jobs@techcorp.io", classification),
    ).rejects.toThrow(/ENOENT/);
    expect(send).not.toHaveBeenCalled();
  });
});
