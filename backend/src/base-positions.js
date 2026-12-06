'use strict';

const crypto = require('node:crypto');
const { createPublicClient, encodeFunctionData, http, parseAbi } = require('viem');
const { base, baseSepolia } = require('viem/chains');
const { FERAS_MARKET_ABI, matchIdToBytes32 } = require('./market-chain-base');

const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 value) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);

const OUTCOME_ENUM = { WHITE: 0, DRAW: 1, BLACK: 2 };
const OUTCOME_LABEL = ['WHITE', 'DRAW', 'BLACK'];
const MARKET_STATUS_LABEL = ['OPEN', 'LOCKED', 'SETTLED', 'CANCELLED', 'CLOSED'];
const DEFAULT_FEE_BPS = 250; // 2.5%

function baseConfig() {
  const chainId = Number(process.env.FERAS_BASE_CHAIN_ID || 84532);
  const chain = chainId === 8453 ? base : baseSepolia;
  const rpcUrl = process.env.FERAS_BASE_RPC_URL?.trim() || (chainId === 8453 ? 'https://mainnet.base.org' : 'https://sepolia.base.org');
  const contractAddress = process.env.FERAS_BASE_MARKET_ADDRESS?.trim() || '';
  const usdcAddress = process.env.FERAS_BASE_USDC_ADDRESS?.trim() || (chainId === 8453 ? '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' : '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
  const explorerUrl = chainId === 8453 ? 'https://basescan.org' : 'https://sepolia.basescan.org';
  return { chainId, chain, rpcUrl, contractAddress, usdcAddress, explorerUrl };
}

function createBaseClient() {
  const cfg = baseConfig();
  return { cfg, client: createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl) }) };
}

async function enrichBaseMarkets(matches) {
  const list = Array.isArray(matches) ? matches : [matches];
  const baseMatches = list.filter((m) => m && m.chain === 'BASE' && m.marketAddress);
  if (baseMatches.length === 0) return matches;

  const { cfg, client } = createBaseClient();
  const feeBps = Number(process.env.FERAS_BASE_FEE_BPS || DEFAULT_FEE_BPS);

  await Promise.all(
    baseMatches.map(async (match) => {
      try {
        const contractAddress = /^0x[0-9a-fA-F]{40}$/.test(match.marketAddress)
          ? match.marketAddress
          : cfg.contractAddress;
        if (!contractAddress) return;
        const mkt = await client.readContract({
          address: contractAddress,
          abi: FERAS_MARKET_ABI,
          functionName: 'getMarket',
          args: [matchIdToBytes32(match.id)],
        });
        if (!mkt || !mkt.exists) return;
        const pools = (mkt.poolTotals || [0n, 0n, 0n]).map((v) => Number(v));
        const totalPool = Number(mkt.totalPool || 0n);
        const fee = Math.floor((totalPool * feeBps) / 10_000);
        const netPool = totalPool - fee;
        const multiplier = (pool) => (totalPool > 0 && pool > 0 ? netPool / pool : 0);

        match.poolVolumeUsdc = totalPool / 1_000_000;
        match.marketEstimates = {
          whiteMultiplier: multiplier(pools[0]),
          drawMultiplier: multiplier(pools[1]),
          blackMultiplier: multiplier(pools[2]),
        };
        match.marketStatus = MARKET_STATUS_LABEL[Number(mkt.status)] || 'UNKNOWN';
      } catch {
        // Ignore individual Base market read failures
      }
    }),
  );
  return matches;
}

async function buildBasePositionTx(body) {
  const { cfg, client } = createBaseClient();
  if (!cfg.contractAddress) throw Object.assign(new Error('FERAS_BASE_MARKET_ADDRESS is not configured'), { status: 503 });

  const matchId = String(body.matchId || '').trim();
  const owner = String(body.owner || '').trim();
  const outcome = OUTCOME_ENUM[body.outcome];
  const stakeUsdc = Number(body.stakeUsdc);
  if (!matchId || !/^0x[0-9a-fA-F]{40}$/.test(owner) || outcome === undefined || !Number.isFinite(stakeUsdc) || stakeUsdc <= 0) {
    throw new Error('Invalid Base position request');
  }

  const amount = BigInt(Math.round(stakeUsdc * 1_000_000));
  const clientNonce = BigInt(body.clientNonce || Date.now());
  const matchIdHash = matchIdToBytes32(matchId);

  const allowance = await client.readContract({
    address: cfg.usdcAddress,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [owner, cfg.contractAddress],
  });

  const transactions = [];
  if (allowance < amount) {
    transactions.push({
      to: cfg.usdcAddress,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [cfg.contractAddress, amount] }),
      value: '0',
      description: 'Approve USDC for FerasMarket',
    });
  }

  transactions.push({
    to: cfg.contractAddress,
    data: encodeFunctionData({
      abi: FERAS_MARKET_ABI,
      functionName: 'placePosition',
      args: [matchIdHash, outcome, amount, clientNonce],
    }),
    value: '0',
    description: 'Place prediction position on Base',
  });

  return {
    chain: 'BASE',
    chainId: cfg.chainId,
    correlationId: crypto.randomUUID(),
    contractAddress: cfg.contractAddress,
    usdcAddress: cfg.usdcAddress,
    transactions,
  };
}

