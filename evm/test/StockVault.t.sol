// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultFixture.sol";

/// The stock vault (pool 0, its Long 2x tier): the Solana engine tests (programs/sharepot-vault/src/engine/tests.rs)
/// ported, plus the EVM-specific parts (EIP-712 authorizations, exits claimed directly in the pool).
contract StockVaultTest is VaultFixture {
    // ---------------------------------------------------------------------------------------------- setup

    function test_usdConversionRoundsBothWays() public view {
        assertEq(sv.usdOf(TOK, 74_457_375_330, false), 744_573_753);
        assertEq(sv.usdOf(TOK, 74_457_375_330, true), 744_573_754);
        assertEq(sv.usdOf(3, val(1), false), 0);
        assertEq(sv.usdOf(3, val(1), true), 1);
        assertEq(sv.usdOf(0, val(1), true), 0);
        // the pool's ceilings (1e27 raw tokens, value 1e36) stay inside 256 bits
        assertEq(sv.usdOf(1e27, 1e36, false), 1e27 * 1e36 * USD / (SCALE * TOK));
    }

    function test_constructor_checksTierScaleRolesTokens() public {
        IERC20V u = IERC20V(address(usdc));
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], u, HEDGE, SCALE, admin, keeper, desk); // short
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], u, SHORT2, SCALE, admin, keeper, desk);
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], u, 4, SCALE, admin, keeper, desk); // no such tier
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], u, LONG2, 0, admin, keeper, desk);
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], IERC20V(address(stocks[0])), LONG2, SCALE, admin, keeper, desk); // USDC == stock
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], u, LONG2, SCALE, admin, keeper, keeper); // keeper == desk: no second key
        vm.expectRevert(BadConfig.selector);
        new StockVault(pools[0], u, LONG2, SCALE, address(0), keeper, desk);
        // a raw stock unit worth more than a USDC raw unit at value 1
        MockStock whole = new MockStock("W", "W", 0);
        SharePotPerp pw = newPool(whole);
        vm.expectRevert(BadConfig.selector);
        new StockVault(pw, u, LONG2, 1, admin, keeper, desk);
        assertEq(sv.tradeBoundBps(), 300);
        assertEq(sv.exposureSlackBps(), 500);
        assertEq(sv.turnoverBps(), 2_500);
    }

    function test_configure_adminOnly_bounded_twoStepAdmin() public {
        address[3] memory who = [keeper, desk, alice];
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(who[i]);
            vm.expectRevert(NotAdmin.selector);
            sv.configure(4, 1);
        }
        vm.expectRevert(BadConfig.selector);
        sv.configure(6, 1_001);
        vm.expectRevert(BadConfig.selector);
        sv.configure(7, 2_001);
        vm.expectRevert(BadConfig.selector);
        sv.configure(8, 20_001);
        vm.expectRevert(BadConfig.selector);
        sv.configure(0, 0); // keeper 0
        vm.expectRevert(BadConfig.selector);
        sv.configure(0, uint256(uint160(desk))); // keeper == desk
        vm.expectRevert(BadConfig.selector);
        sv.configure(1, uint256(uint160(keeper)));
        vm.expectRevert(BadConfig.selector);
        sv.configure(0, uint256(uint160(alice)) | (1 << 200)); // not an address
        vm.expectRevert(BadConfig.selector);
        sv.configure(4, 2);
        vm.expectRevert(BadConfig.selector);
        sv.configure(9, 0);
        vm.expectRevert(BadConfig.selector);
        sv.configure(3, uint256(uint160(alice))); // acceptAdmin only
        sv.configure(8, 20_000);
        sv.configure(8, 0);
        assertEq(sv.turnoverBps(), 0);
        sv.configure(6, 1_000);
        sv.configure(7, 2_000);
        sv.configure(5, 5 * USD);
        sv.configure(0, uint256(uint160(carol)));
        assertEq(sv.keeper(), carol);
        sv.configure(2, uint256(uint160(bob)));
        assertEq(sv.admin(), admin); // not yet
        vm.prank(alice);
        vm.expectRevert(NotAdmin.selector);
        sv.acceptAdmin();
        vm.prank(bob);
        sv.acceptAdmin();
        assertEq(sv.admin(), bob);
        vm.expectRevert(NotAdmin.selector);
        sv.configure(4, 1);
        assertEq(sv.tradeBoundBps(), 1_000);
        assertEq(sv.exposureSlackBps(), 2_000);
        assertEq(sv.capUsd(), 5 * USD);
    }

    // --------------------------------------------------------------------------------------- member window

    function test_memberWindow_endsAtThePoolsUserLead_thenNextDay() public {
        at(cutoff(1) - LEAD - 1);
        assertEq(dep(sv, alice, 10 * USD, 0), 1);
        assertEq(sv.requestDay(), 1);
        at(cutoff(1) - LEAD); // the pool stops taking users for day 1; members go to day 2
        vm.expectRevert(PendingOtherDay.selector);
        dep(sv, alice, 10 * USD, 0); // her day-1 deposit is not priced yet
        assertEq(dep(sv, bob, 10 * USD, 0), 2);
        assertEq(sv.requestDay(), 2);
        vm.prank(p1);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        pools[0].requestDeposit(LONG2, TOK);
        // the vault's cursor never goes back: with a lead of 0 (pool setting) day 1 would be open again for the
        // pool's users, but the vault keeps sending members to day 2 (priced later, never earlier)
        pools[0].setUserLead(0);
        assertEq(sv.requestDay(), 2);
        pools[0].setUserLead(LEAD);
        // past the last scheduled day's window: NoDayScheduled
        vm.warp(cutoff(pools[0].lastScheduled()) - LEAD);
        vm.expectRevert(NoDayScheduled.selector);
        sv.requestDay();
        vm.expectRevert(NoDayScheduled.selector);
        dep(sv, carol, 10 * USD, 0);
    }

    function test_pendingRequestForAnotherDay_bookedIfPriced_elseRefused() public {
        opened();
        atMember(2);
        dep(sv, alice, 100 * USD, 0);
        atGap(2);
        vm.expectRevert(PendingOtherDay.selector);
        dep(sv, alice, 100 * USD, 0); // day 3 now, day 2 unpriced
        settle(0, 2, val(100));
        sv.closeDay();
        assertEq(dep(sv, alice, 100 * USD, 0), 3); // booked first, then the new request
        assertEq(sv.member(alice).shares, 100 * USD * 1e6);
        uint256 sh = sv.member(alice).shares;
        wd(sv, alice, sh / 2);
        atMember(4);
        vm.expectRevert(PendingOtherDay.selector);
        wd(sv, alice, 1); // day-3 withdrawal unpriced
    }

    function test_depositRules_minCapPauseNoPrice() public {
        atMember(1);
        vm.expectRevert(NoPrice.selector); // stock before the pool's first close
        dep(sv, alice, 10 * USD, TOK);
        settleAll(1, val(100));
        atMember(2);
        vm.expectRevert(TooSmall.selector);
        dep(sv, alice, USD - 1, 0);
        vm.expectRevert(Zero.selector);
        dep(sv, alice, 0, 0);
        vm.expectRevert(TooSmall.selector);
        dep(sv, alice, 0, TOK / 100 - 1); // $0.99 of stock
        sv.configure(5, 50 * USD);
        dep(sv, alice, 10 * USD, 2 * TOK / 10); // $30
        vm.expectRevert(CapReached.selector);
        dep(sv, bob, 21 * USD, 0); // pending counts (stock at the last close)
        dep(sv, bob, 20 * USD, 0);
        sv.configure(5, 0);
        sv.configure(4, 1);
        vm.expectRevert(Paused.selector);
        dep(sv, carol, 10 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        // withdrawals and claims still work while paused
        atMember(3);
        wd(sv, alice, sharesOf(sv, alice));
        settle(0, 3, val(100));
        sv.closeDay();
        sell(2 * TOK / 10, 20 * USD); // pays what is owed (exempt from the cap)
        assertEq(claimOf(sv, alice), 30 * USD);
        // the hard ceiling applies even without a cap
        sv.configure(4, 0);
        atMember(4);
        usdc.mint(mallory, 1e18);
        vm.prank(mallory);
        vm.expectRevert(CapReached.selector);
        sv.deposit(1e18, 0);
    }

    function test_pricesUsdcAndStockDepositsTogether() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        dep(sv, bob, 0, 10 * TOK); // $1,000 at $100
        dep(sv, carol, 500 * USD, 5 * TOK);
        settle(0, 2, val(110)); // the stock is worth $1,100 at the close that prices it
        sv.closeDay();
        (uint256 a, uint256 b, uint256 c) = (sharesOf(sv, alice), sharesOf(sv, bob), sharesOf(sv, carol));
        assertEq(a, 1_000 * USD * 1e6);
        assertEq(b, 1_100 * USD * 1e6);
        assertEq(c, 1_050 * USD * 1e6);
        assertEq(sv.totalShares(), a + b + c);
        assertEq(sv.lastNav(), 3_150 * USD);
        assertEq(sv.day(2).pricedAt, 2);
        atMember(3);
        dep(sv, mallory, 10 * USD, 0);
        settle(0, 3, val(121));
        sv.closeDay();
        assertEq(sv.lastNav(), 3_315 * USD + 10 * USD); // 1500 USDC + 15 tokens × $121, + mallory's $10
    }

    // ------------------------------------------------------------------------------------------- closeDay

    function test_closeRefusals() public {
        vm.expectRevert(NotLatestClose.selector); // no close at all yet
        sv.closeDay();
        opened();
        vm.expectRevert(NothingToClose.selector);
        sv.closeDay();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        atGap(2);
        dep(sv, bob, 1_000 * USD, 0); // day 3
        vm.expectRevert(NothingToClose.selector); // the latest close is day 1 (< every open day)
        sv.closeDay();
        // a proposal is not a close
        at(cutoff(2));
        pools[0].propose(2, val(100), bytes32(0));
        vm.expectRevert(NothingToClose.selector);
        sv.closeDay();
        // the admin settles at once: the vault still waits an hour after the proposal (its guard's floor)
        pools[0].settle(2);
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(1), val(100), cutoff(2) + 1 hours));
        sv.closeDay();
        at(cutoff(2) + 1 hours);
        sv.closeDay();
        assertTrue(sv.day(2).priced);
        assertFalse(sv.day(3).priced);
        vm.expectRevert(NothingToClose.selector); // priced once only
        sv.closeDay();
        // the pool's last processed day is skipped: no close until the next settlement
        skip(0, 3);
        vm.expectRevert(NotLatestClose.selector);
        sv.closeDay();
        settle(0, 4, val(100));
        sv.closeDay();
        assertEq(sv.day(3).pricedAt, 4);
    }

    function test_closePricesEveryOpenDayUpToTheLatestCloseAtOnce() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        wd(sv, alice, sharesOf(sv, alice) / 4);
        dep(sv, bob, 200 * USD, 0);
        settle(0, 3, val(100));
        atMember(4);
        dep(sv, carol, 300 * USD, 0);
        settle(0, 4, val(100));
        vm.expectEmit(true, false, false, false, address(sv));
        emit VaultBase.Closed(4, 0, 0, 0, 0, 0, 0, 2);
        sv.closeDay();
        VaultBase.Day memory d3 = sv.day(3);
        VaultBase.Day memory d4 = sv.day(4);
        assertEq(d3.pricedAt, 4);
        assertEq(d4.pricedAt, 4);
        assertEq(d3.nav, d4.nav);
        assertEq(d3.totalShares, d4.totalShares);
        assertEq(owedOf(sv, alice), 250 * USD);
        assertEq(sharesOf(sv, bob) * 3, sharesOf(sv, carol) * 2);
        // syncMember is silent when there is nothing to book
        vm.recordLogs();
        sv.syncMember(alice);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_skippedDayIsPricedAtTheNextSettledClose() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        skip(0, 2);
        vm.expectRevert(NotLatestClose.selector);
        sv.closeDay();
        settle(0, 3, val(100));
        sv.closeDay();
        assertEq(sv.day(2).pricedAt, 3);
    }

    /// Audit (Base, reliability #1): a pool late for days used to fill the four open keys and refuse every request
    /// (TooManyOpenDays). Now a request joins the latest open key, which is then priced no earlier than the request's
    /// own day: never refused, never priced at a close known when it was made.
    function test_fullOpenKeys_joinTheLatest_pricedNoEarlierThanTheRequest() public {
        opened();
        address[4] memory us = [alice, bob, carol, mallory];
        for (uint256 d = 2; d <= 5; d++) {
            atMember(d);
            dep(sv, us[d - 2], 10 * USD, 0); // the pool settles none of these days in time
        }
        atMember(6);
        vm.expectEmit(true, false, false, true, address(sv));
        emit VaultBase.RequestJoined(5, 6);
        assertEq(dep(sv, p1, 10 * USD, 0), 5); // joins day 5, priced no earlier than day 6
        assertEq(sv.day(5).notBefore, 6);
        // the late days settle: day 5's close was already known when p1 asked, so day 5 is not priced at it
        for (uint256 d = 2; d <= 5; d++) settle(0, d, val(100));
        sv.closeDay();
        assertTrue(sv.day(4).priced);
        assertFalse(sv.day(5).priced);
        assertEq(sv.openKeys().length, 1);
        settle(0, 6, val(100));
        sv.closeDay();
        assertEq(sv.day(5).pricedAt, 6);
        assertEq(sharesOf(sv, p1), 10 * USD * 1e6);
        assertEq(sharesOf(sv, mallory), 10 * USD * 1e6);
    }

    // ------------------------------------------------------------------------------------------- 1x guard

    function test_perpEnterIsCappedAt1x() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 20 * TOK); // $1,000 + 20 tokens at $100
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        // holding X in Long 2x and X in USDC is 1x: 10 tokens against $1,000 USDC + 5 % slack
        vm.prank(keeper);
        vm.expectRevert(ExposureTooHigh.selector);
        sv.perpEnter(10 * TOK + TOK / 2 + 1);
        enter(6 * TOK);
        // unfilled entries count: 6 + 4.5 tokens = $1,050 = the limit (the admin enters: the keeper once a day)
        vm.expectRevert(ExposureTooHigh.selector);
        sv.perpEnter(4 * TOK + TOK / 2 + 1);
        sv.perpEnter(4 * TOK + TOK / 2);
        // filled tokens count the same way
        settle(0, 3, val(100));
        atMember(4);
        dep(sv, bob, 0, TOK);
        atGap(4);
        vm.prank(keeper);
        vm.expectRevert(ExposureTooHigh.selector);
        sv.perpEnter(TOK);
        // the keeper's loose buy cannot push it over 1x either (it spends the USDC that backs the position)
        vm.expectRevert(ExposureTooHigh.selector);
        this.extBuy(100 * USD, TOK);
    }

    function extBuy(uint256 u, uint256 s) external {
        buy(u, s);
    }

    function test_enterGuardValuesThePositionAndOwed() public {
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        dep(sv, bob, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        buy(1_600 * USD, 16 * TOK);
        vm.prank(keeper);
        vm.expectRevert(ExposureTooHigh.selector);
        sv.perpEnter(15 * TOK); // $1,500 in Long 2x vs $1,400 USDC + 5 %
        enter(14 * TOK); // $1,400 vs $1,400: two tokens stay loose
        settle(0, 3, val(100));
        atMember(4);
        wd(sv, bob, sharesOf(sv, bob)); // $1,000 owed → cash for the guard is $500
        settle(0, 4, val(100));
        sv.closeDay();
        assertEq(sv.owedUsdc(), 1_000 * USD);
        atGap(5);
        vm.prank(keeper);
        vm.expectRevert(ExposureTooHigh.selector);
        sv.perpEnter(1); // 14 tokens in Long 2x are already far above the $500 that is its own
        vm.expectRevert(ExposureTooHigh.selector);
        this.extBuy(10 * USD, TOK / 10); // and a buy may not spend that $500 into more stock either
    }

    // --------------------------------------------------------------------------------------------- trades

    function test_tradePriceBoundOwedAndDesk() public {
        opened();
        atMember(2);
        dep(sv, alice, 10_000 * USD, 0);
        dep(sv, bob, 10_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        vm.expectRevert(PriceOutOfBound.selector);
        this.extBuy(1_031 * USD, 10 * TOK); // at most the last close + 3 %
        buy(1_030 * USD, 10 * TOK);
        vm.expectRevert(Zero.selector);
        this.extBuy(100 * USD, 0);
        vm.expectRevert(PriceOutOfBound.selector);
        this.extSell(10 * TOK, 970 * USD - 1); // at least the last close − 3 %
        sell(5 * TOK, 485 * USD);
        vm.expectRevert(NotOwnStock.selector);
        this.extSell(6 * TOK, 600 * USD); // more than it holds
        settle(0, 3, val(100));
        // a buy may not dig into owed USDC
        atMember(4);
        wd(sv, bob, sharesOf(sv, bob));
        settle(0, 4, val(100));
        sv.closeDay();
        uint256 free = sv.usdcHeld() - sv.owedUsdc();
        assertEq(sv.ownUsdc(), free);
        vm.expectRevert(SpendsOwed.selector);
        this.extBuy(free + 1, tokForBuy(free + 1, val(100), 300));
        buy(free / 2, tokForBuy(free / 2, val(100), 300));
        // a bound of 0 means exactly the last close
        sv.configure(6, 0);
        vm.expectRevert(PriceOutOfBound.selector);
        this.extSell(TOK, 100 * USD - 1);
        sell(TOK, 100 * USD);
    }

    function extSell(uint256 s, uint256 u) external {
        sell(s, u);
    }

    function test_tradeNeedsAClose() public {
        atMember(1);
        dep(sv, alice, 100 * USD, 0);
        vm.expectRevert(NoPrice.selector);
        this.extBuy(10 * USD, TOK);
    }

    /// The EIP-712 co-signature: only the desk sends, only with the keeper's (or the admin's) authorization of
    /// exactly these amounts, before its deadline, once per nonce; the keeper can cancel a nonce.
    function test_tradeNeedsTheDeskAndTheKeepersAuthorization() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = tradeSig(KEEPER_PK, true, 100 * USD, TOK, 7, dl);
        // the keeper alone (or anyone but the desk) cannot send it
        address[3] memory notDesk = [keeper, admin, mallory];
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(notDesk[i]);
            vm.expectRevert(NotDesk.selector);
            sv.trade(true, 100 * USD, TOK, 7, dl, sig);
        }
        // the desk alone (its own signature, or other amounts than signed) cannot either
        bytes memory other = tradeSig(OTHER_PK, true, 100 * USD, TOK, 7, dl);
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        sv.trade(true, 100 * USD, TOK, 7, dl, other);
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        sv.trade(true, 100 * USD + 1, TOK, 7, dl, sig);
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        sv.trade(false, 100 * USD, TOK, 7, dl, sig);
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        sv.trade(true, 100 * USD, TOK, 7, dl, hex"00");
        // expired
        vm.warp(dl + 1);
        vm.prank(desk);
        vm.expectRevert(AuthExpired.selector);
        sv.trade(true, 100 * USD, TOK, 7, dl, sig);
        // the real one, once
        dl = vm.getBlockTimestamp() + 600;
        sig = tradeSig(KEEPER_PK, true, 100 * USD, TOK, 7, dl);
        vm.prank(desk);
        sv.trade(true, 100 * USD, TOK, 7, dl, sig);
        assertTrue(sv.authUsed(7));
        vm.prank(desk);
        vm.expectRevert(AuthUsed.selector);
        sv.trade(true, 100 * USD, TOK, 7, dl, sig);
    }

    function openedWithAlice() internal {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
    }

    /// A signature made for another vault (domain), or the high-s twin of a valid one, does not authorize.
    function test_authorizationIsBoundToTheVault_andNotMalleable() public {
        openedWithAlice();
        uint256 dl = vm.getBlockTimestamp() + 600;
        // a signature for another vault (domain) does not work here
        bytes32 sh = keccak256(abi.encode(sv.TRADE_TYPEHASH(), true, 100 * USD, TOK, uint256(7), dl));
        bytes memory sig = sigFor(st, KEEPER_PK, sh);
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        sv.trade(true, 100 * USD, TOK, 7, dl, sig);
        // the high-s twin of a valid signature is refused
        (uint8 v_, bytes32 r_, bytes32 s_) =
            vm.sign(KEEPER_PK, keccak256(abi.encodePacked("\x19\x01", sv.domainSeparator(), sh)));
        uint256 n_ = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        sig = abi.encodePacked(r_, bytes32(n_ - uint256(s_)), v_ == 27 ? uint8(28) : uint8(27));
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        sv.trade(true, 100 * USD, TOK, 7, dl, sig);
        // the signature itself works
        sig = abi.encodePacked(r_, s_, v_);
        vm.prank(desk);
        sv.trade(true, 100 * USD, TOK, 7, dl, sig);
    }

    /// The admin's signature also authorizes (it may do what the keeper does); the keeper can cancel a nonce.
    function test_adminSignsToo_keeperCancelsANonce() public {
        openedWithAlice();
        uint256 dl = vm.getBlockTimestamp() + 600;
        uint256 adminPk = 0xAD;
        sv.configure(2, uint256(uint160(vm.addr(adminPk))));
        vm.prank(vm.addr(adminPk));
        sv.acceptAdmin();
        vm.prank(keeper);
        sv.cancelAuth(8);
        bytes memory sig = tradeSig(KEEPER_PK, true, 100 * USD, TOK, 8, dl);
        vm.prank(desk);
        vm.expectRevert(AuthUsed.selector);
        sv.trade(true, 100 * USD, TOK, 8, dl, sig);
        sig = tradeSig(adminPk, true, 100 * USD, TOK, 9, dl);
        vm.prank(desk);
        sv.trade(true, 100 * USD, TOK, 9, dl, sig);
        vm.prank(mallory);
        vm.expectRevert(NotKeeper.selector);
        sv.cancelAuth(10);
    }


    // --------------------------------------------------------------------------------------------- claims

    function test_claimsNeverUsePendingDepositsUsdc() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        buy(1_000 * USD, 10 * TOK); // all USDC to stock
        atMember(4);
        wd(sv, alice, sharesOf(sv, alice));
        settle(0, 3, val(100));
        settle(0, 4, val(100));
        sv.closeDay();
        atMember(5);
        dep(sv, bob, 5_000 * USD, 0);
        assertEq(usdc.balanceOf(address(sv)), 5_000 * USD);
        vm.expectRevert(NotYetLiquid.selector); // bob's pending $5,000 never pays alice
        sv.claim(alice);
        settle(0, 5, val(100));
        sv.closeDay(); // bob's deposit is priced: the vault's own now
        assertEq(sv.claim(alice), 1_000 * USD);
    }

    function test_claimBooksAndPaysOnlyWhatIsOwed_toTheMember() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        dep(sv, bob, 3_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        vm.expectRevert(NothingToClaim.selector);
        sv.claim(alice);
        atMember(3);
        uint256 sh = sharesOf(sv, alice);
        vm.expectRevert(InsufficientShares.selector);
        wd(sv, alice, sh + 1);
        vm.expectRevert(Zero.selector);
        wd(sv, alice, 0);
        wd(sv, alice, sh);
        vm.expectRevert(NothingToClaim.selector);
        sv.claim(alice);
        settle(0, 3, val(100));
        sv.closeDay();
        vm.expectRevert(NothingToClaim.selector);
        sv.claim(mallory);
        uint256 a0 = usdc.balanceOf(alice);
        uint256 m0 = usdc.balanceOf(mallory);
        vm.prank(mallory); // anyone may trigger it; it pays alice
        assertEq(sv.claim(alice), 1_000 * USD);
        assertEq(usdc.balanceOf(alice) - a0, 1_000 * USD);
        assertEq(usdc.balanceOf(mallory), m0);
        vm.expectRevert(NothingToClaim.selector);
        sv.claim(alice);
        assertEq(sv.owedUsdc(), 0);
    }

    // ------------------------------------------------------------------------------------------ perp exits

    /// Alice is in Long 2x through the vault; she leaves, the vault exits; the exit fills.
    function withFilledExit() internal returns (uint256 d) {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        pdep(p1, 0, SHORT1, 100 * TOK); // shorts crowded
        atGap(3);
        enter(10 * TOK);
        settle(0, 3, val(100));
        atMember(4);
        wd(sv, alice, sharesOf(sv, alice));
        dep(sv, mallory, 1_000 * USD, 0); // the would-be beneficiary of a NAV missing the exit
        atGap(4);
        d = exitPerp(pools[0].sharesOf(address(sv), LONG2));
        assertEq(d, 4);
        settle(0, 4, val(100));
    }

    function test_exitMustBeClaimedBeforeTheClose_exactTokens() public {
        uint256 d = withFilledExit();
        vm.expectRevert(ExitUnclaimed.selector);
        sv.closeDay();
        vm.expectRevert(UnknownExit.selector);
        sv.perpClaim(d + 1);
        uint256 s0 = sv.stockLedger();
        sv.perpClaim(d);
        assertEq(sv.stockLedger() - s0, 10 * TOK);
        assertEq(sv.exits().length, 0);
        vm.expectRevert(UnknownExit.selector);
        sv.perpClaim(d);
        sv.closeDay();
        assertEq(owedOf(sv, alice), 2_000 * USD);
        assertEq(sharesOf(sv, mallory), 1_000 * USD * 1e6); // no windfall
    }

    /// The pool's claim is permissionless and pays the vault: an outsider claims the vault's exit directly. Its
    /// tokens are in the vault but not on its books; closeDay and the keeper's perp actions refuse until the
    /// vault books them (perpClaim, anyone), so nobody is priced against a NAV missing them.
    function test_exitClaimedDirectlyInThePool_blocksUntilBooked() public {
        uint256 d = withFilledExit();
        pools[0].claim(address(sv), d, LONG2); // mallory, in the same transaction as the close
        vm.expectRevert(ExitClaimedElsewhere.selector);
        sv.closeDay();
        atGap(5);
        vm.prank(keeper);
        vm.expectRevert(ExitClaimedElsewhere.selector);
        sv.perpEnter(1);
        vm.prank(keeper);
        vm.expectRevert(ExitClaimedElsewhere.selector);
        sv.perpExit(1);
        sv.perpClaim(d); // books the 10 tokens that arrived
        assertEq(sv.stockLedger(), stocks[0].balanceOf(address(sv)));
        sv.closeDay();
        assertEq(sv.day(4).nav, 2_000 * USD);
        assertEq(owedOf(sv, alice), 2_000 * USD);
        assertEq(sharesOf(sv, mallory), 1_000 * USD * 1e6);
    }

    /// Stock that arrived through the vault (a member's pending deposit, a desk trade) is on its books, so it
    /// cannot stand in for an exit's tokens that did not arrive.
    function test_pendingStockCannotStandInForAnExitsTokens() public {
        uint256 d = withFilledExit();
        // the exit's tokens are taken out of the vault's sight: claimed, then the books are short of them
        pools[0].claim(address(sv), d, LONG2);
        vm.prank(address(sv));
        stocks[0].transfer(mallory, 10 * TOK); // (a stand-in for tokens the vault never received)
        atMember(5);
        dep(sv, carol, 0, 11 * TOK);
        vm.expectRevert(NotArrived.selector);
        sv.perpClaim(d);
        // a gift standing in for them costs the giver at least what it covers
        vm.prank(mallory);
        stocks[0].transfer(address(sv), 10 * TOK);
        sv.perpClaim(d);
    }

    function test_exitRecordMergesSameDay_andNeedsTheFillingClose() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        enter(10 * TOK);
        settle(0, 3, val(100));
        atGap(4);
        uint256 one = pools[0].sharesOf(address(sv), LONG2) / 10;
        exitPerp(one);
        vm.prank(admin);
        sv.perpExit(2 * one); // the admin may act as the keeper; same day: merged, as in the pool
        PerpExit[] memory xs = sv.exits();
        assertEq(xs.length, 1);
        assertEq(xs[0].day, 4);
        assertEq(xs[0].red, 3 * one);
        vm.expectRevert(NotSettled.selector);
        sv.perpClaim(4);
        skip(0, 4); // rolled into day 5
        vm.expectRevert(NotSettled.selector);
        sv.perpClaim(4);
        settle(0, 5, val(100));
        sv.perpClaim(4);
        assertEq(sv.stockHeld(), 3 * TOK);
    }

    // ------------------------------------------------------------------------------------------ keeper

    function test_keeperPerpActionsNeedEveryEarlierPriceableDayClosed() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        atGap(2);
        dep(sv, bob, 1_000 * USD, 0); // day 3
        settle(0, 2, val(100));
        atGap(3);
        vm.prank(keeper);
        vm.expectRevert(EarlierDayOpen.selector);
        sv.perpEnter(TOK);
        vm.prank(keeper);
        vm.expectRevert(EarlierDayOpen.selector);
        sv.perpExit(1);
        vm.expectRevert(EarlierDayOpen.selector);
        sv.perpCancel(0);
        sv.closeDay(); // prices day 2 (day 3 stays open: not before the current day)
        enter(TOK);
        vm.prank(mallory);
        vm.expectRevert(NotKeeper.selector);
        sv.perpEnter(TOK);
        vm.prank(mallory);
        vm.expectRevert(NotKeeper.selector);
        sv.perpExit(1);
        vm.prank(mallory);
        vm.expectRevert(NotAdmin.selector);
        sv.perpCancel(0);
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector); // the keeper never takes an entry back (each cancel keeps a fee)
        sv.perpCancel(0);
        uint256 s0 = sv.stockHeld();
        sv.perpCancel(0); // the admin's emergency cancel: the entry comes back to the vault's books
        assertEq(sv.stockHeld(), s0 + TOK);
        assertEq(sv.stockLedger(), stocks[0].balanceOf(address(sv)));
        // an entry for a later day blocks the close (its tokens are neither in the vault nor in the tier)
        vm.prank(keeper);
        vm.expectRevert(OncePerDay.selector); // the keeper entered today already
        sv.perpEnter(2 * TOK);
        sv.perpEnter(2 * TOK); // the admin is not limited
        vm.expectRevert(NotOwnStock.selector);
        sv.perpEnter(10 * TOK); // only the vault's own stock
        settle(0, 3, val(100));
        sv.closeDay(); // the day-3 entry is filled: counted
        assertEq(sv.position().unfilled, 0);
    }

    function extEnter(uint256 a) external {
        enter(a);
    }

    /// A late settlement: the keeper acts in the next gap; the late day's close then waits for that entry and
    /// both are priced at the next close.
    function test_aLateDayDoesNotBlockTheNextGap_andIsPricedLater() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 500 * USD, 0);
        atGap(4); // day 3 not settled (late): not priceable, does not block
        enter(TOK);
        settle(0, 3, val(100));
        vm.expectRevert(EntryUnbooked.selector); // the day-4 entry is out of the vault, not in the tier yet
        sv.closeDay();
        settle(0, 4, val(100));
        sv.closeDay();
        assertEq(sv.day(3).pricedAt, 4);
    }

    // ------------------------------------------------------------------------------------------ insolvency

    function test_insolventEvenWithNoShares_topUpIsTheWayOut() public {
        opened();
        atMember(2);
        dep(sv, alice, 0, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        wd(sv, alice, sharesOf(sv, alice)); // everyone leaves: $1,000 owed, the vault holds 10 tokens
        settle(0, 3, val(100));
        sv.closeDay();
        assertEq(sv.totalShares(), 0);
        atMember(4);
        dep(sv, bob, 1_000 * USD, 0);
        settle(0, 4, val(98)); // the stock fell before it was sold: $980 for $1,000 owed
        vm.expectRevert(Insolvent.selector);
        sv.closeDay();
        vm.expectRevert(NotYetLiquid.selector);
        sv.claim(alice);
        usdc.mint(address(sv), 20 * USD); // a gift is not on the books: still insolvent
        vm.expectRevert(Insolvent.selector);
        sv.closeDay();
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        sv.topUp(20 * USD);
        sv.topUp(20 * USD);
        sv.closeDay();
        assertEq(sharesOf(sv, bob), 1_000 * USD * 1e6);
    }

    function test_sharePriceCollapseIsInsolventNotAnOverflow() public {
        opened();
        atMember(2);
        dep(sv, alice, 0, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 1_000 * USD, 0);
        settle(0, 3, 1); // admin propose: the stock is worth (almost) nothing
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(2), uint256(1), cutoff(3) + 24 hours));
        sv.closeDay(); // the guard holds a −100 % close …
        sv.ackClose(); // … until the admin acknowledges it
        vm.expectRevert(Insolvent.selector);
        sv.closeDay();
    }

    /// An empty vault prices with the virtual holder too: what accumulated in it (here a top-up) is not handed to
    /// the next depositor, who gets exactly what they paid for.
    function test_emptyVaultDoesNotHandItsValueToTheNextDepositor() public {
        opened();
        sv.topUp(1_000 * USD);
        atMember(2);
        dep(sv, mallory, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        wd(sv, mallory, sharesOf(sv, mallory));
        settle(0, 3, val(100));
        sv.closeDay();
        assertApproxEqAbs(owedOf(sv, mallory), 1_000 * USD, 1_000); // ≤ $0.001 of rounding to the virtual holder
    }

    // ------------------------------------------------------------------------------------------ extremes

    function test_extremesNeverPanic() public {
        atMember(1);
        settle(0, 1, 1e36);
        atMember(2);
        usdc.mint(alice, 1e30);
        stocks[0].mint(alice, 1e27);
        vm.startPrank(alice);
        try sv.deposit(1e18 / 2, 0) {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        try sv.deposit(1, 1) {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        try sv.deposit(1e30, 1e27) {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        vm.stopPrank();
        settle(0, 2, 1e36);
        try sv.closeDay() {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        atMember(3);
        uint256 sh = sharesOf(sv, alice);
        vm.startPrank(alice);
        if (sh != 0) sv.withdraw(sh);
        try sv.withdraw(type(uint256).max) {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        vm.stopPrank();
        settle(0, 3, 1);
        try sv.closeDay() {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        try sv.claim(alice) {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
        try sv.navNow() {} catch (bytes memory e) { assertTrue(e.length >= 4 && bytes4(e) != 0x4e487b71); }
    }

    /// An empty vault whose only assets are members' pending stock deposits is worth exactly 0, also when the
    /// stock's value is not a whole number of USDC raw units: the first close prices them (rounding the pending
    /// stock up and the same stock held down used to make it −1 raw unit: Insolvent, every deposit stuck).
    function test_firstCloseOfPendingStockOnly_atAnInexactValue() public {
        atMember(1);
        settleAll(1, 74_457_375_330); // $744.57375330: 1e-8 token is not a whole raw USDC unit
        atMember(2);
        dep(sv, alice, 0, TOK + 7);
        dep(sv, bob, 0, TOK / 100 + 3);
        settle(0, 2, 74_457_375_331);
        sv.closeDay();
        assertGt(sharesOf(sv, alice), 0);
        uint256 booked = sv.member(alice).shares + sharesOf(sv, bob);
        assertLe(booked, sv.totalShares()); // booking rounds down: at most a raw USDC unit's worth of shares stays in
        assertLe(sv.totalShares() - booked, 2e6);
    }

    /// A day whose deposits would get fewer than one share per USDC is refused (never take money for almost
    /// nothing); with the virtual holder that needs about a million times the deposit already in an empty vault.
    function test_aDepositForAlmostNoSharesIsRefused() public {
        opened();
        usdc.mint(admin, 3_000_000 * USD);
        usdc.approve(address(sv), type(uint256).max);
        sv.topUp(2_000_000 * USD); // value nobody owns (the virtual holder's)
        atMember(2);
        dep(sv, alice, USD, 0);
        settle(0, 2, val(100));
        vm.expectRevert(ZeroShares.selector);
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 10_000 * USD, 0);
        settle(0, 3, val(100));
        vm.expectRevert(ZeroShares.selector); // the close is refused as a whole while one of its days would be
        sv.closeDay();
    }
}
