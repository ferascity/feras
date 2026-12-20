#!/usr/bin/env node
const fs = require('node:fs');
const { MatchRepository } = require('./repository');
const { MatchRunner } = require('./match-runner');
const { UciEngine } = require('./uci-engine');
const { LlmChessEngine, isLlmProvider } = require('./llm-engine');
const { getProfileSecrets } = require('./profiles');
const { listAgentMemory, reflectAfterMatch } = require('./agent-learning');
const { MarketCommandWorker, ManualReviewSigner } = require('./market-commands');
const { configuredMarketSigner } = require('./market-chain');
const { configuredBaseMarketSigner } = require('./market-chain-base');
const { configuredMagicBlockEr } = require('./magicblock-er');

const POLL_MS = Number(process.env.FERAS_WORKER_POLL_MS || 1_000);

let balanceConnection = null;
let platformKeypair = null;
let lastBalanceWarning = 0;

/**
 * Auto-pairing without SOL creates rounds that can never open a market, which
 * then get abandoned. Refuse to stage a round when the automation wallet cannot
 * pay for market rent and fees.
 */
async function automationBalanceSol() {
  if (process.env.FERAS_MARKET_SIGNER_MODE !== 'automated-devnet') return null;
  const keypairPath = process.env.FERAS_AUTOMATION_PLATFORM_KEYPAIR_PATH;
  if (!keypairPath) return null;
  const { Connection, Keypair } = require('@coral-xyz/anchor').web3;
  if (!platformKeypair) {
    platformKeypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, 'utf8'))));
  }
  if (!balanceConnection) balanceConnection = new Connection(process.env.FERAS_SOLANA_RPC_URL, 'confirmed');
  return (await balanceConnection.getBalance(platformKeypair.publicKey)) / 1e9;
}

async function automationBalanceEth() {
  if (!process.env.FERAS_BASE_MARKET_ADDRESS || !process.env.FERAS_BASE_PLATFORM_PRIVATE_KEY) return null;
  try {
    const { createPublicClient, http } = require('viem');
    const { privateKeyToAccount } = require('viem/accounts');
    const { base, baseSepolia } = require('viem/chains');
    const chainId = Number(process.env.FERAS_BASE_CHAIN_ID || 84532);
    const chain = chainId === 8453 ? base : baseSepolia;
    const rpcUrl = process.env.FERAS_BASE_RPC_URL?.trim() || (chainId === 8453 ? 'https://mainnet.base.org' : 'https://sepolia.base.org');
    const account = privateKeyToAccount(process.env.FERAS_BASE_PLATFORM_PRIVATE_KEY.trim());
    const client = createPublicClient({ chain, transport: http(rpcUrl) });
    const wei = await client.getBalance({ address: account.address });
    return Number(wei) / 1e18;
  } catch {
    return null;
  }
}

