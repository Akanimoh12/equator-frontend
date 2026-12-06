import { ForwardSummary, getForwardOnChain } from './escrow';

/**
 * Contracts this wallet created or was told about (via `escrow_created`), kept
 * in localStorage so the dashboards can re-read them from Soroban after a page
 * refresh. A Created forward has no market maker on-chain yet, so this is how
 * the desk keeps the `contractId` it needs to fund.
 *
 * TODO: once the backend persists contract IDs and serves them per wallet
 * (equator-backend issue #15), load from there too so dashboards also restore
 * in a new browser.
 */
export interface KnownContract {
  contractId: string;
  rfqId?: string;
  quoteId?: string;
  txHash?: string;
}

const storageKey = (address: string) => `equator:contracts:${address}`;

function isKnownContract(value: unknown): value is KnownContract {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as KnownContract).contractId === 'string' &&
    /^\d+$/.test((value as KnownContract).contractId)
  );
}

export function loadKnownContracts(address: string): KnownContract[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey(address)) || '[]');
    return Array.isArray(parsed) ? parsed.filter(isKnownContract) : [];
  } catch {
    return [];
  }
}

export function rememberContract(address: string, contract: KnownContract): void {
  if (typeof window === 'undefined') return;
  try {
    const others = loadKnownContracts(address).filter((c) => c.contractId !== contract.contractId);
    window.localStorage.setItem(storageKey(address), JSON.stringify([...others, contract]));
  } catch (error) {
    // Storage full or disabled: the dashboard still works, it just won't survive a refresh.
    console.warn('Could not save contract to localStorage:', error);
  }
}

/**
 * Loads every forward this wallet knows about by reading `get_forward` from
 * Soroban, and adds the locally remembered RFQ/quote IDs and tx hashes so rows
 * can still be matched to socket events. Contracts that can't be read are skipped.
 */
export async function loadForwardsForAddress(address: string): Promise<ForwardSummary[]> {
  const known = loadKnownContracts(address);
  const results = await Promise.allSettled(
    known.map(async (k) => {
      const f = await getForwardOnChain(k.contractId, address);
      return f ? { ...f, rfqId: k.rfqId, quoteId: k.quoteId, txHash: k.txHash } : null;
    }),
  );
  return results.flatMap((r) => {
    if (r.status === 'rejected') {
      console.warn('Could not read forward from Soroban:', r.reason);
      return [];
    }
    return r.value ? [r.value] : [];
  });
}

/** `forward_activated` push payload from the backend gateway (numbers as strings). */
export interface ForwardActivatedEvent {
  contractId: string;
  importer: string;
  marketMaker: string;
  currencyPair: string;
  notionalUsd: string;
  strikeRate: string;
  /** ISO date string. */
  maturityTimestamp: string;
}

/** `forward_settled` push payload from the backend gateway. */
export interface ForwardSettledEvent {
  contractId: string;
  importer: string;
  marketMaker: string;
  currencyPair: string;
  settlementRate: string;
  txHash?: string;
}

/** Puts `incoming` rows first and keeps `existing` rows whose key isn't in `incoming`. */
export function mergeByKey<T>(incoming: T[], existing: T[], key: (item: T) => string): T[] {
  const seen = new Set(incoming.map(key));
  return [...incoming, ...existing.filter((item) => !seen.has(key(item)))];
}