async function buildBaseSettlementTx(body) {
  const { cfg } = createBaseClient();
  if (!cfg.contractAddress) throw Object.assign(new Error('FERAS_BASE_MARKET_ADDRESS is not configured'), { status: 503 });

  const positionId = String(body.positionAddress || body.positionId || '').trim();
  const kind = body.kind === 'REFUND' ? 'claimRefund' : 'claim';
  if (!/^0x[0-9a-fA-F]{64}$/.test(positionId)) {
    throw new Error('Invalid Base positionId');
  }

  return {
    chain: 'BASE',
    chainId: cfg.chainId,
    correlationId: crypto.randomUUID(),
    contractAddress: cfg.contractAddress,
    transactions: [
      {
        to: cfg.contractAddress,
        data: encodeFunctionData({ abi: FERAS_MARKET_ABI, functionName: kind, args: [positionId] }),
        value: '0',
        description: kind === 'claimRefund' ? 'Claim refund on Base' : 'Claim winnings on Base',
      },
    ],
  };
}

async function loadBaseOwnerPositions(owner, matches = []) {
  const { cfg, client } = createBaseClient();
  if (!cfg.contractAddress || !/^0x[0-9a-fA-F]{40}$/.test(owner || '')) return [];

  const matchByHash = new Map();
  for (const m of matches) {
    matchByHash.set(matchIdToBytes32(m.id).toLowerCase(), m);
  }

  const logs = await client.getLogs({
    address: cfg.contractAddress,
    event: FERAS_MARKET_ABI.find((item) => item.type === 'event' && item.name === 'PositionPlaced'),
    args: { owner },
    fromBlock: BigInt(process.env.FERAS_BASE_START_BLOCK || 0),
    toBlock: 'latest',
  });

  const results = [];
  for (const log of logs) {
    const { matchIdHash, positionId, outcome, amount } = log.args;
    const pos = await client.readContract({
      address: cfg.contractAddress,
      abi: FERAS_MARKET_ABI,
      functionName: 'getPosition',
      args: [positionId],
    });
    const mkt = await client.readContract({
      address: cfg.contractAddress,
      abi: FERAS_MARKET_ABI,
      functionName: 'getMarket',
      args: [matchIdHash],
    });
    const match = matchByHash.get(matchIdHash.toLowerCase());
    const marketStatus = MARKET_STATUS_LABEL[Number(mkt.status)] || 'OPEN';
    const marketResult = mkt.hasResult ? OUTCOME_LABEL[Number(mkt.result)] : null;
    const posOutcome = OUTCOME_LABEL[Number(outcome)] || 'WHITE';
    const claimed = Boolean(pos.claimed);
    const refunded = Boolean(pos.refunded);
    const claimDeadlineSec = Number(mkt.claimDeadline || 0n);
    const nowSec = Math.floor(Date.now() / 1000);

    const pools = (mkt.poolTotals || [0n, 0n, 0n]).map((v) => BigInt(v));
    const totalPool = BigInt(mkt.totalPool || 0n);
    const feeAmount = BigInt(mkt.feeAmount || (totalPool * BigInt(DEFAULT_FEE_BPS)) / 10_000n);
    const netPool = totalPool > feeAmount ? totalPool - feeAmount : 0n;
    const winningPool = pools[Number(outcome)] || 0n;
    const estimatedMultiplier =
      totalPool > 0n && winningPool > 0n ? Number(netPool) / Number(winningPool) : 0;
    const payoutBaseUnits =
      marketStatus === 'SETTLED' && marketResult === posOutcome && winningPool > 0n
        ? (BigInt(amount) * netPool) / winningPool
        : 0n;

    const status = refunded
      ? 'REFUNDED'
      : claimed
        ? 'CLAIMED'
        : marketStatus === 'CANCELLED'
          ? 'CANCELLED'
          : (marketStatus === 'SETTLED' || marketStatus === 'CLOSED') && marketResult
            ? posOutcome === marketResult
              ? 'WON'
              : 'LOST'
            : 'ACTIVE';
    const canClaim =
      !claimed &&
      !refunded &&
      marketStatus === 'SETTLED' &&
      marketResult === posOutcome &&
      (claimDeadlineSec === 0 || nowSec <= claimDeadlineSec);
    const canRefund = !claimed && !refunded && marketStatus === 'CANCELLED';
    const selectedAgentId =
      posOutcome === 'WHITE'
        ? match?.whiteAgent?.id || ''
        : posOutcome === 'BLACK'
          ? match?.blackAgent?.id || ''
          : '';
    const selectedAgentName =
      posOutcome === 'WHITE'
        ? match?.whiteAgent?.name || 'White'
        : posOutcome === 'BLACK'
          ? match?.blackAgent?.name || 'Black'
          : 'Draw';

    results.push({
      id: positionId,
      positionAddress: positionId,
      matchId: match?.id || matchIdHash,
      matchTitle: match?.title || 'Base Stocks Match',
      selectedAgentId,
      selectedAgentName,
      outcome: posOutcome,
      stakeUsdc: Number(amount) / 1_000_000,
      estimatedMultiplier,
      estimatedReturnUsdc: Number(payoutBaseUnits) / 1_000_000,
      payoutUsdc: Number(payoutBaseUnits) / 1_000_000,
      status,
      claimed,
      refunded,
      canClaim,
      canRefund,
      claimDeadline: claimDeadlineSec
        ? new Date(claimDeadlineSec * 1000).toISOString()
        : new Date(Date.now() + 30 * 86400_000).toISOString(),
      placedAt: new Date().toISOString(),
      chain: 'BASE',
      txSignature: log.transactionHash,
      receipt: {
        id: positionId,
        status: 'CONFIRMED',
        cluster: cfg.chainId === 8453 ? 'base' : 'base-sepolia',
        signature: log.transactionHash || null,
        explorerUrl: log.transactionHash ? `${cfg.explorerUrl}/tx/${log.transactionHash}` : null,
        submittedAt: new Date().toISOString(),
      },
    });
  }
  return results.reverse();
}

module.exports = {
  buildBasePositionTx,
  buildBaseSettlementTx,
  loadBaseOwnerPositions,
  enrichBaseMarkets,
};
