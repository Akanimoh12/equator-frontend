import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { signTransaction } from '@stellar/freighter-api';

/** Stellar/Soroban USDC (SAC) amounts use 7 decimal places, matching classic asset precision. */
export const USDC_DECIMALS = 7;

/** Both counterparties post this fraction of the notional as initial margin. */
export const MARGIN_RATIO = 0.1;

/** FX rates are stored on-chain as fixed-point u128 with 4 decimal places (e.g. 1550.0000). */
export const RATE_DECIMALS = 4;

export function usdToTokenAmount(usd: number): bigint {
  return BigInt(Math.round(usd * 10 ** USDC_DECIMALS));
}

export function rateToFixedPoint(rate: number): bigint {
  return BigInt(Math.round(rate * 10 ** RATE_DECIMALS));
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing ${name}. Set it in equator-frontend/.env.local before funding an escrow on-chain.`,
    );
  }
  return value;
}

export function getEscrowConfig() {
  return {
    rpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
    networkPassphrase:
      process.env.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE ||
      'Test SDF Network ; September 2015',
    escrowContractId: requiredEnv('NEXT_PUBLIC_ESCROW_CONTRACT_ID'),
    usdcTokenId: requiredEnv('NEXT_PUBLIC_USDC_TOKEN_ID'),
    oracleAddress: requiredEnv('NEXT_PUBLIC_ORACLE_ADDRESS'),
  };
}

function getServer(rpcUrl: string): SorobanRpc.Server {
  return new SorobanRpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
}

async function submitContractCall(
  sourcePublicKey: string,
  method: string,
  args: xdr.ScVal[],
): Promise<{ txHash: string; returnValue: unknown }> {
  const { rpcUrl, networkPassphrase, escrowContractId } = getEscrowConfig();
  const server = getServer(rpcUrl);

  const account = await server.getAccount(sourcePublicKey);
  const contract = new Contract(escrowContractId);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  const signedXdr = await signTransaction(prepared.toXDR(), {
    networkPassphrase,
    accountToSign: sourcePublicKey,
  });
  const signedTx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);

  const sendResult = await server.sendTransaction(signedTx);
  if (sendResult.status === 'ERROR') {
    throw new Error(`Wallet submission was rejected by the network: ${sendResult.hash}`);
  }

  const txHash = sendResult.hash;
  const deadline = Date.now() + 30_000;
  let response = await server.getTransaction(txHash);
  while (response.status === SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for confirmation of transaction ${txHash}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await server.getTransaction(txHash);
  }

  if (response.status !== SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${txHash} failed on-chain`);
  }

  const returnValue = response.returnValue ? scValToNative(response.returnValue) : undefined;
  return { txHash, returnValue };
}

export interface CreateForwardParams {
  importerPublicKey: string;
  currencyPair: string;
  notionalUsd: number;
  strikeRate: number;
  importerMarginUsd: number;
  maturityDays: number;
}

/** Signs and submits `create_forward`, locking the Importer's USDC margin in escrow. */
export async function createForwardOnChain(
  params: CreateForwardParams,
): Promise<{ txHash: string; contractId: string }> {
  const { usdcTokenId, oracleAddress } = getEscrowConfig();
  const maturityTimestamp = BigInt(Math.floor(Date.now() / 1000) + params.maturityDays * 86400);

  const args = [
    new Address(params.importerPublicKey).toScVal(),
    new Address(usdcTokenId).toScVal(),
    new Address(oracleAddress).toScVal(),
    nativeToScVal(params.currencyPair, { type: 'string' }),
    nativeToScVal(usdToTokenAmount(params.notionalUsd), { type: 'i128' }),
    nativeToScVal(rateToFixedPoint(params.strikeRate), { type: 'u128' }),
    nativeToScVal(usdToTokenAmount(params.importerMarginUsd), { type: 'i128' }),
    nativeToScVal(maturityTimestamp, { type: 'u64' }),
  ];

  const { txHash, returnValue } = await submitContractCall(
    params.importerPublicKey,
    'create_forward',
    args,
  );

  return { txHash, contractId: String(returnValue) };
}

