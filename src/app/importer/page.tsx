'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { connectFreighter, formatAddress, formatCurrency } from '@/lib/stellar';
import { emitRfqEvent, getRfqSocket, identifyRfqSocket, useRfqSocketConnected } from '@/lib/socket';
import {
  NOTIONAL_MAX_USD,
  NOTIONAL_MIN_USD,
  parseNumericInput,
  validateMaturityDays,
  validateNotional,
} from '@/lib/validation';
import { createForwardOnChain, ForwardStatus, ForwardSummary, MARGIN_RATIO } from '@/lib/escrow';
import {
  ForwardActivatedEvent,
  ForwardSettledEvent,
  loadForwardsForAddress,
  loadKnownContracts,
  mergeByKey,
  rememberContract,
} from '@/lib/dashboard';

interface Quote {
  id: string;
  rfqId: string;
  deskAddress: string;
  strikeRate: number;
  premiumPercent: number;
  deskMarginUsd: number;
  status: string;
}

interface RFQItem {
  id: string;
  importerAddress: string;
  currencyPair: string;
  notionalUsd: number;
  maturityDays: number;
  status: string;
  quotes: Quote[];
}

interface ActiveHedge {
  id: string;
  pair: string;
  notional: number;
  strikeRate: number;
  desk: string | null;
  status: ForwardStatus;
  txHash?: string;
}

const HEDGE_STATUS_LABELS: Record<ForwardStatus, string> = {
  CREATED: 'Escrow Created — Awaiting Desk Funding',
  FUNDED: 'Funded',
  ACTIVE: 'Active',
  SETTLED: 'Settled',
  DEFAULTED: 'Defaulted',
  CANCELLED: 'Cancelled',
};

/** RFQ states that still belong in the "pending" list. */
const PENDING_RFQ_STATUSES = new Set(['OPEN', 'QUOTED']);

/** An RFQ whose quote was accepted but whose on-chain escrow hasn't been created yet. */
const isAwaitingEscrow = (rfq: RFQItem) => rfq.status === 'ACCEPTED';

function toHedge(f: ForwardSummary): ActiveHedge {
  return {
    id: f.contractId,
    pair: f.currencyPair,
    notional: f.notionalUsd,
    strikeRate: f.strikeRate,
    desk: f.marketMaker,
    status: f.status,
    txHash: f.txHash,
  };
}

