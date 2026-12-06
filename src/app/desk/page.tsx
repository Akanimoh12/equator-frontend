'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { connectFreighter, formatAddress, formatCurrency } from '@/lib/stellar';
import { emitRfqEvent, getRfqSocket, identifyRfqSocket, useRfqSocketConnected } from '@/lib/socket';
import {
  PREMIUM_PERCENT_MAX,
  STRIKE_RATE_MAX,
  parseNumericInput,
  validatePremiumPercent,
  validateStrikeRate,
} from '@/lib/validation';
import { ForwardSummary, fundDeskMarginOnChain, MARGIN_RATIO } from '@/lib/escrow';
import {
  ForwardActivatedEvent,
  ForwardSettledEvent,
  loadForwardsForAddress,
  loadKnownContracts,
  mergeByKey,
  rememberContract,
} from '@/lib/dashboard';

interface RFQItem {
  id: string;
  importerAddress: string;
  currencyPair: string;
  notionalUsd: number;
  maturityDays: number;
  status: string;
  /** Scoped by the backend to this desk's own quotes. */
  quotes?: AcceptedQuote[];
}

interface AcceptedQuote {
  id: string;
  rfqId: string;
  deskAddress: string;
  strikeRate: number;
  premiumPercent: number;
  deskMarginUsd: number;
  status?: string;
}

interface MatchedEscrow {
  rfqId: string;
  quoteId: string;
  currencyPair: string;
  notionalUsd: number;
  strikeRate: number;
  deskMarginUsd: number;
  contractId: string | null;
  creationTxHash: string | null;
  status:
    | 'AWAITING_ESCROW'
    | 'READY_TO_FUND'
    | 'FUNDING'
    | 'ACTIVE'
    | 'SETTLED'
    | 'CANCELLED'
    | 'DEFAULTED'
    | 'ERROR';
  errorMessage?: string;
  fundingTxHash?: string;
}

/** RFQ states a desk can still quote on. */
const QUOTABLE_RFQ_STATUSES = new Set(['OPEN', 'QUOTED']);

const escrowKey = (e: MatchedEscrow) => e.quoteId;

function forwardToEscrow(f: ForwardSummary): MatchedEscrow {
  const status: MatchedEscrow['status'] =
    f.status === 'CREATED'
      ? 'READY_TO_FUND'
      : f.status === 'FUNDED'
        ? 'ACTIVE'
        : f.status;
  return {
    rfqId: f.rfqId ?? '',
    quoteId: f.quoteId ?? `contract-${f.contractId}`,
    currencyPair: f.currencyPair,
    notionalUsd: f.notionalUsd,
    strikeRate: f.strikeRate,
    // Matching margin; MARGIN_RATIO is used for both counterparties.
    deskMarginUsd: Math.round(f.notionalUsd * MARGIN_RATIO),
    contractId: f.contractId,
    creationTxHash: f.txHash ?? null,
    status,
  };
}

/** Accepted RFQs where this desk won but the importer hasn't created the escrow yet. */
function awaitingEscrowsFrom(rfqs: RFQItem[], deskAddress: string): MatchedEscrow[] {
  return rfqs.flatMap((rfq) => {
    if (rfq.status !== 'ACCEPTED') return [];
    const quote = rfq.quotes?.find((q) => q.deskAddress === deskAddress && q.status === 'ACCEPTED');
    if (!quote) return [];
    return [
      {
        rfqId: rfq.id,
        quoteId: quote.id,
        currencyPair: rfq.currencyPair,
        notionalUsd: Number(rfq.notionalUsd),
        strikeRate: Number(quote.strikeRate),
        deskMarginUsd: Number(quote.deskMarginUsd),
        contractId: null,
        creationTxHash: null,
        status: 'AWAITING_ESCROW' as const,
      },
    ];
  });
}

