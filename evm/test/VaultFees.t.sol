// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultAudit2.t.sol";

/// The pools' fees are the platform's (2026-12-04, the owner): every pool's treasury is the platform's fee account, and
/// the vaults are fee-free because each pool lists them in `vaults` — not because one of them is the treasury.
contract VaultFeesTest is AuditBase {
    address platform = makeAddr("platform");

    function setUp() public override {
        super.setUp();
        setRates(10, 10);
        for (uint256 i = 0; i < 3; i++) pools[i].setTreasury(platform);
    }

    function tokensOf(uint256 i, address who, uint8 tier) internal view returns (uint256) {
        SharePotPerp.Tier memory t = pools[i].tierInfo(tier);
        uint256 sh = pools[i].sharesOf(who, tier);
        return t.shares == 0 ? 0 : sh * t.held / t.shares;
    }

    /// A user's entry pays 0.1 %: the platform's hedge shares, which it exits and withdraws like anyone (fee-free).
    function test_aUsersFeeGoesToThePlatformWhichWithdrawsIt() public {
        opened();
        atMember(2);
        pdep(p1, 0, LONG2, 100 * TOK);
        settle(0, 2, val(100));
        assertApproxEqAbs(tokensOf(0, platform, HEDGE), TOK / 10, 2);
        assertApproxEqAbs(tokensOf(0, p1, LONG2), 100 * TOK - TOK / 10, 2);
        assertEq(pools[0].sharesOf(address(st), HEDGE), 0, "the stable vault gets no fee");
        atMember(3);
        pred(platform, 0, HEDGE, pools[0].sharesOf(platform, HEDGE));
        settle(0, 3, val(100));
        uint256 b = stocks[0].balanceOf(platform);
        pools[0].claim(platform, 3, HEDGE);
        assertGe(stocks[0].balanceOf(platform) - b, TOK / 10 - 2, "the treasury's exit is fee-free");
    }

    /// The stable vault's hedge entry and exit pay no fee, and add nothing to the platform's fee shares.
    function test_theStableVaultsHedgeIsFeeFree() public {
        opened();
        atMember(2);
        dep(st, alice, 2_000 * USD, 0);
        pdep(p1, 0, LONG2, 100 * TOK); // longs, so the hedge is matched
        closeAll(2, val(100));
        uint256 fees = pools[0].sharesOf(platform, HEDGE);
        assertGt(fees, 0);
        atGap(3);
        hedgeBuy(0, 1_000 * USD, 10 * TOK);
        settleAll(3, val(100));
        assertEq(pools[0].sharesOf(platform, HEDGE), fees, "no fee on the vault's entry");
        assertApproxEqAbs(tokensOf(0, address(st), HEDGE), 10 * TOK, 2);
        atGap(4);
        uint256 sh = pools[0].sharesOf(address(st), HEDGE);
        uint256 worth = tokensOf(0, address(st), HEDGE);
        hedgeExit(0, sh);
        settleAll(4, val(100));
        assertEq(pools[0].sharesOf(platform, HEDGE), fees, "no fee on the vault's exit");
        SharePotPerp.Batch memory free_ = pools[0].batch(4, HEDGE, 1);
        assertEq(free_.redIn, sh);
        assertGe(free_.tokensOut + 2, worth, "paid out in full");
        assertEq(pools[0].batch(4, HEDGE, 0).redIn, 0);
    }

    /// The stock vault's Long 2x entry pays no fee either.
    function test_theStockVaultsEntryIsFeeFree() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 20 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        uint256 fees = pools[0].sharesOf(platform, HEDGE);
        atGap(3);
        enter(6 * TOK);
        settle(0, 3, val(100));
        assertEq(pools[0].sharesOf(platform, HEDGE), fees, "no fee on the vault's entry");
        assertApproxEqAbs(tokensOf(0, address(sv), LONG2), 6 * TOK, 2);
    }

    /// A vault contract taken off the pool's list pays the fee like anyone: being a vault contract is not enough, the
    /// pool's list is what makes it fee-free (fees review F4: the earlier version of this test used a plain wallet and
    /// did not catch "every contract is fee-free").
    function test_anUnlistedStockVaultPaysTheFee() public {
        opened();
        address[] memory onlyStable = new address[](1);
        onlyStable[0] = address(st);
        pools[0].setVaults(onlyStable);
        assertFalse(pools[0].isVault(address(sv)));
        atMember(2);
        dep(sv, alice, 1_000 * USD, 20 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        uint256 fees = tokensOf(0, platform, HEDGE);
        atMember(3); // before the lead: an unlisted vault is an ordinary user
        enter(6 * TOK);
        settle(0, 3, val(100));
        assertApproxEqAbs(tokensOf(0, platform, HEDGE) - fees, 6 * TOK / 1000, 2, "the unlisted vault's entry fee");
        assertApproxEqAbs(tokensOf(0, address(sv), LONG2), 6 * TOK - 6 * TOK / 1000, 2);
    }

    /// The pools are version 3: their listed vaults are fee-free (a version 2 pool is refused by the vaults).
    function test_thePoolsAreVersion3() public view {
        for (uint256 i = 0; i < 3; i++) assertEq(pools[i].VERSION(), 3);
    }

    /// A pool whose treasury is the platform can be listed in the stable vault; one that does not list the vault
    /// cannot.
    function test_addPoolNeedsTheVaultListedNotTheTreasury() public {
        MockStock s = new MockStock("AMZNc", "AMZNc", 8);
        SharePotPerp p = newPool(s);
        p.setTreasury(platform);
        p.setUserLead(LEAD);
        vm.expectRevert(BadConfig.selector);
        st.addPool(p, SCALE);
        address[] memory vs = new address[](1);
        vs[0] = address(st);
        p.setVaults(vs);
        st.addPool(p, SCALE);
        assertEq(st.poolCount(), 4);
        assertEq(p.treasury(), platform);
    }
}
