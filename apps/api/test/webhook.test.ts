/**
 * The Graph webhook fails closed: with no WEBHOOK_CLIENT_STATE it refuses every
 * call, and with one set only notifications carrying it count.
 */
import { afterEach, expect, test } from "bun:test";
import { config } from "../src/config";
import { api } from "../src/routes";
import { isGenuineNotification } from "../src/webhook";

const post = (body: unknown, query = "") =>
  api.request(`/graph/webhook${query}`, { method: "POST", body: JSON.stringify(body) });

afterEach(() => { config.webhookClientState = ""; });

test("without a client state, the webhook refuses calls and the validation handshake", async () => {
  config.webhookClientState = "";
  expect((await post({ value: [{ clientState: "" }] })).status).toBe(503);
  expect((await post({}, "?validationToken=abc")).status).toBe(503);
});

test("with a client state, the handshake works and notifications are acknowledged", async () => {
  config.webhookClientState = "s3cret-state";
  const handshake = await post({}, "?validationToken=abc");
  expect(handshake.status).toBe(200);
  expect(await handshake.text()).toBe("abc");
  expect((await post({ value: [{ clientState: "wrong" }] })).status).toBe(202);
});

test("only a notification with the exact client state is genuine", () => {
  expect(isGenuineNotification({ value: [{ clientState: "s3cret-state" }] }, "s3cret-state")).toBe(true);
  expect(isGenuineNotification({ value: [{ clientState: "wrong" }] }, "s3cret-state")).toBe(false);
  expect(isGenuineNotification({ value: [{}] }, "s3cret-state")).toBe(false);
  expect(isGenuineNotification({ value: [{ clientState: "" }] }, "")).toBe(false);
  expect(isGenuineNotification(null, "s3cret-state")).toBe(false);
});