export default function ImporterPortal() {
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [currencyPair, setCurrencyPair] = useState('NGN/USD');
  const [notional, setNotional] = useState<number | ''>(100000);
  const [duration, setDuration] = useState(90);

  const [rfqs, setRfqs] = useState<RFQItem[]>([]);
  const [activeHedges, setActiveHedges] = useState<ActiveHedge[]>([]);
  const [pendingQuoteId, setPendingQuoteId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [isLoadingRfqs, setIsLoadingRfqs] = useState(false);
  const [isLoadingHedges, setIsLoadingHedges] = useState(false);
  const socketConnected = useRfqSocketConnected();

  const notionalError = validateNotional(notional);
  const rfqFormError = notionalError ?? validateMaturityDays(duration);
  const canBroadcast = Boolean(walletAddress) && !rfqFormError && !isBroadcasting;

  useEffect(() => {
    if (walletAddress) identifyRfqSocket(walletAddress, 'IMPORTER');
  }, [walletAddress]);

  // Restore the dashboard after a refresh: this wallet's RFQs from the RFQ
  // server, and its forwards read from Soroban.
  useEffect(() => {
    if (!walletAddress) return;
    let cancelled = false;
    setIsLoadingRfqs(true);
    setIsLoadingHedges(true);

    // Runs after the identify effect above, so the gateway returns every quote on our RFQs.
    emitRfqEvent<RFQItem[]>('get_open_rfqs', {})
      .then((all) => {
        if (cancelled || !Array.isArray(all)) return;
        const escrowedRfqIds = new Set(loadKnownContracts(walletAddress).map((c) => c.rfqId));
        const mine = all.filter(
          (r) =>
            r.importerAddress === walletAddress &&
            (PENDING_RFQ_STATUSES.has(r.status) ||
              (isAwaitingEscrow(r) && !escrowedRfqIds.has(r.id))),
        );
        setRfqs((prev) => mergeByKey(mine, prev, (r) => r.id));
      })
      .catch((error) => {
        console.error('Failed to load RFQs:', error);
        if (!cancelled) setErrorMessage('Could not load your pending RFQs from the RFQ server.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingRfqs(false);
      });

    loadForwardsForAddress(walletAddress)
      .then((forwards) => {
        if (cancelled) return;
        const hedges = forwards.filter((f) => f.importer === walletAddress).map(toHedge);
        setActiveHedges((prev) => mergeByKey(hedges, prev, (h) => h.id));
      })
      .catch((error) => {
        console.error('Failed to load forward contracts:', error);
        if (!cancelled) setErrorMessage('Could not load your existing forward contracts.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingHedges(false);
      });

    return () => {
      cancelled = true;
    };
  }, [walletAddress]);

  useEffect(() => {
    const socket = getRfqSocket();

    const onQuoteBroadcast = (data: { rfq: RFQItem; quote: Quote }) => {
      setRfqs((prev) =>
        prev.map((item) => (item.id === data.rfq.id ? data.rfq : item))
      );
    };

    // Keep the RFQ (now ACCEPTED) until its escrow is created, so a failed or
    // abandoned deposit can be retried. It is removed once the escrow exists.
    const onContractMatched = (data: { rfq: RFQItem; acceptedQuote: Quote }) => {
      setRfqs((prev) => prev.map((item) => (item.id === data.rfq.id ? data.rfq : item)));
    };

    const onForwardActivated = (data: ForwardActivatedEvent) => {
      setActiveHedges((prev) =>
        prev.map<ActiveHedge>((h) =>
          h.id === String(data.contractId)
            ? { ...h, status: 'ACTIVE', desk: data.marketMaker }
            : h,
        ),
      );
    };

    const onForwardSettled = (data: ForwardSettledEvent) => {
      setActiveHedges((prev) =>
        prev.map<ActiveHedge>((h) =>
          h.id === String(data.contractId) ? { ...h, status: 'SETTLED' } : h,
        ),
      );
    };

    socket.on('quote_broadcast', onQuoteBroadcast);
    socket.on('contract_matched', onContractMatched);
    socket.on('forward_activated', onForwardActivated);
    socket.on('forward_settled', onForwardSettled);

    return () => {
      socket.off('quote_broadcast', onQuoteBroadcast);
      socket.off('contract_matched', onContractMatched);
      socket.off('forward_activated', onForwardActivated);
      socket.off('forward_settled', onForwardSettled);
    };
  }, []);

  const handleConnectWallet = async () => {
    const pubKey = await connectFreighter();
    if (pubKey) {
      setWalletAddress(pubKey);
    }
  };

  const handleBroadcastRfq = async () => {
    if (!walletAddress) {
      setErrorMessage('Connect your Freighter wallet before broadcasting an RFQ.');
      return;
    }
    if (rfqFormError || notional === '') return;

    setErrorMessage(null);
    setIsBroadcasting(true);
    try {
      const res = await emitRfqEvent<{ rfq?: RFQItem }>('submit_rfq', {
        importerAddress: walletAddress,
        currencyPair,
        notionalUsd: notional,
        maturityDays: duration,
      });
      const newRfq = res.rfq;
      if (newRfq) setRfqs((prev) => [newRfq, ...prev]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Failed to broadcast RFQ.');
    } finally {
      setIsBroadcasting(false);
    }
  };

  const handleAcceptQuote = async (rfq: RFQItem, quote: Quote) => {
    if (!walletAddress) {
      setErrorMessage('Connect your Freighter wallet before accepting a quote.');
      return;
    }

    setErrorMessage(null);
    setPendingQuoteId(quote.id);

    const socket = getRfqSocket();
    // An already-accepted RFQ (restored after a refresh) only needs its escrow.
    if (!isAwaitingEscrow(rfq)) {
      socket.emit('accept_quote', { rfqId: rfq.id, quoteId: quote.id });
    }

    try {
      // The backend sends decimals as strings.
      const notionalUsd = Number(rfq.notionalUsd);
      const strikeRate = Number(quote.strikeRate);
      const importerMarginUsd = Math.round(notionalUsd * MARGIN_RATIO);
      const { txHash, contractId } = await createForwardOnChain({
        importerPublicKey: walletAddress,
        currencyPair: rfq.currencyPair,
        notionalUsd,
        strikeRate,
        importerMarginUsd,
        maturityDays: rfq.maturityDays,
      });

      rememberContract(walletAddress, { contractId, rfqId: rfq.id, quoteId: quote.id, txHash });
      setRfqs((prev) => prev.filter((item) => item.id !== rfq.id));

      setActiveHedges((prev) => [
        ...prev.filter((h) => h.id !== contractId),
        {
          id: contractId,
          pair: rfq.currencyPair,
          notional: notionalUsd,
          strikeRate,
          desk: quote.deskAddress,
          status: 'CREATED',
          txHash,
        },
      ]);

      socket.emit('escrow_created', {
        rfqId: rfq.id,
        quoteId: quote.id,
        contractId,
        txHash,
        deskMarginUsd: quote.deskMarginUsd,
      });
    } catch (error) {
      console.error('Failed to create on-chain escrow:', error);
      setErrorMessage(
        error instanceof Error ? error.message : 'Failed to create on-chain escrow.',
      );
    } finally {
      setPendingQuoteId(null);
    }
  };

  return (
    <div className="min-h-screen p-8 max-w-6xl mx-auto space-y-8">
      <div className="flex justify-between items-center border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-3xl font-bold text-white">Corporate Importer Portal</h1>
          <p className="text-slate-400 text-sm">Request and manage B2B FX Forward Hedges</p>
        </div>
        <div className="flex items-center gap-4">
          <span
            className={`text-xs ${socketConnected ? 'text-emerald-400' : 'text-amber-400'}`}
            role="status"
          >
            {socketConnected ? 'RFQ server connected' : 'Connecting to RFQ server…'}
          </span>
          {walletAddress ? (
            <div className="bg-slate-900 border border-slate-800 px-4 py-2 rounded-xl text-emerald-400 font-mono text-xs">
              🟢 {formatAddress(walletAddress)}
            </div>
          ) : (
            <button
              onClick={handleConnectWallet}
              className="bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold px-4 py-2 rounded-xl shadow-md transition-all"
            >
              Connect Freighter Wallet
            </button>
          )}
          <Link href="/" className="text-slate-400 hover:text-white text-sm">
            ← Home
          </Link>
        </div>
      </div>

      {errorMessage && (
        <div className="bg-red-950/50 border border-red-900 text-red-400 text-sm px-4 py-3 rounded-xl">
          {errorMessage}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        <div className="bg-slate-900/80 p-6 rounded-2xl border border-slate-800 space-y-6">
          <h2 className="text-xl font-semibold text-white">Submit New RFQ</h2>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">Currency Pair</label>
              <select
                value={currencyPair}
                onChange={(e) => setCurrencyPair(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-lg p-3 text-white focus:outline-none focus:border-sky-500"
              >
                <option value="NGN/USD">NGN/USD (Nigerian Naira)</option>
                <option value="ARS/USD">ARS/USD (Argentine Peso)</option>
                <option value="COP/USD">COP/USD (Colombian Peso)</option>
                <option value="BRL/USD">BRL/USD (Brazilian Real)</option>
              </select>
            </div>

            <div>
              <label htmlFor="rfq-notional" className="block text-xs font-medium text-slate-400 mb-1">
                Notional Amount (USDC)
              </label>
              <input
                id="rfq-notional"
                type="number"
                value={notional}
                min={NOTIONAL_MIN_USD}
                max={NOTIONAL_MAX_USD}
                step={1}
                required
                aria-invalid={Boolean(notionalError)}
                aria-describedby={notionalError ? 'rfq-notional-error' : undefined}
                onChange={(e) => setNotional(parseNumericInput(e.target.value))}
                className={`w-full bg-slate-950 border rounded-lg p-3 text-white focus:outline-none ${
                  notionalError ? 'border-red-700 focus:border-red-500' : 'border-slate-800 focus:border-sky-500'
                }`}
              />
              {notionalError ? (
                <p id="rfq-notional-error" className="mt-1 text-xs text-red-400">
                  {notionalError}
                </p>
              ) : (
                notional !== '' && (
                  <p className="mt-1 text-xs text-slate-500">{formatCurrency(notional)} USDC</p>
                )
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">Hedge Duration (Days)</label>
              <div className="grid grid-cols-3 gap-2">
                {[30, 60, 90].map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDuration(d)}
                    className={`py-2 rounded-lg border text-sm font-medium transition-all ${
                      duration === d
                        ? 'bg-sky-600 border-sky-500 text-white'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                    }`}
                  >
                    {d} Days
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={handleBroadcastRfq}
              disabled={!canBroadcast}
              className="w-full py-4 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:bg-slate-700 disabled:text-slate-400 disabled:cursor-not-allowed text-white font-semibold shadow-lg transition-all"
            >
              {isBroadcasting ? 'Broadcasting…' : 'Broadcast RFQ to Desks'}
            </button>
            {!walletAddress && (
              <p className="text-xs text-amber-400 text-center">
                Connect your Freighter wallet to broadcast an RFQ.
              </p>
            )}
          </div>
        </div>

        <div className="bg-slate-900/80 p-6 rounded-2xl border border-slate-800 space-y-6">
          <h2 className="text-xl font-semibold text-white">Live Quotes & Pending RFQs</h2>
          {rfqs.length === 0 ? (
            <div className="text-slate-500 text-sm text-center py-12 border border-dashed border-slate-800 rounded-xl">
              {isLoadingRfqs ? 'Loading your RFQs…' : 'No active RFQs broadcasted yet.'}
            </div>
          ) : (
            <div className="space-y-4">
              {rfqs.map((rfq) => (
                <div key={rfq.id} className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-3">
                  <div className="flex justify-between items-center">
                    <span className="font-semibold text-white">{rfq.currencyPair}</span>
                    <span className="text-xs bg-sky-500/20 text-sky-400 px-2 py-1 rounded font-mono">
                      {formatCurrency(rfq.notionalUsd)} ({rfq.maturityDays}d)
                    </span>
                  </div>

                  {isAwaitingEscrow(rfq) && (
                    <p className="text-xs text-amber-400">
                      Quote accepted — create the on-chain escrow to lock your margin.
                    </p>
                  )}
                  {rfq.quotes.length === 0 ? (
                    <p className="text-xs text-slate-500 italic">Waiting for OTC liquidity desks to quote rate...</p>
                  ) : (
                    <div className="space-y-2 pt-2 border-t border-slate-900">
                      {rfq.quotes
                        .filter((quote) => !isAwaitingEscrow(rfq) || quote.status === 'ACCEPTED')
                        .map((quote) => (
                        <div
                          key={quote.id}
                          className="flex justify-between items-center bg-slate-900 p-2.5 rounded-lg text-xs"
                        >
                          <div>
                            <span className="text-slate-400">Desk: </span>
                            <span className="text-white font-mono">{formatAddress(quote.deskAddress)}</span>
                            <span className="mx-2 text-slate-600">|</span>
                            <span className="text-emerald-400 font-bold">Rate: {quote.strikeRate}</span>
                          </div>
                          <button
                            onClick={() => handleAcceptQuote(rfq, quote)}
                            disabled={pendingQuoteId === quote.id}
                            className="bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:cursor-wait text-white px-3 py-1.5 rounded font-semibold transition-all"
                          >
                            {pendingQuoteId === quote.id
                              ? 'Depositing…'
                              : isAwaitingEscrow(rfq)
                                ? 'Create Escrow'
                                : 'Accept & Deposit'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="bg-slate-900/80 p-6 rounded-2xl border border-slate-800 space-y-4">
        <h2 className="text-xl font-semibold text-white">Active Forward Contracts</h2>
        {activeHedges.length === 0 ? (
          <div className="text-slate-500 text-sm text-center py-8">
            {isLoadingHedges
              ? 'Loading your forward contracts from Soroban…'
              : 'No active on-chain hedges. Accept a desk quote above to deploy escrow.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-slate-400">
              <thead className="bg-slate-950 text-slate-300 uppercase text-xs">
                <tr>
                  <th className="p-3">Contract ID</th>
                  <th className="p-3">Pair</th>
                  <th className="p-3">Notional</th>
                  <th className="p-3">Strike Rate</th>
                  <th className="p-3">Desk Address</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Tx Hash</th>
                </tr>
              </thead>
              <tbody>
                {activeHedges.map((hedge) => (
                  <tr key={hedge.id} className="border-b border-slate-800/50">
                    <td className="p-3 font-mono text-sky-400">{hedge.id}</td>
                    <td className="p-3 font-semibold text-white">{hedge.pair}</td>
                    <td className="p-3">{formatCurrency(hedge.notional)}</td>
                    <td className="p-3 text-white font-mono">{hedge.strikeRate}</td>
                    <td className="p-3 font-mono">{hedge.desk ? formatAddress(hedge.desk) : '—'}</td>
                    <td className="p-3 text-emerald-400 font-semibold">{HEDGE_STATUS_LABELS[hedge.status] ?? hedge.status}</td>
                    <td className="p-3 font-mono text-xs text-slate-500">
                      {hedge.txHash ? formatAddress(hedge.txHash) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
