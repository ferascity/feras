'use strict';

const crypto = require('node:crypto');
const { createPublicClient, createWalletClient, http, parseAbi } = require('viem');
const { privateKeyToAccount } = require('viem/accounts');
const { base, baseSepolia } = require('viem/chains');

const FERAS_MARKET_ABI = parseAbi([
  'function createMarket(bytes32 matchIdHash, uint64 lockTime)',
  'function lockMarket(bytes32 matchIdHash)',
  'function settleMarket(bytes32 matchIdHash, uint8 result, bytes32 transcriptHash)',
  'function cancelMarket(bytes32 matchIdHash)',
  'function placePosition(bytes32 matchIdHash, uint8 outcome, uint256 amount, uint64 clientNonce) returns (bytes32)',
  'function claim(bytes32 positionId)',
  'function claimRefund(bytes32 positionId)',
  'function positionKey(bytes32 matchIdHash, address owner, uint64 clientNonce) view returns (bytes32)',
  'function getMarket(bytes32 matchIdHash) view returns ((bytes32 matchIdHash, address creator, uint64 lockTime, uint8 status, bool hasResult, uint8 result, uint256[3] poolTotals, uint256 totalPool, uint256 settledBlock, bytes32 transcriptHash, uint256 feeAmount, uint256 claimedTotal, uint64 claimDeadline, uint256 remainderSwept, bool exists))',
  'function getPosition(bytes32 positionId) view returns ((bytes32 matchIdHash, address owner, uint8 outcome, uint256 amount, uint64 clientNonce, bool claimed, bool refunded, bool exists))',
  'event PositionPlaced(bytes32 indexed matchIdHash, bytes32 indexed positionId, address indexed owner, uint8 outcome, uint256 amount, uint64 clientNonce)',
]);

const outcome = (result) => ({ '1-0': 0, '1/2-1/2': 1, '0-1': 2 }[result]);

function matchIdToBytes32(matchId) {
  return `0x${crypto.createHash('sha256').update(String(matchId), 'utf8').digest('hex')}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for Base market signing`);
  return value;
}

class BaseMarketSigner {
  constructor({ repository }) {
    this.repository = repository;
    const chainId = Number(process.env.FERAS_BASE_CHAIN_ID || 84532);
    this.chain = chainId === 8453 ? base : baseSepolia;
    this.rpcUrl = process.env.FERAS_BASE_RPC_URL?.trim() || (chainId === 8453 ? 'https://mainnet.base.org' : 'https://sepolia.base.org');
    this.contractAddress = required('FERAS_BASE_MARKET_ADDRESS');
    this.platformAccount = privateKeyToAccount(required('FERAS_BASE_PLATFORM_PRIVATE_KEY'));
    this.settlementAccount = privateKeyToAccount(required('FERAS_BASE_SETTLEMENT_PRIVATE_KEY'));

    this.publicClient = createPublicClient({ chain: this.chain, transport: http(this.rpcUrl) });
    this.platformWallet = createWalletClient({ account: this.platformAccount, chain: this.chain, transport: http(this.rpcUrl) });
    this.settlementWallet = createWalletClient({ account: this.settlementAccount, chain: this.chain, transport: http(this.rpcUrl) });
  }

  async submit(command) {
    const match = await this.repository.getMatch(command.match_id);
    if (!match) throw new Error('Market command references a missing match');
    try {
      return await this._send(command, match);
    } catch (error) {
      const msg = String(error?.shortMessage || error?.message || '');
      if (command.command_type === 'SETTLE' && msg.includes('MarketNotLocked')) {
        await this._send({ ...command, command_type: 'LOCK' }, match);
        await this.repository.pool.query(
          "UPDATE matches SET status='LIVE', started_at=COALESCE(started_at, NOW()), updated_at=NOW() WHERE id=$1 AND status='SCHEDULED'",
          [match.id],
        );
        const res = await this._send(command, match);
        return { ...res, error: 'Market was still open at settlement; locked automatically before settling.' };
      }
      if (command.command_type === 'SETTLE' && msg.includes('NoWinningPool')) {
        const res = await this._send({ ...command, command_type: 'CANCEL' }, match);
        return { ...res, error: 'No winning positions at settlement; market cancelled with refunds enabled.' };
      }
      throw error;
    }
  }

  async _send(command, match) {
    const matchIdHash = matchIdToBytes32(match.id);
    let wallet = this.platformWallet;
    let functionName;
    let args;
    let attachMarket = false;

    if (command.command_type === 'CREATE') {
      functionName = 'createMarket';
      args = [matchIdHash, BigInt(Math.floor(new Date(match.market_lock_time).getTime() / 1000))];
      attachMarket = true;
    } else if (command.command_type === 'LOCK') {
      functionName = 'lockMarket';
      args = [matchIdHash];
    } else if (command.command_type === 'SETTLE') {
      const result = outcome(command.payload.result);
      if (result === undefined || !/^[0-9a-f]{64}$/i.test(command.payload.transcriptHash || '')) {
        throw new Error('Settlement command has invalid result or transcript hash');
      }
      wallet = this.settlementWallet;
      functionName = 'settleMarket';
      args = [matchIdHash, result, `0x${command.payload.transcriptHash}`];
    } else if (command.command_type === 'CANCEL') {
      functionName = 'cancelMarket';
      args = [matchIdHash];
    } else {
      throw new Error(`Unsupported market command ${command.command_type}`);
    }

    const { request } = await this.publicClient.simulateContract({
      address: this.contractAddress,
      abi: FERAS_MARKET_ABI,
      functionName,
      args,
      account: wallet.account,
    });
    const hash = await wallet.writeContract(request);
    await this.publicClient.waitForTransactionReceipt({ hash });

    if (attachMarket) {
      await this.repository.attachMarket(match.id, {
        marketAddress: this.contractAddress,
        vaultAddress: this.contractAddress,
      });
    }
    return { status: 'CONFIRMED', signature: hash };
  }
}

function configuredBaseMarketSigner(repository) {
  return process.env.FERAS_BASE_MARKET_ADDRESS ? new BaseMarketSigner({ repository }) : null;
}

module.exports = {
  FERAS_MARKET_ABI,
  matchIdToBytes32,
  BaseMarketSigner,
  configuredBaseMarketSigner,
};
