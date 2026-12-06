/**
 * Per-account transfer address book.
 *
 * Entries hold a title, a recipient account and a memo — never private keys —
 * so they live in browser storage instead of the encrypted vault. Exchange
 * status is not stored: it is derived from the curated list in `exchanges.ts`
 * at render time, so the warning UI cannot drift out of date.
 */
import { normalizeAccountName } from "./validation";

export interface AddressBookEntry {
  id: string;
  title: string;
  address: string;
  memo: string;
  updatedAt: number;
}

export interface AddressBookInput {
  title: string;
  address: string;
  memo: string;
}

const KEY_PREFIX = "steem_address_book_";
const MAX_ENTRIES = 200;
const MAX_TITLE = 60;
const MAX_MEMO = 2048;

function storageKey(account: string): string {
  return `${KEY_PREFIX}${normalizeAccountName(account)}`;
}

function createId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `ab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeEntry(value: unknown): AddressBookEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const address = normalizeAccountName(String(raw.address ?? ""));
  if (!address) return null;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId(),
    title: String(raw.title ?? "").trim().slice(0, MAX_TITLE) || address,
    address,
    memo: String(raw.memo ?? "").trim().slice(0, MAX_MEMO),
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : 0,
  };
}

export function loadAddressBook(account: string): AddressBookEntry[] {
  if (!account) return [];
  try {
    const raw = localStorage.getItem(storageKey(account));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeEntry)
      .filter((entry): entry is AddressBookEntry => entry !== null)
      .slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

function persist(account: string, entries: AddressBookEntry[]): void {
  try {
    localStorage.setItem(storageKey(account), JSON.stringify(entries));
  } catch {
    // Storage can be unavailable (private mode, quota). The transfer itself
    // must still succeed, so saving is best-effort.
  }
}

/**
 * Add a new entry, update one by id, or refresh the existing entry for the
 * same address. Duplicate addresses collapse into a single row.
 */
export function upsertAddressBookEntry(
  account: string,
  input: AddressBookInput,
  id?: string,
): AddressBookEntry[] {
  const entries = loadAddressBook(account);
  const address = normalizeAccountName(input.address);
  const title = input.title.trim().slice(0, MAX_TITLE) || address;
  const memo = input.memo.trim().slice(0, MAX_MEMO);
  const existing = id
    ? entries.find((entry) => entry.id === id)
    : entries.find((entry) => entry.address === address);

  const updated: AddressBookEntry = {
    id: existing?.id ?? createId(),
    title,
    address,
    memo,
    updatedAt: Date.now(),
  };

  const next = [
    updated,
    ...entries.filter(
      (entry) => entry.id !== updated.id && entry.address !== address,
    ),
  ].slice(0, MAX_ENTRIES);

  persist(account, next);
  return next;
}

export function removeAddressBookEntry(
  account: string,
  id: string,
): AddressBookEntry[] {
  const next = loadAddressBook(account).filter((entry) => entry.id !== id);
  persist(account, next);
  return next;
}
