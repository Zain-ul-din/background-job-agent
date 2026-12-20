import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { oAuthSessionsTable } from "../src/lib/db/schema";
import { setupTestDb } from "./helpers/db";

const oauth = vi.hoisted(() => ({
  setCredentials: vi.fn(),
  getAccessToken: vi.fn(),
}));
vi.mock("../src/lib/auth/google-oauth", () => ({ googleOAuth: oauth }));

const { exitIfLoginExpired, notifyGmailConnected, waitForGmailConnection } =
  await import("../src/lib/auth/gmail-connection");

const expired = new Error("invalid_grant");
const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
const printed = vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "log").mockImplementation(() => {});

beforeAll(setupTestDb);
beforeEach(async () => {
  notifyGmailConnected();
  vi.clearAllMocks();
  await db.delete(oAuthSessionsTable);
  await db.insert(oAuthSessionsTable).values({
    provider: "google",
    access_token: "a",
    refresh_token: "r",
    scope: "s",
    token_type: "Bearer",
  });
});

async function expectWaitsForSignIn() {
  let done = false;
  const ready = waitForGmailConnection().then(() => (done = true));
  await vi.waitFor(() => expect(printed).toHaveBeenCalled());
  expect(printed.mock.calls[0][0]).toContain("/auth/google");
  expect(done).toBe(false);

  // A queued job failing meanwhile must not take the sign-in page down.
  exitIfLoginExpired(expired);
  expect(exit).not.toHaveBeenCalled();

  notifyGmailConnected();
  await ready;
}

describe("gmail connection", () => {
  it("continues straight away when the login works", async () => {
    oauth.getAccessToken.mockResolvedValue({ token: "new" });
    await waitForGmailConnection();
    expect(printed).not.toHaveBeenCalled();
  });

  it("waits for sign-in when the login is expired", async () => {
    oauth.getAccessToken.mockRejectedValue(expired);
    await expectWaitsForSignIn();
  });

  it("waits for sign-in when Gmail was never connected", async () => {
    await db.delete(oAuthSessionsTable);
    await expectWaitsForSignIn();
  });

  it("does not ask to reconnect on a network error", async () => {
    oauth.getAccessToken.mockRejectedValue(new Error("ENOTFOUND"));
    await waitForGmailConnection();
    expect(printed).not.toHaveBeenCalled();
  });

  it("exits while running only when the login expired", () => {
    exitIfLoginExpired(new Error("rate limited"));
    expect(exit).not.toHaveBeenCalled();
    exitIfLoginExpired(expired);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