async function main() {
  if (!process.env.FERAS_DATABASE_URL) throw new Error('FERAS_DATABASE_URL is required');
  const repository = new MatchRepository(process.env.FERAS_DATABASE_URL);
  const erManager = configuredMagicBlockEr();
  if (erManager) {
    process.stdout.write(
      `[MagicBlock ER] Enabled (program=${erManager.programId.toBase58()}, er=${erManager.erRpcUrl})\n`,
    );
  }
  const runner = new MatchRunner({
    repository,
    erManager,
    engineFactory: async (engineConfig, fullProfile) => {
      if (isLlmProvider(engineConfig?.provider)) {
        const secrets = fullProfile?.id
          ? await getProfileSecrets(repository.pool, fullProfile.id).catch(() => null)
          : null;
        const memories = fullProfile?.id
          ? await listAgentMemory(repository.pool, fullProfile.id, 15).catch(() => [])
          : [];
        return new LlmChessEngine({
          provider: secrets?.profile?.engine?.provider || engineConfig.provider,
          model: secrets?.profile?.engine?.model || engineConfig.model,
          apiKey: secrets?.apiKey || null,
          playbook: secrets?.profile?.playbook || fullProfile?.playbook || '',
          lessons: memories.map((m) => m.lesson),
          evaluatorFactory: () => new UciEngine({ options: { Threads: 1, Hash: 32, 'Skill Level': 20 } }),
        });
      }
      return new UciEngine({ options: {
        Threads: engineConfig.threads || 1,
        Hash: engineConfig.hashMb || 64,
        'Skill Level': engineConfig.skillLevel ?? 16,
      } });
    },
  });
  const solanaSigner = configuredMarketSigner(repository);
  const baseSigner = configuredBaseMarketSigner(repository);
  const fallbackSigner = new ManualReviewSigner();
  const routerSigner = {
    async submit(command) {
      const match = await repository.getMatch(command.match_id);
      if (match?.chain === 'BASE') {
        return (baseSigner || fallbackSigner).submit(command);
      }
      return (solanaSigner || fallbackSigner).submit(command);
    },
  };
  const marketWorker = new MarketCommandWorker({ repository, signer: routerSigner });
  let stopping = false;
  const stop = async () => { stopping = true; await repository.close(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);

  let lastAutoPairCheck = 0;
  let lastPauseLog = 0;
  while (!stopping) {
    try {
      const pauseState = await repository.getPauseState().catch(() => ({ paused: false, mode: 'drain' }));

      if (!pauseState.paused && process.env.FERAS_AUTO_PAIR_ENABLED === 'true' && Date.now() - lastAutoPairCheck > 30_000) {
        lastAutoPairCheck = Date.now();
        const abandoned = await repository.abandonStaleUnpairedMatches({
          graceSeconds: Number(process.env.FERAS_AUTO_PAIR_STALE_GRACE_SECONDS || 300),
        });
        if (abandoned.length > 0) {
          process.stdout.write(`[AutoPair] Abandoned stale unpaired matches: ${abandoned.join(', ')}\n`);
        }
        const liveAi = await repository.listMatches('LIVE', 50, 'AI');
        const scheduledAi = await repository.listMatches('SCHEDULED', 50, 'AI');
        const now = Date.now();
        // Only a live match or a scheduled match that can still open a market
        // blocks the next pairing. Stale matches whose lock time has passed are
        // ignored so one failed round cannot stall the schedule forever.
        const activeScheduledAi = scheduledAi.filter((match) =>
          match.market_lock_time && new Date(match.market_lock_time).getTime() > now);
        if (activeScheduledAi.length === 0 && liveAi.length <= 1) {
          const minSol = Number(process.env.FERAS_AUTO_PAIR_MIN_SOL || 0.05);
          const balance = await automationBalanceSol();
          if (balance !== null && balance < minSol) {
            if (Date.now() - lastBalanceWarning > 10 * 60_000) {
              lastBalanceWarning = Date.now();
              process.stdout.write(`[AutoPair] Skipped: automation wallet holds ${balance.toFixed(4)} SOL, below FERAS_AUTO_PAIR_MIN_SOL=${minSol}\n`);
            }
          } else {
            const { autoPairMatch } = require('./matchmaker');
            const configuredMinutes = Number(process.env.FERAS_AUTO_PAIR_MINUTES || 5);
            const countdownMinutes = configuredMinutes > 0 ? Math.min(configuredMinutes, 5) : 5;
            const llmOnly = process.env.FERAS_AUTO_PAIR_LLM_ONLY === 'true';
            const paired = await autoPairMatch({
              databaseUrl: process.env.FERAS_DATABASE_URL,
              arenaMode: 'AI',
              countdownMinutes,
              llmOnly,
            });
            process.stdout.write(`[AutoPair] Automatically staged ${paired.id} (${paired.title}) with betting open until ${paired.marketLockTime}\n`);
          }
        }

        if (baseSigner) {
          const liveStocks = await repository.listMatches('LIVE', 50, 'STOCKS');
          const scheduledStocks = await repository.listMatches('SCHEDULED', 50, 'STOCKS');
          const activeScheduledStocks = scheduledStocks.filter((match) =>
            match.market_lock_time && new Date(match.market_lock_time).getTime() > now);
          if (activeScheduledStocks.length === 0 && liveStocks.length <= 1) {
            const ethBal = await automationBalanceEth();
            const minEth = Number(process.env.FERAS_AUTO_PAIR_MIN_ETH || 0.0005);
            if (ethBal !== null && ethBal < minEth) {
              process.stdout.write(`[AutoPair:Base] Skipped: Base automation wallet holds ${ethBal.toFixed(5)} ETH, below ${minEth}\n`);
            } else {
              const { autoPairMatch } = require('./matchmaker');
              const configuredMinutes = Number(process.env.FERAS_AUTO_PAIR_MINUTES || 5);
              const countdownMinutes = configuredMinutes > 0 ? Math.min(configuredMinutes, 5) : 5;
              const paired = await autoPairMatch({
                databaseUrl: process.env.FERAS_DATABASE_URL,
                arenaMode: 'STOCKS',
                chain: 'BASE',
                countdownMinutes,
              });
              process.stdout.write(`[AutoPair:Base] Automatically staged ${paired.id} (${paired.title}) with betting open until ${paired.marketLockTime}\n`);
            }
          }
        }
      }

      if (pauseState.paused) {
        if (Date.now() - lastPauseLog > 60_000) {
          lastPauseLog = Date.now();
          process.stdout.write(`[Coordinator] Paused (${pauseState.mode}): ${pauseState.reason || 'Paused by operator'}\n`);
        }
        if (pauseState.mode === 'immediate') {
          await marketWorker.runOnce();
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          continue;
        }
      }

      if (!pauseState.paused) {
        await repository.enqueueDueLocks();
      }
      const match = await repository.claimNextRunnableMatch();
      if (match) {
        const updated = await runner.runOnePly(match);
        const latest = await repository.getMatch(match.id).catch(() => null);
        if (latest?.status === 'COMPLETED' && (isLlmProvider(latest.white_profile?.engine?.provider) || isLlmProvider(latest.black_profile?.engine?.provider))) {
          reflectAfterMatch(repository, match.id)
            .then((lessons) => {
              if (lessons.length > 0) {
                process.stdout.write(`[AgentLearning] Stored ${lessons.length} new skill rule(s) after ${match.id}\n`);
              }
            })
            .catch((err) => {
              process.stderr.write(`[AgentLearning] Error after ${match.id}: ${err instanceof Error ? err.message : err}\n`);
            });
        }
        void updated;
      }
      await marketWorker.runOnce();
      if (!match) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    } catch (error) {
      process.stderr.write(`Coordinator error: ${error.stack || error.message}\n`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
}

main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
