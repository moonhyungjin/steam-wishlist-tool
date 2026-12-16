// The per-account secret that proves a browser is the one that owns a synced record (see
// app/api/sync/route.ts). Kept per Steam ID so linking one account to another device doesn't touch
// the others. Entirely local: no sign-up, nothing to remember - unless you want a second device.
const key = (steamId: string) => `syncToken:${steamId}`;
export const isValidSyncToken = (t: string | null | undefined): t is string =>
  !!t && /^[0-9a-f]{64}$/.test(t);

export function newSyncToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Returns the stored token, minting one on first use. null only when storage is unavailable.
export function getSyncToken(steamId: string): string | null {
  try {
    const existing = localStorage.getItem(key(steamId));
    if (isValidSyncToken(existing)) return existing;
    const fresh = newSyncToken();
    localStorage.setItem(key(steamId), fresh);
    return fresh;
  } catch {
    return null;
  }
}

// The stored token, without minting one. null if there is none (or no storage).
export function peekSyncToken(steamId: string): string | null {
  try {
    const t = localStorage.getItem(key(steamId));
    return isValidSyncToken(t) ? t : null;
  } catch {
    return null;
  }
}

// Every account this browser holds a token for.
export function listSyncTokens(): { steamId: string; token: string }[] {
  const out: { steamId: string; token: string }[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const steamId = /^syncToken:(\d{17})$/.exec(localStorage.key(i) ?? "")?.[1];
      const token = steamId ? localStorage.getItem(key(steamId)) : null;
      if (steamId && isValidSyncToken(token)) out.push({ steamId, token });
    }
  } catch {}
  return out;
}

// Adopts another device's code for this account. Returns false if it isn't a valid code.
export function setSyncToken(steamId: string, code: string): boolean {
  const trimmed = code.trim().toLowerCase();
  if (!isValidSyncToken(trimmed)) return false;
  try {
    localStorage.setItem(key(steamId), trimmed);
    return true;
  } catch {
    return false;
  }
}
