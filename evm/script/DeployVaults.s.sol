// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import {SharePotPerp} from "../src/SharePotPerp.sol";
import {MockStock} from "../src/MockStock.sol";
import {StockVault} from "../src/StockVault.sol";
import {StableVault} from "../src/StableVault.sol";
import {IERC20V} from "../src/VaultBase.sol";

/// Base Sepolia: three NEW SharePot Perp pools (version 2: user lead + vault list) on the existing mock stock tokens,
/// one StockVault per pool, ONE StableVault for all three (listed in every pool: fee-free; the pools' treasury is
/// TREASURY, the platform's fee account), roles and the user lead
/// (evm/VAULT-SPEC.md "Deployment"). The old pools are not touched (the site shows them as retired). NOT RUN here.
///
///   forge script script/DeployVaults.s.sol --rpc-url https://sepolia.base.org --broadcast --keystore <file> --password-file <file> --sender <deployer>
///   (never a private key on a command line: every local user can read it; deploy/base-vault.md step 2 makes the keystore)
///
/// Environment:
///   OPERATOR, KEEPER, DESK   addresses (required; KEEPER ≠ DESK: two keys, two hosts)
///   GUARDIAN                 the pools' reject-only checker (required: it is also the one who may reject a close for
///                            the vaults, `rejectClose`)
///   ADMIN                    final admin of pools and vaults (required). Every pool and every vault only proposes it
///                            (two steps): ADMIN must call acceptAdmin() on each pool and each vault
///   USDC                     the USDC token; if unset a mock USDC is deployed (6 decimals, anyone may mint
///                            MOCK_USDC_MINT_CAP a call, default 1,000,000)
///   TOKENS                   the stock tokens, space-separated (default: the Base Sepolia NVDAc, TSLAc, METAc mocks
///                            the current pools use, from server/evm/chains.json)
///   VALUE_SCALE              the pools' value fixed point (default 1e8: server/evm/perp.mjs SCALE)
///   FEE_BPS, FUNDING_BPS     default 10, 10 (as DeployPerp)
///   DISPUTE_WINDOW_SECS      default 21600
///   USER_LEAD_SECS           default 1200 (20 minutes)
///   STABLE_TURNOVER_BPS      default 10000 (the stable vault switches its whole hedge in one gap; the stock vaults
///                            keep the default 2500)
///   CAP_USD                  each vault's deposit cap in USDC raw units (default 0 = none)
contract DeployVaults is Script {
    address constant NVDAC = 0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915;
    address constant TSLAC = 0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6;
    address constant METAC = 0x1E5C148E8953839C5fCa7C28223978ea874049DD;

    struct Cfg {
        address me;
        address operator;
        address guardian;
        address keeper;
        address desk;
        address admin;
        uint256 scale;
        uint16 fee;
        uint16 funding;
        uint64 window;
        uint64 lead;
        uint256 cap;
        address treasury;
    }

    function run() external {
        Cfg memory c = Cfg({
            me: address(0),
            operator: vm.envAddress("OPERATOR"),
            guardian: vm.envAddress("GUARDIAN"),
            keeper: vm.envAddress("KEEPER"),
            desk: vm.envAddress("DESK"),
            admin: vm.envAddress("ADMIN"),
            scale: vm.envOr("VALUE_SCALE", uint256(1e8)),
            fee: uint16(vm.envOr("FEE_BPS", uint256(10))),
            funding: uint16(vm.envOr("FUNDING_BPS", uint256(10))),
            window: uint64(vm.envOr("DISPUTE_WINDOW_SECS", uint256(21_600))),
            lead: uint64(vm.envOr("USER_LEAD_SECS", uint256(1_200))),
            cap: vm.envOr("CAP_USD", uint256(0)),
            treasury: vm.envAddress("TREASURY")
        });
        require(c.keeper != c.desk, "KEEPER and DESK must be two keys");
        address[] memory tokens = _tokens();

        vm.startBroadcast();
        (, c.me,) = vm.readCallers(); // the broadcaster
        address usdc = vm.envOr("USDC", address(0));
        if (usdc == address(0)) {
            MockStock m = new MockStock("USD Coin (SharePot testnet mock)", "USDC", 6);
            m.setMintCap(vm.envOr("MOCK_USDC_MINT_CAP", uint256(1_000_000)) * 1e6);
            usdc = address(m);
            console.log("MockUSDC", usdc);
        }
        // the broadcaster administers everything while it wires it up, then hands over to ADMIN
        StableVault stable = new StableVault(IERC20V(usdc), c.me, c.keeper, c.desk);
        console.log("StableVault", address(stable));
        stable.configure(8, vm.envOr("STABLE_TURNOVER_BPS", uint256(10_000)));
        if (c.cap != 0) stable.configure(5, c.cap);
        for (uint256 i = 0; i < tokens.length; i++) {
            (SharePotPerp pool, StockVault sv) = _pool(c, tokens[i], usdc, address(stable));
            stable.addPool(pool, c.scale);
            if (c.admin != c.me) {
                pool.transferAdmin(c.admin);
                sv.configure(2, uint256(uint160(c.admin)));
            }
        }
        if (c.admin != c.me) stable.configure(2, uint256(uint160(c.admin)));
        vm.stopBroadcast();
    }

    /// A version 3 pool (long 2x, hedge, short 1x, short 2x; treasury = TREASURY, the platform), the user lead, the vault
    /// list [stable vault, stock vault] (the stock vault's address is computed first: it checks the pool lists it) and
    /// the stock vault.
    function _pool(Cfg memory c, address token, address usdc, address stable) internal returns (SharePotPerp pool, StockVault sv) {
        uint8[] memory cs = new uint8[](4);
        bool[] memory longs = new bool[](4);
        cs[0] = 1;
        longs[0] = true;
        cs[1] = 1;
        cs[2] = 2;
        cs[3] = 3;
        pool = new SharePotPerp(token, c.me, c.operator, c.guardian, c.treasury, c.fee, c.funding, c.window, cs, longs, 1);
        pool.setUserLead(c.lead);
        address[] memory vs = new address[](2);
        vs[0] = stable;
        vs[1] = vm.computeCreateAddress(c.me, vm.getNonce(c.me) + 1); // after this setVaults transaction
        pool.setVaults(vs);
        sv = new StockVault(pool, IERC20V(usdc), 0, c.scale, c.me, c.keeper, c.desk);
        require(address(sv) == vs[1], "stock vault address");
        if (c.cap != 0) sv.configure(5, c.cap);
        console.log("token", token);
        console.log("  SharePotPerp v2", address(pool));
        console.log("  StockVault", address(sv));
    }

    function _tokens() internal view returns (address[] memory t) {
        string memory s = vm.envOr("TOKENS", string(""));
        if (bytes(s).length == 0) {
            t = new address[](3);
            t[0] = NVDAC;
            t[1] = TSLAC;
            t[2] = METAC;
            return t;
        }
        string[] memory parts = vm.split(s, " ");
        t = new address[](parts.length);
        for (uint256 i = 0; i < parts.length; i++) t[i] = vm.parseAddress(parts[i]);
    }
}
