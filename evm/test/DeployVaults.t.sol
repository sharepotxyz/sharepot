// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {DeployVaults} from "../script/DeployVaults.s.sol";
import {SharePotPerp} from "../src/SharePotPerp.sol";
import {MockStock} from "../src/MockStock.sol";
import {StockVault} from "../src/StockVault.sol";
import {StableVault} from "../src/StableVault.sol";

/// The deploy script, run in the local test EVM only (mock stock tokens put at the Base Sepolia addresses): three v2
/// pools with the platform as treasury and the stable vault in their vault list next to their stock vault, the user lead, the
/// turnover setting, and the admin handed over in two steps (each pool and each vault after acceptAdmin).
contract DeployVaultsTest is Test {
    function test_deployScriptWiresPoolsAndVaults() public {
        MockStock m = new MockStock("x", "x", 8);
        address[3] memory toks = [
            0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915,
            0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6,
            0x1E5C148E8953839C5fCa7C28223978ea874049DD
        ];
        for (uint256 i = 0; i < 3; i++) vm.etch(toks[i], address(m).code);
        address keeper = makeAddr("keeper");
        address desk = makeAddr("desk");
        address finalAdmin = makeAddr("admin");
        vm.setEnv("OPERATOR", vm.toString(makeAddr("operator")));
        vm.setEnv("KEEPER", vm.toString(keeper));
        vm.setEnv("DESK", vm.toString(desk));
        vm.setEnv("ADMIN", vm.toString(finalAdmin));
        vm.setEnv("GUARDIAN", vm.toString(makeAddr("guardian")));
        vm.setEnv("TREASURY", vm.toString(makeAddr("platform")));
        DeployVaults s = new DeployVaults();
        vm.recordLogs();
        s.run();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        // find the stable vault from its PoolAdded events
        StableVault st;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == StableVault.PoolAdded.selector) st = StableVault(logs[i].emitter);
        }
        assertEq(st.poolCount(), 3);
        assertEq(st.turnoverBps(), 10_000);
        assertEq(st.pendingAdmin(), finalAdmin);
        assertEq(st.keeper(), keeper);
        assertEq(st.desk(), desk);
        for (uint256 i = 0; i < 3; i++) {
            StableVault.PoolInfo memory pi = st.poolAt(i);
            SharePotPerp pool = pi.perp;
            assertEq(address(pool.token()), toks[i]);
            assertEq(pool.VERSION(), 3);
            assertEq(pool.treasury(), makeAddr("platform")); // the fees are the platform's; the vaults are fee-free as listed vaults
            assertEq(pool.userLeadSecs(), 1_200);
            assertEq(pool.pendingAdmin(), finalAdmin);
            vm.prank(finalAdmin);
            pool.acceptAdmin();
            assertEq(pool.admin(), finalAdmin);
            assertEq(pool.guardian(), makeAddr("guardian"));
            assertEq(pi.tier, pool.hedgeTier());
            address[] memory vs = pool.vaults();
            assertEq(vs.length, 2);
            assertEq(vs[0], address(st));
            StockVault sv = StockVault(vs[1]);
            assertEq(address(sv.perp()), address(pool));
            assertEq(sv.tier(), 0);
            assertEq(sv.pendingAdmin(), finalAdmin);
            assertEq(sv.turnoverBps(), 2_500);
            vm.prank(finalAdmin);
            sv.acceptAdmin();
            assertEq(sv.admin(), finalAdmin);
        }
        vm.prank(finalAdmin);
        st.acceptAdmin();
        assertEq(st.admin(), finalAdmin);
    }
}