export interface FundDeskMarginParams {
  deskPublicKey: string;
  contractId: string;
  deskMarginUsd: number;
}

/** Signs and submits `fund_desk_margin`, locking the OTC Desk's matching USDC margin and activating the forward. */
export async function fundDeskMarginOnChain(
  params: FundDeskMarginParams,
): Promise<{ txHash: string }> {
  const args = [
    nativeToScVal(BigInt(params.contractId), { type: 'u64' }),
    new Address(params.deskPublicKey).toScVal(),
    nativeToScVal(usdToTokenAmount(params.deskMarginUsd), { type: 'i128' }),
  ];

  const { txHash } = await submitContractCall(params.deskPublicKey, 'fund_desk_margin', args);
  return { txHash };
}

/** On-chain forward status, mirroring the contract's `ContractStatus` enum. */
export type ForwardStatus = 'CREATED' | 'FUNDED' | 'ACTIVE' | 'SETTLED' | 'DEFAULTED' | 'CANCELLED';

/** A forward as shown on the dashboards, from the backend or read from Soroban. */
export interface ForwardSummary {
  contractId: string;
  importer: string;
  /** null while the forward is still waiting for the desk's margin. */
  marketMaker: string | null;
  currencyPair: string;
  notionalUsd: number;
  strikeRate: number;
  settlementRate: number | null;
  /** Unix seconds. */
  maturityTimestamp: number;
  status: ForwardStatus;
  rfqId?: string;
  quoteId?: string;
  txHash?: string;
}

const toNumber = (v: unknown) => Number(v ?? 0);

/** Converts the contract's `ContractStatus` (`["Active"]` or `"Active"`) to a ForwardStatus. */
function parseStatus(raw: unknown): ForwardStatus {
  const name = Array.isArray(raw) ? raw[0] : raw;
  return String(name).toUpperCase() as ForwardStatus;
}

/**
 * Reads `get_forward(contract_id)` straight from Soroban by simulating the call
 * (no signature or fee needed). Returns null if the forward does not exist.
 */
export async function getForwardOnChain(
  contractId: string,
  sourcePublicKey: string,
): Promise<ForwardSummary | null> {
  const rpcUrl = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
  const networkPassphrase =
    process.env.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015';
  const escrowContractId = requiredEnv('NEXT_PUBLIC_ESCROW_CONTRACT_ID');
  const server = getServer(rpcUrl);

  // Simulation does not check the sequence number, so a placeholder account is enough.
  const tx = new TransactionBuilder(new Account(sourcePublicKey, '0'), {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      new Contract(escrowContractId).call(
        'get_forward',
        nativeToScVal(BigInt(contractId), { type: 'u64' }),
      ),
    )
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (!SorobanRpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Could not read forward #${contractId} from Soroban`);
  }

  const fwd = scValToNative(sim.result.retval) as Record<string, unknown> | null | undefined;
  if (!fwd) return null;

  const status = parseStatus(fwd.status);
  const settlementRate = toNumber(fwd.settlement_rate);
  return {
    contractId: String(fwd.contract_id),
    importer: String(fwd.importer),
    // The contract stores the importer as a placeholder market maker until funded.
    marketMaker: status === 'CREATED' ? null : String(fwd.market_maker),
    currencyPair: String(fwd.currency_pair),
    notionalUsd: toNumber(fwd.notional_usd) / 10 ** USDC_DECIMALS,
    strikeRate: toNumber(fwd.strike_rate) / 10 ** RATE_DECIMALS,
    settlementRate: settlementRate > 0 ? settlementRate / 10 ** RATE_DECIMALS : null,
    maturityTimestamp: toNumber(fwd.maturity_timestamp),
    status,
  };
}
