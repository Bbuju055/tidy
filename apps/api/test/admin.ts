/** Call the admin API as the test admin set up in test/setup.ts. */
import { api } from "../src/routes";

export const TEST_ADMIN = "tester";
const TOKEN = "test-admin-token-not-a-real-secret-0000";

export function asAdmin(path: string, init: RequestInit = {}) {
  return api.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${TOKEN}` } });
}