export default function DeskTerminal() {
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [rfqs, setRfqs] = useState<RFQItem[]>([]);
  const [selectedRfq, setSelectedRfq] = useState<RFQItem | null>(null);
  const [strikeRate, setStrikeRate] = useState<number | ''>(1550);
  const [premiumPercent, setPremiumPercent] = useState<number | ''>(2.5);
  const [matchedEscrows, setMatchedEscrows] = useState<MatchedEscrow[]>([]);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [isSubmittingQuote, setIsSubmittingQuote] = useState(false);
  const [isLoadingRfqs, setIsLoadingRfqs] = useState(true);
  const [isLoadingEscrows, setIsLoadingEscrows] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const socketConnected = useRfqSocketConnected();

  const strikeRateError = validateStrikeRate(strikeRate);
  const premiumError = validatePremiumPercent(premiumPercent);
  const canSubmitQuote =
    Boolean(walletAddress) && !strikeRateError && !premiumError && !isSubmittingQuote;

  useEffect(() => {
    const socket = getRfqSocket();

    // Identify before fetching so the backend scopes quotes to this desk and
    // adds it to the desk room for live RFQ broadcasts. Emits are ordered.
    if (walletAddress) identifyRfqSocket(walletAddress, 'MARKET_MAKER');

    let cancelled = false;
    setLoadError(null);
    setIsLoadingRfqs(true);

    emitRfqEvent<RFQItem[]>('get_open_rfqs', {})
      .then((allRfqs) => {
        if (cancelled || !Array.isArray(allRfqs)) return;
        setRfqs(allRfqs.filter((r) => QUOTABLE_RFQ_STATUSES.has(r.status)));
        if (walletAddress) {
          // Skip quotes whose escrow we already know about, and let rows that
          // are already shown (e.g. on-chain forwards) take precedence.
          const escrowedQuoteIds = new Set(loadKnownContracts(walletAddress).map((c) => c.quoteId));
          const awaiting = awaitingEscrowsFrom(allRfqs, walletAddress).filter(
            (e) => !escrowedQuoteIds.has(e.quoteId),
          );
          setMatchedEscrows((prev) => mergeByKey(prev, awaiting, escrowKey));
        }
      })
      .catch((error) => {
        console.error('Failed to load RFQs:', error);
        if (!cancelled) setLoadError('Could not load RFQs from the RFQ server.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingRfqs(false);
      });

    // Restore matched forwards after a refresh, including the contractId to fund.
    if (walletAddress) {
      setIsLoadingEscrows(true);
      loadForwardsForAddress(walletAddress)
        .then((forwards) => {
          if (cancelled) return;
          // The same wallet may also have created forwards as an importer
          // (shared localStorage); those aren't this desk's to fund.
          const escrows = forwards
            .filter(
              (f) =>
                f.importer !== walletAddress &&
                (f.status === 'CREATED' || f.marketMaker === walletAddress),
            )
            .map(forwardToEscrow);
          setMatchedEscrows((prev) => mergeByKey(escrows, prev, escrowKey));
        })
        .catch((error) => {
          console.error('Failed to load matched forwards:', error);
          if (!cancelled) setLoadError('Could not load your matched forwards from Soroban.');
        })
        .finally(() => {
          if (!cancelled) setIsLoadingEscrows(false);
        });
    }

    const onRfqBroadcast = (newRfq: RFQItem) => {
      setRfqs((prev) => [newRfq, ...prev]);
    };

    const onContractMatched = (data: { rfq: RFQItem; acceptedQuote: AcceptedQuote }) => {
      setRfqs((prev) => prev.filter((item) => item.id !== data.rfq.id));
      if (data.acceptedQuote.deskAddress !== walletAddress) return;

      setMatchedEscrows((prev) => [
        ...prev.filter((e) => e.quoteId !== data.acceptedQuote.id),
        {
          rfqId: data.rfq.id,
          quoteId: data.acceptedQuote.id,
          currencyPair: data.rfq.currencyPair,
          notionalUsd: data.rfq.notionalUsd,
          strikeRate: data.acceptedQuote.strikeRate,
          deskMarginUsd: data.acceptedQuote.deskMarginUsd,
          contractId: null,
          creationTxHash: null,
          status: 'AWAITING_ESCROW',
        },
      ]);
    };

    const onEscrowCreated = (data: { rfqId: string; quoteId: string; contractId: string; txHash: string }) => {
      if (walletAddress) {
        rememberContract(walletAddress, {
          contractId: data.contractId,
          rfqId: data.rfqId,
          quoteId: data.quoteId,
          txHash: data.txHash,
        });
      }
      setMatchedEscrows((prev) =>
        prev.map((escrow) =>
          escrow.rfqId === data.rfqId && escrow.quoteId === data.quoteId
            ? {
                ...escrow,
                contractId: data.contractId,
                creationTxHash: data.txHash,
                status: 'READY_TO_FUND',
              }
            : escrow,
        ),
      );
    };

    const updateByContract = (contractId: string, patch: Partial<MatchedEscrow>) =>
      setMatchedEscrows((prev) =>
        prev.map((e) => (e.contractId === String(contractId) ? { ...e, ...patch } : e)),
      );

    const onForwardActivated = (data: ForwardActivatedEvent) =>
      updateByContract(data.contractId, { status: 'ACTIVE', errorMessage: undefined });

    const onForwardSettled = (data: ForwardSettledEvent) =>
      updateByContract(data.contractId, { status: 'SETTLED' });

    socket.on('rfq_broadcast', onRfqBroadcast);
    socket.on('contract_matched', onContractMatched);
    socket.on('escrow_created', onEscrowCreated);
    socket.on('forward_activated', onForwardActivated);
    socket.on('forward_settled', onForwardSettled);

    return () => {
      cancelled = true;
      socket.off('rfq_broadcast', onRfqBroadcast);
      socket.off('contract_matched', onContractMatched);
      socket.off('escrow_created', onEscrowCreated);
      socket.off('forward_activated', onForwardActivated);
      socket.off('forward_settled', onForwardSettled);
    };
  }, [walletAddress]);

  const handleFundEscrow = async (escrow: MatchedEscrow) => {
    if (!walletAddress || !escrow.contractId) return;

    setMatchedEscrows((prev) =>
      prev.map((e) =>
        e.quoteId === escrow.quoteId ? { ...e, status: 'FUNDING', errorMessage: undefined } : e,
      ),
    );

    try {
      const { txHash } = await fundDeskMarginOnChain({
        deskPublicKey: walletAddress,
        contractId: escrow.contractId,
        deskMarginUsd: escrow.deskMarginUsd,
      });

      setMatchedEscrows((prev) =>
        prev.map((e) =>
          e.quoteId === escrow.quoteId ? { ...e, status: 'ACTIVE', fundingTxHash: txHash } : e,
        ),
      );
    } catch (error) {
      console.error('Failed to fund escrow on-chain:', error);
      setMatchedEscrows((prev) =>
        prev.map((e) =>
          e.quoteId === escrow.quoteId
            ? {
                ...e,
                status: 'ERROR',
                errorMessage: error instanceof Error ? error.message : 'Failed to fund escrow.',
              }
            : e,
        ),
      );
    }
  };

  const handleConnectWallet = async () => {
    const pubKey = await connectFreighter();
    if (pubKey) {
      setWalletAddress(pubKey);
    }
  };

  const handleOpenQuoteModal = (rfq: RFQItem) => {
    setQuoteError(null);
    setSelectedRfq(rfq);
    if (rfq.currencyPair === 'NGN/USD') setStrikeRate(1550);
    else if (rfq.currencyPair === 'ARS/USD') setStrikeRate(950);
    else setStrikeRate(4000);
    setPremiumPercent(2.5);
  };

  const closeQuoteModal = () => {
    setSelectedRfq(null);
    setQuoteError(null);
  };

  const handleSubmitQuote = async () => {
    if (!selectedRfq) return;
    if (!walletAddress) {
      setQuoteError('Connect your desk wallet before submitting a quote.');
      return;
    }
    if (strikeRateError || premiumError || strikeRate === '' || premiumPercent === '') return;

    setQuoteError(null);
    setIsSubmittingQuote(true);
    try {
      await emitRfqEvent('submit_quote', {
        rfqId: selectedRfq.id,
        deskAddress: walletAddress,
        strikeRate,
        premiumPercent,
        deskMarginUsd: Math.round(selectedRfq.notionalUsd * MARGIN_RATIO),
      });
      closeQuoteModal();
      alert(`Quote submitted for ${selectedRfq.currencyPair} at strike ${strikeRate}!`);
    } catch (error) {
      setQuoteError(error instanceof Error ? error.message : 'Failed to submit quote.');
    } finally {
      setIsSubmittingQuote(false);
    }
  };

  return (
    <div className="min-h-screen p-8 max-w-6xl mx-auto space-y-8">
      <div className="flex justify-between items-center border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-3xl font-bold text-white">OTC Market Maker Terminal</h1>
          <p className="text-slate-400 text-sm">Quote RFQs and manage institutional liquidity</p>
        </div>
        <div className="flex items-center gap-4">
          <span
            className={`text-xs ${socketConnected ? 'text-emerald-400' : 'text-amber-400'}`}
            role="status"
          >
            {socketConnected ? 'RFQ server connected' : 'Connecting to RFQ server…'}
          </span>
          {walletAddress ? (
            <div className="bg-slate-900 border border-slate-800 px-4 py-2 rounded-xl text-sky-400 font-mono text-xs">
              🔵 Desk: {formatAddress(walletAddress)}
            </div>
          ) : (
            <button
              onClick={handleConnectWallet}
              className="bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold px-4 py-2 rounded-xl shadow-md transition-all"
            >
              Connect Desk Wallet
            </button>
          )}
          <Link href="/" className="text-slate-400 hover:text-white text-sm">
            ← Home
          </Link>
        </div>
      </div>

      {loadError && (
        <div className="bg-red-950/50 border border-red-900 text-red-400 text-sm px-4 py-3 rounded-xl">
          {loadError}
        </div>
      )}

      <div className="bg-slate-900/80 p-6 rounded-2xl border border-slate-800 space-y-4">
        <h2 className="text-xl font-semibold text-white">Live RFQ Order Flow</h2>
        {rfqs.length === 0 ? (
          <div className="text-slate-500 text-sm text-center py-12 border border-dashed border-slate-800 rounded-xl">
            {isLoadingRfqs ? 'Loading RFQs…' : 'Waiting for live RFQs broadcasted by importers...'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-slate-400">
              <thead className="bg-slate-950 text-slate-300 uppercase text-xs">
                <tr>
                  <th className="p-3">RFQ ID</th>
                  <th className="p-3">Importer</th>
                  <th className="p-3">Pair</th>
                  <th className="p-3">Notional (USDC)</th>
                  <th className="p-3">Maturity</th>
                  <th className="p-3">Status</th>
                  <th className="p-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {rfqs.map((rfq) => (
                  <tr key={rfq.id} className="border-b border-slate-800/50 hover:bg-slate-800/30">
                    <td className="p-3 font-mono text-sky-400">{rfq.id}</td>
                    <td className="p-3 font-mono text-xs">{formatAddress(rfq.importerAddress)}</td>
                    <td className="p-3 font-semibold text-white">{rfq.currencyPair}</td>
                    <td className="p-3">{formatCurrency(rfq.notionalUsd)}</td>
                    <td className="p-3">{rfq.maturityDays} Days</td>
                    <td className="p-3 text-emerald-400 font-semibold">{rfq.status}</td>
                    <td className="p-3 text-right">
                      <button
                        onClick={() => handleOpenQuoteModal(rfq)}
                        disabled={!walletAddress}
                        title={walletAddress ? undefined : 'Connect your desk wallet to quote'}
                        className="px-4 py-2 bg-sky-600 hover:bg-sky-500 disabled:bg-slate-700 disabled:text-slate-400 disabled:cursor-not-allowed text-white rounded-lg text-xs font-semibold shadow transition-all"
                      >
                        Quote Rate
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="bg-slate-900/80 p-6 rounded-2xl border border-slate-800 space-y-4">
        <h2 className="text-xl font-semibold text-white">Matched Forwards — Escrow Funding</h2>
        {matchedEscrows.length === 0 ? (
          <div className="text-slate-500 text-sm text-center py-8">
            {isLoadingEscrows
              ? 'Loading your matched forwards…'
              : 'No matched quotes yet. Once an importer accepts your quote, fund your margin here.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-slate-400">
              <thead className="bg-slate-950 text-slate-300 uppercase text-xs">
                <tr>
                  <th className="p-3">Contract ID</th>
                  <th className="p-3">Pair</th>
                  <th className="p-3">Notional</th>
                  <th className="p-3">Your Margin</th>
                  <th className="p-3">Status</th>
                  <th className="p-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {matchedEscrows.map((escrow) => (
                  <tr key={escrow.quoteId} className="border-b border-slate-800/50">
                    <td className="p-3 font-mono text-sky-400">{escrow.contractId ?? '—'}</td>
                    <td className="p-3 font-semibold text-white">{escrow.currencyPair}</td>
                    <td className="p-3">{formatCurrency(escrow.notionalUsd)}</td>
                    <td className="p-3">{formatCurrency(escrow.deskMarginUsd)}</td>
                    <td className="p-3">
                      {escrow.status === 'ERROR' ? (
                        <span className="text-red-400 font-semibold">{escrow.errorMessage}</span>
                      ) : (
                        <span className="text-emerald-400 font-semibold">
                          {
                            {
                              AWAITING_ESCROW: 'Awaiting Importer Escrow',
                              READY_TO_FUND: 'Ready to Fund',
                              FUNDING: 'Depositing…',
                              ACTIVE: 'Active (Funded)',
                              SETTLED: 'Settled',
                              CANCELLED: 'Cancelled',
                              DEFAULTED: 'Defaulted',
                            }[escrow.status]
                          }
                        </span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      <button
                        onClick={() => handleFundEscrow(escrow)}
                        disabled={escrow.status !== 'READY_TO_FUND' && escrow.status !== 'ERROR'}
                        className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:cursor-not-allowed text-white rounded-lg text-xs font-semibold shadow transition-all"
                      >
                        {escrow.status === 'ACTIVE' || escrow.status === 'SETTLED' ? 'Funded' : 'Fund Escrow'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedRfq && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-slate-900 border border-slate-800 p-6 rounded-2xl max-w-md w-full space-y-6">
            <div className="flex justify-between items-center">
              <h3 className="text-lg font-bold text-white">Submit Quote for {selectedRfq.currencyPair}</h3>
              <button
                onClick={closeQuoteModal}
                className="text-slate-400 hover:text-white"
              >
                ✕
              </button>
            </div>

            <div className="space-y-4">
              {quoteError && (
                <div className="bg-red-950/50 border border-red-900 text-red-400 text-xs px-3 py-2 rounded-lg">
                  {quoteError}
                </div>
              )}
              <div className="bg-slate-950 p-3 rounded-lg text-xs space-y-1 text-slate-400">
                <div>Notional: <span className="text-white font-semibold">{formatCurrency(selectedRfq.notionalUsd)}</span></div>
                <div>Tenor: <span className="text-white font-semibold">{selectedRfq.maturityDays} Days</span></div>
              </div>

              <div>
                <label htmlFor="quote-strike" className="block text-xs font-medium text-slate-400 mb-1">
                  Quoted Strike Rate
                </label>
                <input
                  id="quote-strike"
                  type="number"
                  value={strikeRate}
                  min={0.0001}
                  max={STRIKE_RATE_MAX}
                  step="any"
                  required
                  aria-invalid={Boolean(strikeRateError)}
                  aria-describedby={strikeRateError ? 'quote-strike-error' : undefined}
                  onChange={(e) => setStrikeRate(parseNumericInput(e.target.value))}
                  className={`w-full bg-slate-950 border rounded-lg p-3 text-white focus:outline-none ${
                    strikeRateError ? 'border-red-700 focus:border-red-500' : 'border-slate-800 focus:border-sky-500'
                  }`}
                />
                {strikeRateError && (
                  <p id="quote-strike-error" className="mt-1 text-xs text-red-400">
                    {strikeRateError}
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="quote-premium" className="block text-xs font-medium text-slate-400 mb-1">
                  Premium Fee (%)
                </label>
                <input
                  id="quote-premium"
                  type="number"
                  value={premiumPercent}
                  min={0}
                  max={PREMIUM_PERCENT_MAX}
                  step="0.01"
                  required
                  aria-invalid={Boolean(premiumError)}
                  aria-describedby={premiumError ? 'quote-premium-error' : undefined}
                  onChange={(e) => setPremiumPercent(parseNumericInput(e.target.value))}
                  className={`w-full bg-slate-950 border rounded-lg p-3 text-white focus:outline-none ${
                    premiumError ? 'border-red-700 focus:border-red-500' : 'border-slate-800 focus:border-sky-500'
                  }`}
                />
                {premiumError && (
                  <p id="quote-premium-error" className="mt-1 text-xs text-red-400">
                    {premiumError}
                  </p>
                )}
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={closeQuoteModal}
                  className="w-1/2 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium text-sm"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSubmitQuote}
                  disabled={!canSubmitQuote}
                  className="w-1/2 py-3 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:bg-slate-700 disabled:text-slate-400 disabled:cursor-not-allowed text-white font-semibold text-sm shadow-lg transition-all"
                >
                  {isSubmittingQuote ? 'Submitting…' : 'Submit Quote'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
