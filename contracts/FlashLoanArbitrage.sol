// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title FlashLoanArbitrage
/// @notice Atomic DEX arbitrage funded by an Aave V3 simple flash loan or a Balancer V2 Vault
///         flash loan, over a closed cycle of two or more swap legs.
///
/// Flow (all inside one transaction):
///   1. Require the flash-loan callback to originate from this contract's own execute call
///      (in-flight flag + expected asset/amount/params hash).
///   2. Borrow `amount` of `asset` from the selected flash-loan provider (no collateral needed).
///   3. Walk the cycle leg by leg: leg 1 swaps `asset` -> token1, leg 2 swaps token1 -> token2,
///      and so on, each on its own Uniswap V2 style router or Uniswap V3 SwapRouter02
///      `exactInputSingle` with an explicit fee tier. Only the tokens actually received by a leg
///      are spent by the next one.
///   4. The final leg swaps the last intermediate token -> `asset`, closing the cycle. Any
///      pre-existing token balance stays untouched (each leg measures its own balance delta).
///   5. Require each swap leg to deliver a non-zero amount and at least its `amountOutMin`.
///   6. Require the contract to hold at least `amount + premium + minProfit` on top of its
///      pre-loan balance. If not, the whole transaction reverts (swaps and loan included).
///   7. Repay the provider (`amount + premium`), then after the flash loan returns, forward the
///      remaining profit to `owner` in the same transaction.
///
/// The cycle must be closed (`legs[0].tokenIn == asset`, `legs[last].tokenOut == asset`, and each
/// leg handing its output to the next) and must not touch `asset` in between, so the borrowed
/// principal is spent exactly once and the final balance delta is pure profit.
///
/// Aave repayment uses an allowance pulled by the pool after `executeOperation` returns.
/// Balancer repayment requires transferring `amount + fee` back to the Vault inside
/// `receiveFlashLoan`; the fee is read from the Vault's ProtocolFeesCollector at runtime.
/// Every router used by either entry point must first be whitelisted by the owner.

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IPoolAddressesProvider {
    function getPool() external view returns (address);
}

interface IAavePool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

interface IFlashLoanSimpleReceiver {
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool);

    function ADDRESSES_PROVIDER() external view returns (IPoolAddressesProvider);
    function POOL() external view returns (address);
}

interface IBalancerVault {
    function flashLoan(
        address recipient,
        address[] calldata tokens,
        uint256[] calldata amounts,
        bytes calldata userData
    ) external;

    function getProtocolFeesCollector() external view returns (address);
}

interface IProtocolFeesCollector {
    function getFlashLoanFeePercentage() external view returns (uint256);
}

