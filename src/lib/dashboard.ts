import { ForwardStatus, ForwardSummary, getForwardOnChain } from './escrow';

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:4000';
const BACKEND_TIMEOUT_MS = 8_000;

/**
 * Contracts this wallet created or was told about (via `escrow_created`), kept
 * in localStorage. This lets the dashboards read forwards from Soroban when the
 * backend is unreachable. A Created forward has no market maker on-chain yet,
 * so this is the only way the desk can recover its `contractId` without the backend.
 */
export interface KnownContract {
  contractId: string;
  rfqId?: string;
  quoteId?: string;
  txHash?: string;
}

const storageKey = (address: string) => `equator:contracts:${address}`;

export function loadKnownContracts(address: string): KnownContract[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(storageKey(address)) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function rememberContract(address: string, contract: KnownContract): void {
  if (typeof window === 'undefined') return;
  const others = loadKnownContracts(address).filter((c) => c.contractId !== contract.contractId);
  window.localStorage.setItem(storageKey(address), JSON.stringify([...others, contract]));
}

/** Normalizes one item from `GET /contracts?address=` (numbers may arrive as strings). */
function fromBackend(raw: Record<string, unknown>): ForwardSummary {
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
  const maturity = raw.maturityTimestamp;
  const status = String(raw.status).toUpperCase() as ForwardStatus;
  const marketMaker = raw.marketMaker ? String(raw.marketMaker) : null;
  return {
    contractId: String(raw.contractId),
    importer: String(raw.importer ?? ''),
    marketMaker: status === 'CREATED' && marketMaker === raw.importer ? null : marketMaker,
    currencyPair: String(raw.currencyPair),
    notionalUsd: num(raw.notionalUsd) ?? 0,
    strikeRate: num(raw.strikeRate) ?? 0,
    settlementRate: num(raw.settlementRate),
    // Accept unix seconds or an ISO date string.
    maturityTimestamp:
      typeof maturity === 'string' && Number.isNaN(Number(maturity))
        ? Math.floor(new Date(maturity).getTime() / 1000)
        : Number(maturity ?? 0),
    status,
    rfqId: raw.rfqId ? String(raw.rfqId) : undefined,
    quoteId: raw.quoteId ? String(raw.quoteId) : undefined,
    txHash: raw.txHash ? String(raw.txHash) : undefined,
  };
}

async function fetchFromBackend(address: string): Promise<ForwardSummary[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKEND_TIMEOUT_MS);
  try {
    const res = await fetch(`${BACKEND_URL}/contracts?address=${encodeURIComponent(address)}`, {
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`GET /contracts returned ${res.status}`);
    const body = await res.json();
    const items: unknown[] = Array.isArray(body) ? body : body?.contracts ?? [];
    return items.map((item) => fromBackend(item as Record<string, unknown>));
  } finally {
    clearTimeout(timer);
  }
}

async function readFromChain(address: string, known: KnownContract[]): Promise<ForwardSummary[]> {
  const results = await Promise.allSettled(
    known.map((c) => getForwardOnChain(c.contractId, address)),
  );
  return results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
}

/**
 * Loads every forward the wallet is a party to: from the backend first, falling
 * back to reading each known contract from Soroban. Locally known RFQ/quote IDs
 * and tx hashes are merged in so rows can still be matched to socket events.
 */
export async function loadForwardsForAddress(address: string): Promise<ForwardSummary[]> {
  const known = loadKnownContracts(address);
  let forwards: ForwardSummary[];
  try {
    forwards = await fetchFromBackend(address);
  } catch (error) {
    console.warn('Backend contracts unavailable, reading forwards from Soroban:', error);
    forwards = await readFromChain(address, known);
  }

  const knownById = new Map(known.map((c) => [c.contractId, c]));
  return forwards.map((f) => {
    const k = knownById.get(f.contractId);
    return k
      ? { ...f, rfqId: f.rfqId ?? k.rfqId, quoteId: f.quoteId ?? k.quoteId, txHash: f.txHash ?? k.txHash }
      : f;
  });
}

/** Push payloads from the backend gateway. */
export interface ForwardActivatedEvent {
  contractId: string;
  importer: string;
  marketMaker: string;
}

export interface ForwardSettledEvent {
  contractId: string;
  settlementRate: string;
  txHash?: string;
}

/** Puts `incoming` rows first and keeps `existing` rows whose key isn't in `incoming`. */
export function mergeByKey<T>(incoming: T[], existing: T[], key: (item: T) => string): T[] {
  const seen = new Set(incoming.map(key));
  return [...incoming, ...existing.filter((item) => !seen.has(key(item)))];
}
