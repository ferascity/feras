import assert from "node:assert/strict";
import { describe, it } from "node:test";
import hre from "hardhat";
import { keccak256, toHex, parseUnits } from "viem";

describe("FerasMarket", function () {
  async function deployFixture() {
    const { viem, networkHelpers } = await hre.network.connect();
    const [authority, settlement, treasury, alice, bob] = await viem.getWalletClients();

    const usdc = await viem.deployContract("MockUSDC");
    const feeBps = 200; // 2%
    const claimWindow = 7n * 24n * 60n * 60n; // 7 days

    const market = await viem.deployContract("FerasMarket", [
      settlement.account.address,
      treasury.account.address,
      usdc.address,
      feeBps,
      claimWindow,
    ]);

    await usdc.write.mint([alice.account.address, parseUnits("1000", 6)]);
    await usdc.write.mint([bob.account.address, parseUnits("1000", 6)]);

    await usdc.write.approve([market.address, parseUnits("1000", 6)], {
      account: alice.account,
    });
    await usdc.write.approve([market.address, parseUnits("1000", 6)], {
      account: bob.account,
    });

    const matchIdHash = keccak256(toHex("stocks-nvda-tsla-001"));
    const transcriptHash = keccak256(toHex("transcript-001"));

    return {
      market,
      usdc,
      authority,
      settlement,
      treasury,
      alice,
      bob,
      networkHelpers,
      matchIdHash,
      transcriptHash,
    };
  }

  it("runs full create -> place -> lock -> settle -> claim lifecycle", async function () {
    const { market, usdc, settlement, treasury, alice, bob, networkHelpers, matchIdHash, transcriptHash } =
      await deployFixture();

    const now = BigInt(await networkHelpers.time.latest());
    await market.write.createMarket([matchIdHash, now + 300n]);

    await market.write.placePosition([matchIdHash, 0, parseUnits("100", 6), 1n], {
      account: alice.account,
    });
    await market.write.placePosition([matchIdHash, 2, parseUnits("300", 6), 1n], {
      account: bob.account,
    });

    await market.write.lockMarket([matchIdHash]);
    await market.write.settleMarket([matchIdHash, 0, transcriptHash], {
      account: settlement.account,
    });

    const treasuryBal = await usdc.read.balanceOf([treasury.account.address]);
    assert.equal(treasuryBal, parseUnits("8", 6));

    const alicePosId = await market.read.positionKey([matchIdHash, alice.account.address, 1n]);
    await market.write.claim([alicePosId], { account: alice.account });

    const aliceBal = await usdc.read.balanceOf([alice.account.address]);
    assert.equal(aliceBal, parseUnits("1292", 6));
  });

  it("cancels and refunds when there is no winning pool", async function () {
    const { market, usdc, settlement, alice, networkHelpers, matchIdHash, transcriptHash } =
      await deployFixture();

    const now = BigInt(await networkHelpers.time.latest());
    await market.write.createMarket([matchIdHash, now + 300n]);
    await market.write.placePosition([matchIdHash, 0, parseUnits("50", 6), 1n], {
      account: alice.account,
    });
    await market.write.lockMarket([matchIdHash]);

    await assert.rejects(async () => {
      await market.write.settleMarket([matchIdHash, 2, transcriptHash], {
        account: settlement.account,
      });
    });

    await market.write.cancelMarket([matchIdHash]);
    const posId = await market.read.positionKey([matchIdHash, alice.account.address, 1n]);
    await market.write.claimRefund([posId], { account: alice.account });

    const aliceBal = await usdc.read.balanceOf([alice.account.address]);
    assert.equal(aliceBal, parseUnits("1000", 6));
  });
});
