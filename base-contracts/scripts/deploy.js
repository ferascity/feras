import hre from "hardhat";
import { privateKeyToAccount } from "viem/accounts";

const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function resolveEvmAddress(value, label) {
  const trimmed = String(value || "").trim();
  if (!trimmed) throw new Error(`${label} is required`);
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return trimmed;
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    return privateKeyToAccount(trimmed).address;
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return privateKeyToAccount(`0x${trimmed}`).address;
  }
  throw new Error(`${label} must be a 20-byte 0x address or 32-byte private key`);
}

async function main() {
  const { viem } = await hre.network.connect();
  const [deployer] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const networkName = hre.network.name || "baseSepolia";

  const defaultUsdc =
    networkName === "base" ? BASE_MAINNET_USDC : BASE_SEPOLIA_USDC;
  const acceptedToken = process.env.FERAS_BASE_USDC_ADDRESS || defaultUsdc;
  const settlementAuthority = resolveEvmAddress(
    process.env.FERAS_BASE_SETTLEMENT_AUTHORITY,
    "FERAS_BASE_SETTLEMENT_AUTHORITY"
  );
  const treasury = resolveEvmAddress(
    process.env.FERAS_BASE_TREASURY_ADDRESS,
    "FERAS_BASE_TREASURY_ADDRESS"
  );
  const feeBps = Number(process.env.FERAS_BASE_FEE_BPS || 250);
  const claimWindowSeconds = BigInt(
    process.env.FERAS_BASE_CLAIM_WINDOW_SECONDS || 30 * 24 * 60 * 60
  );

  const balance = await publicClient.getBalance({ address: deployer.account.address });
  console.log(`Deployer Address:     ${deployer.account.address} (balance: ${Number(balance) / 1e18} ETH)`);
  console.log(`Settlement Authority: ${settlementAuthority}`);
  console.log(`Treasury Address:     ${treasury}`);
  console.log(`Accepted USDC Token:  ${acceptedToken}`);

  const market = await viem.deployContract("FerasMarket", [
    settlementAuthority,
    treasury,
    acceptedToken,
    feeBps,
    claimWindowSeconds,
  ]);

  console.log(`FerasMarket deployed at: ${market.address}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
