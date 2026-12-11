import type { Correction, LedgerEntry, Library, Rulebook } from "@tidy/shared";

/** The admin token lives for this browser tab only, never in localStorage. */
const TOKEN_KEY = "tidy-admin-token";
export const session = {
  token: () => sessionStorage.getItem(TOKEN_KEY),
  signIn: (token: string) => sessionStorage.setItem(TOKEN_KEY, token),
  signOut: () => {
    sessionStorage.removeItem(TOKEN_KEY);
    window.dispatchEvent(new Event("tidy:signed-out"));
  },
};

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const token = session.token();
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (res.status === 401) session.signOut();
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => req<{ ok: boolean; graph: "ok" | "invalid" | "unset"; webhooks: boolean; localFolders: number }>("/health"),
  libraries: () => req<Library[]>("/libraries"),
  onboardLibrary: (driveId: string) =>
    req<{ library: Library; columnsCreated: string[] }>("/libraries", {
      method: "POST",
      body: JSON.stringify({ driveId }),
    }),
  setDryRun: (id: string, dryRun: boolean) =>
    req<Library>(`/libraries/${id}`, { method: "PATCH", body: JSON.stringify({ dryRun }) }),
  rulebook: (libraryId: string) => req<Rulebook>(`/libraries/${libraryId}/rulebook`),
  corrections: (libraryId: string) => req<Correction[]>(`/libraries/${libraryId}/corrections`),
  saveRulebook: (libraryId: string, rb: Rulebook) =>
    req<Rulebook>(`/libraries/${libraryId}/rulebook`, { method: "PUT", body: JSON.stringify(rb) }),
  activity: () => req<LedgerEntry[]>("/activity"),
  review: () => req<LedgerEntry[]>("/review"),
  approve: (id: number, name?: string) =>
    req<LedgerEntry>(`/review/${id}/approve`, { method: "POST", body: JSON.stringify(name ? { name } : {}) }),
  dismiss: (id: number) => req<LedgerEntry>(`/review/${id}/dismiss`, { method: "POST" }),
  retry: (id: number) => req<LedgerEntry>(`/review/${id}/retry`, { method: "POST" }),
  undo: (id: number) => req<LedgerEntry>(`/activity/${id}/undo`, { method: "POST" }),
};