interface IUniswapV2Router02 {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/// @dev Uniswap V3 SwapRouter02 (the 7-field `exactInputSingle` without a deadline).
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

contract FlashLoanArbitrage is IFlashLoanSimpleReceiver {
    /// @notice Parameters for one legacy V2-only arbitrage cycle. ABI-encoded into the callback.
    /// @param routerBuy      Whitelisted V2 router used for the first swap (asset -> mid).
    /// @param routerSell     Whitelisted V2 router used for the second swap (mid -> asset).
    /// @param pathBuy        Swap path on routerBuy; must start with `asset` and end with `mid`.
    /// @param pathSell       Swap path on routerSell; must start with `mid` and end with `asset`.
    /// @param minProfit      Minimum profit in `asset` units required for the tx to succeed.
    /// @param deadline       Unix timestamp after which the swaps revert.
    struct ArbParams {
        address routerBuy;
        address routerSell;
        address[] pathBuy;
        address[] pathSell;
        uint256 minProfit;
        uint256 deadline;
    }

    /// @notice One swap leg. V2 legs are direct two-token swaps on an approved V2 router;
    ///         V3 legs call SwapRouter02 `exactInputSingle` with the configured fee tier.
    /// @param kind           SWAP_KIND_V2 (0) or SWAP_KIND_V3 (1).
    /// @param router         Owner-whitelisted router address.
    /// @param tokenIn        Token sold by this leg (non-zero).
    /// @param tokenOut       Token bought by this leg (non-zero, different from tokenIn).
    /// @param fee            V3 fee tier in hundredths of a bip (must be 0 for V2, >0 for V3).
    /// @param amountOutMin   Minimum output enforced by the router and re-checked on balances.
    struct SwapLeg {
        uint8 kind;
        address router;
        address tokenIn;
        address tokenOut;
        uint24 fee;
        uint256 amountOutMin;
    }

    /// @notice Parameters for a general V2/V3 arbitrage cycle of `legs.length` swap legs.
    ///         ABI-encoded into the callback.
    /// @param legs       Ordered swap legs forming a closed cycle: `legs[0].tokenIn` must be the
    ///                   borrowed asset, every `legs[i].tokenOut` must equal `legs[i+1].tokenIn`,
    ///                   `legs[last].tokenOut` must be the borrowed asset again, and no earlier leg
    ///                   may end on the borrowed asset. Length must be 2..MAX_LEGS.
    /// @param minProfit  Minimum profit in `asset` units required for the tx to succeed.
    /// @param deadline   Unix timestamp after which the swaps revert.
    struct AdvancedArbParams {
        SwapLeg[] legs;
        uint256 minProfit;
        uint256 deadline;
    }

    uint8 public constant SWAP_KIND_V2 = 0;
    uint8 public constant SWAP_KIND_V3 = 1;

    /// @notice Longest cycle the executor will run. Bounds calldata size and gas for a single tx
    ///         while still covering any realistic multi-DEX route.
    uint256 public constant MAX_LEGS = 8;

    /// @notice Canonical Balancer V2 Vault address (same on Ethereum, BSC, Polygon, Arbitrum, Sepolia).
    ///         Verified on-chain: Vault code, getProtocolFeesCollector(), collector.vault() == Vault.
    address public constant BALANCER_VAULT = 0xBA12222222228d8Ba445958a75a0704d566BF2C8;

    uint8 private constant MODE_NONE = 0;
    uint8 private constant MODE_LEGACY = 1;
    uint8 private constant MODE_ADVANCED = 2;
    uint8 private constant MODE_BALANCER_LEGACY = 3;
    uint8 private constant MODE_BALANCER_ADVANCED = 4;

    uint256 private constant FEE_ONE = 1e18; // Balancer FixedPoint.ONE (100%)
    uint256 private constant MAX_FLASH_FEE = 1e16; // Vault-enforced 1% flash-loan fee cap

    IPoolAddressesProvider public immutable ADDRESSES_PROVIDER;
    address public immutable override POOL;
    address public immutable owner;

    /// @notice Routers the owner has approved for swapping. Unlisted routers are rejected.
    mapping(address => bool) public isRouterAllowed;

    uint256 private _locked = 1;
    uint256 private _lastProfit;
    uint256 private _lastPremium;
    uint256 private _balanceBefore;
    bool private _inFlight;
    bool private _callbackRan;
    uint8 private _callbackMode;
    bytes32 private _expectedParamsHash;

    event ArbExecuted(address indexed asset, uint256 amount, uint256 premium, uint256 profit);
    event RouterAllowed(address indexed router, bool allowed);
    event Swept(address indexed token, uint256 amount);

    error NotOwner();
    error NotPool();
    error NotVault();
    error NotInitiator();
    error NotInFlight();
    error CallbackNotExecuted();
    error Reentrancy();
    error BadParams();
    error RouterNotAllowed(address router);
    error InsufficientOutput(uint256 received, uint256 minimum);
    error NotProfitable(uint256 profit, uint256 minProfit);
    error FeeMismatch(uint256 provided, uint256 expected);
    error TokenCallFailed();
    error NativeTransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    /// @param poolAddressesProvider Verified Aave V3 PoolAddressesProvider (its getPool() becomes POOL).
    /// @param initialRouters Routers the deployer (owner) whitelists immediately; each must be a contract.
    constructor(address poolAddressesProvider, address[] memory initialRouters) {
        require(poolAddressesProvider != address(0), "zero provider");
        require(poolAddressesProvider.code.length > 0, "provider not a contract");
        ADDRESSES_PROVIDER = IPoolAddressesProvider(poolAddressesProvider);
        address pool = IPoolAddressesProvider(poolAddressesProvider).getPool();
        require(pool != address(0) && pool.code.length > 0, "bad pool");
        POOL = pool;
        owner = msg.sender;
        for (uint256 i = 0; i < initialRouters.length; ++i) {
            address router = initialRouters[i];
            if (router == address(0) || router.code.length == 0) revert BadParams();
            isRouterAllowed[router] = true;
            emit RouterAllowed(router, true);
        }
    }

    receive() external payable {}

    /// @notice Allows or revokes a router for every swap entry point. Only callable by the owner.
    /// @dev Enabling requires a contract address so an EOA or zero address can never be whitelisted.
    function setRouterAllowed(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert BadParams();
        if (allowed && router.code.length == 0) revert BadParams();
        isRouterAllowed[router] = allowed;
        emit RouterAllowed(router, allowed);
    }

    /// @notice Runs one legacy V2-only arbitrage funded by an Aave V3 flash loan.
    /// @return profit Realised profit in `asset` units (already forwarded to owner).
    function executeArbitrage(
        address asset,
        uint256 amount,
        ArbParams calldata p
    ) external onlyOwner nonReentrant returns (uint256 profit) {
        _validateLegacy(asset, amount, p);
        _startAaveLegacy(asset, amount, p);
        return _finishExecution(asset, amount);
    }

    /// @notice Runs one V2/V3 arbitrage cycle funded by an Aave V3 flash loan.
    /// @return profit Realised profit in `asset` units (already forwarded to owner).
    function executeArbitrageAdvanced(
        address asset,
        uint256 amount,
        AdvancedArbParams calldata p
    ) external onlyOwner nonReentrant returns (uint256 profit) {
        _validateAdvanced(asset, amount, p);
        _startAaveAdvanced(asset, amount, p);
        return _finishExecution(asset, amount);
    }

    /// @notice Runs one legacy V2-only arbitrage funded by a Balancer V2 Vault flash loan.
    /// @return profit Realised profit in `asset` units (already forwarded to owner).
    function executeArbitrageBalancer(
        address asset,
        uint256 amount,
        ArbParams calldata p
    ) external onlyOwner nonReentrant returns (uint256 profit) {
        _validateLegacy(asset, amount, p);
        _startBalancerLegacy(asset, amount, p);
        return _finishExecution(asset, amount);
    }

    /// @notice Runs one V2/V3 arbitrage cycle funded by a Balancer V2 Vault flash loan.
    /// @return profit Realised profit in `asset` units (already forwarded to owner).
    function executeArbitrageAdvancedBalancer(
        address asset,
        uint256 amount,
        AdvancedArbParams calldata p
    ) external onlyOwner nonReentrant returns (uint256 profit) {
        _validateAdvanced(asset, amount, p);
        _startBalancerAdvanced(asset, amount, p);
        return _finishExecution(asset, amount);
    }

    /// @inheritdoc IFlashLoanSimpleReceiver
    /// @dev Called by the Aave pool after the borrowed `amount` has been sent to this contract.
    ///      Must approve the pool for `amount + premium` before returning true.
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external override returns (bool) {
        if (msg.sender != POOL) revert NotPool();
        if (initiator != address(this)) revert NotInitiator();
        if (!_inFlight) revert NotInFlight();
        if (_callbackRan) revert Reentrancy();
        if (keccak256(abi.encode(asset, amount, params)) != _expectedParamsHash) revert BadParams();
        _callbackRan = true;

        if (_callbackMode == MODE_LEGACY) {
            _runLegacy(asset, amount, params);
            ArbParams memory p = abi.decode(params, (ArbParams));
            _settleAave(asset, amount, premium, p.minProfit);
        } else if (_callbackMode == MODE_ADVANCED) {
            _runAdvanced(amount, params);
            AdvancedArbParams memory p = abi.decode(params, (AdvancedArbParams));
            _settleAave(asset, amount, premium, p.minProfit);
        } else {
            revert BadParams();
        }
        return true;
    }

    /// @notice Balancer V2 Vault flash-loan callback.
    /// @dev Only callable by the canonical Balancer Vault during an owner-initiated call, with the
    ///      same asset/amount/params hash guard as the Aave callback. The fee is recomputed from
    ///      the Vault's ProtocolFeesCollector at runtime and must match the Vault-supplied fee.
    function receiveFlashLoan(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external {
        if (msg.sender != BALANCER_VAULT) revert NotVault();
        if (!_inFlight) revert NotInFlight();
        if (_callbackRan) revert Reentrancy();
        if (tokens.length != 1 || amounts.length != 1 || feeAmounts.length != 1) revert BadParams();
        address asset = tokens[0];
        if (asset == address(0) || amounts[0] == 0) revert BadParams();
        if (keccak256(abi.encode(asset, amounts[0], userData)) != _expectedParamsHash) revert BadParams();
        _callbackRan = true;

        (uint256 expectedFee, ) = _balancerFee(amounts[0]);
        if (feeAmounts[0] != expectedFee) revert FeeMismatch(feeAmounts[0], expectedFee);

        if (_callbackMode == MODE_BALANCER_LEGACY) {
            _runLegacy(asset, amounts[0], userData);
            ArbParams memory p = abi.decode(userData, (ArbParams));
            _settleBalancer(asset, amounts[0], expectedFee, p.minProfit);
        } else if (_callbackMode == MODE_BALANCER_ADVANCED) {
            _runAdvanced(amounts[0], userData);
            AdvancedArbParams memory p = abi.decode(userData, (AdvancedArbParams));
            _settleBalancer(asset, amounts[0], expectedFee, p.minProfit);
        } else {
            revert BadParams();
        }
    }

    /// @notice Recovers any ERC20 balance left in the contract (normally zero).
    function sweep(address token) external onlyOwner nonReentrant {
        if (token == address(0)) revert BadParams();
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) {
            _safeTransfer(token, owner, bal);
            emit Swept(token, bal);
        }
    }

    /// @notice Recovers any native currency balance left in the contract.
    function sweepNative() external onlyOwner nonReentrant {
        uint256 bal = address(this).balance;
        if (bal > 0) {
            (bool ok, ) = owner.call{value: bal}("");
            if (!ok) revert NativeTransferFailed();
            emit Swept(address(0), bal);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Validation / flash-loan initiation
    // ---------------------------------------------------------------------------------------------

    function _validateLegacy(address asset, uint256 amount, ArbParams calldata p) private view {
        if (asset == address(0) || amount == 0) revert BadParams();
        if (p.routerBuy == address(0) || p.routerSell == address(0)) revert BadParams();
        if (p.routerBuy == p.routerSell) revert BadParams();
        if (p.deadline < block.timestamp) revert BadParams();

        uint256 buyLen = p.pathBuy.length;
        uint256 sellLen = p.pathSell.length;
        if (buyLen < 2 || sellLen < 2) revert BadParams();
        if (p.pathBuy[0] != asset) revert BadParams();
        if (p.pathSell[sellLen - 1] != asset) revert BadParams();

        address mid = p.pathBuy[buyLen - 1];
        if (mid == asset || mid != p.pathSell[0]) revert BadParams();

        for (uint256 i = 0; i < buyLen; ++i) {
            if (p.pathBuy[i] == address(0)) revert BadParams();
        }
        for (uint256 i = 0; i < sellLen; ++i) {
            if (p.pathSell[i] == address(0)) revert BadParams();
        }

        if (!isRouterAllowed[p.routerBuy]) revert RouterNotAllowed(p.routerBuy);
        if (!isRouterAllowed[p.routerSell]) revert RouterNotAllowed(p.routerSell);
    }

    function _validateAdvanced(address asset, uint256 amount, AdvancedArbParams calldata p) private view {
        if (asset == address(0) || amount == 0) revert BadParams();
        if (p.deadline < block.timestamp) revert BadParams();

        uint256 len = p.legs.length;
        if (len < 2 || len > MAX_LEGS) revert BadParams();

        for (uint256 i = 0; i < len; ++i) {
            _validateSwapLeg(p.legs[i]);
        }

        if (p.legs[0].tokenIn != asset) revert BadParams();
        if (p.legs[len - 1].tokenOut != asset) revert BadParams();

        for (uint256 i = 0; i + 1 < len; ++i) {
            // Each leg must hand its output to the next one, otherwise the cycle is not closed.
            if (p.legs[i].tokenOut != p.legs[i + 1].tokenIn) revert BadParams();
            // No intermediate leg may land back on the borrowed asset: that would re-spend the
            // flash-loan principal mid-cycle and corrupt the closing balance check.
            if (p.legs[i].tokenOut == asset) revert BadParams();
        }
    }

    /// @dev Validates one swap leg: non-zero endpoints, valid kind/fee, whitelisted router.
    function _validateSwapLeg(SwapLeg calldata leg) private view {
        if (leg.router == address(0) || leg.tokenIn == address(0) || leg.tokenOut == address(0)) revert BadParams();
        if (leg.tokenIn == leg.tokenOut) revert BadParams();
        if (leg.kind == SWAP_KIND_V2) {
            if (leg.fee != 0) revert BadParams();
        } else if (leg.kind == SWAP_KIND_V3) {
            // Uniswap V3 fees are in millionths (100 = 0.01%, 10000 = 1%). Limit to whole-bps
            // tiers so the off-chain fee model (fee / 100 bps) is exact.
            if (leg.fee == 0 || leg.fee >= 1_000_000 || leg.fee % 100 != 0) revert BadParams();
        } else {
            revert BadParams();
        }
        if (!isRouterAllowed[leg.router]) revert RouterNotAllowed(leg.router);
    }

    function _arm(uint256 balanceBefore, bytes32 paramsHash, uint8 mode) private {
        _balanceBefore = balanceBefore;
        _lastProfit = 0;
        _lastPremium = 0;
        _callbackRan = false;
        _expectedParamsHash = paramsHash;
        _callbackMode = mode;
        _inFlight = true;
    }

    function _startAaveLegacy(address asset, uint256 amount, ArbParams calldata p) private {
        bytes memory encoded = abi.encode(p);
        _arm(
            IERC20(asset).balanceOf(address(this)),
            keccak256(abi.encode(asset, amount, encoded)),
            MODE_LEGACY
        );
        IAavePool(POOL).flashLoanSimple(address(this), asset, amount, encoded, 0);
    }

    function _startAaveAdvanced(address asset, uint256 amount, AdvancedArbParams calldata p) private {
        bytes memory encoded = abi.encode(p);
        _arm(
            IERC20(asset).balanceOf(address(this)),
            keccak256(abi.encode(asset, amount, encoded)),
            MODE_ADVANCED
        );
        IAavePool(POOL).flashLoanSimple(address(this), asset, amount, encoded, 0);
    }

    function _startBalancerLegacy(address asset, uint256 amount, ArbParams calldata p) private {
        bytes memory encoded = abi.encode(p);
        address[] memory tokens = new address[](1);
        tokens[0] = asset;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = amount;
        _arm(
            IERC20(asset).balanceOf(address(this)),
            keccak256(abi.encode(asset, amount, encoded)),
            MODE_BALANCER_LEGACY
        );
        IBalancerVault(BALANCER_VAULT).flashLoan(address(this), tokens, amounts, encoded);
    }

    function _startBalancerAdvanced(address asset, uint256 amount, AdvancedArbParams calldata p) private {
        bytes memory encoded = abi.encode(p);
        address[] memory tokens = new address[](1);
        tokens[0] = asset;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = amount;
        _arm(
            IERC20(asset).balanceOf(address(this)),
            keccak256(abi.encode(asset, amount, encoded)),
            MODE_BALANCER_ADVANCED
        );
        IBalancerVault(BALANCER_VAULT).flashLoan(address(this), tokens, amounts, encoded);
    }

    /// @dev After the flash loan returns, clear the guard state and forward realised profit to the
    ///      owner. Pre-existing balances remain in the contract and are recoverable via sweep.
    function _finishExecution(address asset, uint256 amount) private returns (uint256 profit) {
        if (!_callbackRan) revert CallbackNotExecuted();
        profit = _lastProfit;
        uint256 premium = _lastPremium;
        _inFlight = false;
        _callbackRan = false;
        _callbackMode = MODE_NONE;
        _expectedParamsHash = bytes32(0);
        _lastProfit = 0;
        _lastPremium = 0;

        // The flash-loan principal + premium has been repaid by now (Aave pulled its allowance,
        // Balancer was paid back inside receiveFlashLoan). Forward only trading profit.
        if (profit > 0) {
            _safeTransfer(asset, owner, profit);
        }
        emit ArbExecuted(asset, amount, premium, profit);
        return profit;
    }

    // ---------------------------------------------------------------------------------------------
    // Swap execution
    // ---------------------------------------------------------------------------------------------

    /// @dev Runs both V2 swap legs for the legacy `ArbParams` path.
    function _runLegacy(address asset, uint256 amount, bytes calldata params) private {
        ArbParams memory p = abi.decode(params, (ArbParams));
        address mid = p.pathBuy[p.pathBuy.length - 1];

        // Record any intermediate-token balance already held so leg 2 never spends it.
        uint256 midBefore = IERC20(mid).balanceOf(address(this));

        // Leg 1: asset -> mid on routerBuy.
        _forceApprove(asset, p.routerBuy, amount);
        IUniswapV2Router02(p.routerBuy).swapExactTokensForTokens(
            amount,
            0,
            p.pathBuy,
            address(this),
            p.deadline
        );

        // Leg 2: mid -> asset on routerSell. Swap only what leg 1 actually delivered;
        // if the balance did not increase (zero output or an unexpected reduction), revert safely.
        uint256 midAfter = IERC20(mid).balanceOf(address(this));
        if (midAfter <= midBefore) revert BadParams();
        uint256 midReceived = midAfter - midBefore;
        _forceApprove(mid, p.routerSell, midReceived);
        IUniswapV2Router02(p.routerSell).swapExactTokensForTokens(
            midReceived,
            0,
            p.pathSell,
            address(this),
            p.deadline
        );
    }

    /// @dev Runs every swap leg of the `AdvancedArbParams` cycle, threading each leg's realised
    ///      output into the next leg's input so only freshly received tokens are ever spent.
    function _runAdvanced(uint256 amount, bytes calldata params) private {
        AdvancedArbParams memory p = abi.decode(params, (AdvancedArbParams));
        uint256 current = amount;
        for (uint256 i = 0; i < p.legs.length; ++i) {
            current = _executeSwapLeg(p.legs[i], current, p.deadline);
        }
    }

    /// @dev Executes one swap leg and returns only the tokens actually received by this contract.
    ///      The router's own `amountOutMin` is enforced by the router call and re-checked here on
    ///      the balance delta so a misbehaving router cannot silently return less.
    function _executeSwapLeg(
        SwapLeg memory leg,
        uint256 amountIn,
        uint256 deadline
    ) private returns (uint256 received) {
        if (amountIn == 0) revert BadParams();
        uint256 outBefore = IERC20(leg.tokenOut).balanceOf(address(this));
        _forceApprove(leg.tokenIn, leg.router, amountIn);

        if (leg.kind == SWAP_KIND_V2) {
            address[] memory path = new address[](2);
            path[0] = leg.tokenIn;
            path[1] = leg.tokenOut;
            IUniswapV2Router02(leg.router).swapExactTokensForTokens(
                amountIn,
                leg.amountOutMin,
                path,
                address(this),
                deadline
            );
        } else {
            ISwapRouter02(leg.router).exactInputSingle(
                ISwapRouter02.ExactInputSingleParams({
                    tokenIn: leg.tokenIn,
                    tokenOut: leg.tokenOut,
                    fee: leg.fee,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: leg.amountOutMin,
                    sqrtPriceLimitX96: 0
                })
            );
        }

        uint256 outAfter = IERC20(leg.tokenOut).balanceOf(address(this));
        if (outAfter <= outBefore) revert BadParams();
        received = outAfter - outBefore;
        if (received < leg.amountOutMin) revert InsufficientOutput(received, leg.amountOutMin);
    }

    // ---------------------------------------------------------------------------------------------
    // Settlement
    // ---------------------------------------------------------------------------------------------

    /// @dev Checks the profit floor against the pre-loan balance and approves Aave repayment.
    function _settleAave(address asset, uint256 amount, uint256 premium, uint256 minProfit) private {
        uint256 owed = amount + premium;
        uint256 balance = IERC20(asset).balanceOf(address(this));
        _checkProfit(balance, owed, minProfit);
        _lastProfit = balance - (_balanceBefore + owed);
        _lastPremium = premium;

        // Let the pool pull `owed` via transferFrom after this callback returns. Profit forwarding
        // happens in the execute function once repayment has completed.
        _forceApprove(asset, POOL, owed);
    }

    /// @dev Checks the profit floor and returns principal + fee to the Balancer Vault directly
    ///      inside the callback (the Vault verifies its balance increased by at least the fee).
    function _settleBalancer(address asset, uint256 amount, uint256 fee, uint256 minProfit) private {
        uint256 owed = amount + fee;
        uint256 balance = IERC20(asset).balanceOf(address(this));
        _checkProfit(balance, owed, minProfit);
        _lastProfit = balance - (_balanceBefore + owed);
        _lastPremium = fee;

        _safeTransfer(asset, BALANCER_VAULT, owed);
    }

    function _checkProfit(uint256 balance, uint256 owed, uint256 minProfit) private view {
        uint256 floor = _balanceBefore + owed;
        if (balance < floor + minProfit) {
            uint256 actual = balance > floor ? balance - floor : 0;
            revert NotProfitable(actual, minProfit);
        }
    }

    /// @dev Computes the Balancer flash-loan fee from the live ProtocolFeesCollector percentage
    ///      using FixedPoint.mulUp semantics (same rounding as the Vault).
    function _balancerFee(uint256 amount) private view returns (uint256 fee, uint256 percentage) {
        address collector = IBalancerVault(BALANCER_VAULT).getProtocolFeesCollector();
        if (collector == address(0) || collector.code.length == 0) revert BadParams();
        percentage = IProtocolFeesCollector(collector).getFlashLoanFeePercentage();
        if (percentage > MAX_FLASH_FEE) revert BadParams();
        if (amount == 0 || percentage == 0) return (0, percentage);
        fee = (amount * percentage + FEE_ONE - 1) / FEE_ONE;
    }

    /// @dev Approves `spender` for `amount`, resetting to zero first so tokens like
    ///      USDT (which reject a non-zero -> non-zero approval) keep working.
    function _forceApprove(address token, address spender, uint256 amount) private {
        _callToken(token, abi.encodeWithSelector(IERC20.approve.selector, spender, 0));
        _callToken(token, abi.encodeWithSelector(IERC20.approve.selector, spender, amount));
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        _callToken(token, abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
    }

    function _callToken(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok) revert TokenCallFailed();
        if (ret.length > 0 && !abi.decode(ret, (bool))) revert TokenCallFailed();
    }
}
