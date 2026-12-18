// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * Minimal mock contracts used ONLY by the local EVM test-suite (test/contract.test.js).
 * They mimic: ERC20 (standard + USDT-style), Aave V3 PoolAddressesProvider, Aave V3 Pool
 * flashLoanSimple, and a Uniswap V2 style router with constant-product reserves.
 */

interface IFlashLoanSimpleReceiverMock {
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool);
}

library TokenCall {
    /// @dev Calls an ERC20 function tolerating missing return data (USDT-style tokens).
    function callToken(address token, bytes memory data) internal returns (bool) {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok) return false;
        if (ret.length > 0 && !abi.decode(ret, (bool))) return false;
        return true;
    }
}

contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory n, string memory s, uint8 d) {
        name = n;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        _spendAllowance(from, msg.sender, amount);
        _transfer(from, to, amount);
        return true;
    }

    function _spendAllowance(address from, address spender, uint256 amount) internal {
        uint256 allowed = allowance[from][spender];
        require(allowed >= amount, "ERC20: allowance");
        if (allowed != type(uint256).max) allowance[from][spender] = allowed - amount;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "ERC20: balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @dev USDT-style token: approve/transfer/transferFrom return nothing, and approve rejects
///      changing a non-zero allowance to another non-zero value.
contract MockUSDTLike {
    string public name = "Tether USD";
    string public symbol = "USDT";
    uint8 public decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "USDT: reset allowance to 0 first");
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
    }

    function transfer(address to, uint256 amount) external {
        _transfer(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "USDT: allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        _transfer(from, to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "USDT: balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

contract MockAddressesProvider {
    address public pool;

    function setPool(address pool_) external {
        pool = pool_;
    }

    function getPool() external view returns (address) {
        return pool;
    }
}

contract MockAavePool {
    using TokenCall for address;

    uint256 public constant FLASHLOAN_PREMIUM_TOTAL = 5;
    uint256 public premiumBps = 5;
    bool public tamperParams;

    function setPremiumBps(uint256 bps) external {
        premiumBps = bps;
    }

    function setTamperParams(bool value) external {
        tamperParams = value;
    }

    /// @dev Test-only helper: calls the receiver callback as if this pool initiated it with
    ///      initiator = address(this), bypassing flashLoanSimple, to exercise the in-flight guard.
    function rawExecuteOperation(
        address receiver,
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external {
        require(
            IFlashLoanSimpleReceiverMock(receiver).executeOperation(asset, amount, premium, initiator, params),
            "Pool: raw callback failed"
        );
    }

    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16
    ) external {
        require(receiverAddress != address(0), "Pool: zero receiver");
        uint256 premium = (amount * premiumBps + 9999) / 10000;
        require(asset.callToken(abi.encodeWithSignature("transfer(address,uint256)", receiverAddress, amount)), "Pool: transfer");
        bytes memory callbackParams = params;
        if (tamperParams && callbackParams.length > 0) {
            callbackParams[callbackParams.length - 1] = bytes1(uint8(callbackParams[callbackParams.length - 1]) ^ 1);
        }
        require(
            IFlashLoanSimpleReceiverMock(receiverAddress).executeOperation(asset, amount, premium, msg.sender, callbackParams),
            "Pool: callback failed"
        );
        require(
            asset.callToken(
                abi.encodeWithSignature("transferFrom(address,address,uint256)", receiverAddress, address(this), amount + premium)
            ),
            "Pool: repayment failed"
        );
    }
}

/// @dev Uniswap V2 style router with its own constant-product reserves (single-hop paths).
contract MockRouter {
    using TokenCall for address;

    uint256 public feeBps;
    mapping(address => uint256) public reserveOf;

    constructor(uint256 feeBps_) {
        feeBps = feeBps_;
    }

    function setReserve(address token, uint256 amount) external {
        reserveOf[token] = amount;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts) {
        require(path.length == 2, "Router: INVALID_PATH");
        uint256 reserveIn = reserveOf[path[0]];
        uint256 reserveOut = reserveOf[path[1]];
        require(reserveIn > 0 && reserveOut > 0, "Router: NO_LIQUIDITY");
        uint256 amountInWithFee = amountIn * (10000 - feeBps);
        uint256 amountOut = (amountInWithFee * reserveOut) / (reserveIn * 10000 + amountInWithFee);
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountOut;
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts) {
        require(block.timestamp <= deadline, "Router: EXPIRED");
        require(path.length == 2, "Router: INVALID_PATH");
        address tokenIn = path[0];
        address tokenOut = path[1];
        uint256 reserveIn = reserveOf[tokenIn];
        uint256 reserveOut = reserveOf[tokenOut];
        require(reserveIn > 0 && reserveOut > 0, "Router: NO_LIQUIDITY");

        require(
            tokenIn.callToken(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amountIn)),
            "Router: transferFrom failed"
        );
        uint256 amountInWithFee = amountIn * (10000 - feeBps);
        uint256 amountOut = (amountInWithFee * reserveOut) / (reserveIn * 10000 + amountInWithFee);
        require(amountOut >= amountOutMin, "Router: INSUFFICIENT_OUTPUT_AMOUNT");
        require(amountOut < reserveOut, "Router: INSUFFICIENT_LIQUIDITY");

        reserveOf[tokenIn] = reserveIn + amountIn;
        reserveOf[tokenOut] = reserveOut - amountOut;
        require(tokenOut.callToken(abi.encodeWithSignature("transfer(address,uint256)", to, amountOut)), "Router: transfer failed");

        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountOut;
    }
}

/// @dev Uniswap V3 SwapRouter02 style mock. Reserves are held per fee tier and per token, with
///      the V3 fee expressed in millionths (fee / 100 = fee in bps). The selector matches
///      SwapRouter02's 7-field exactInputSingle.
contract MockV3Router {
    using TokenCall for address;

    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    uint256 public constant FEE_DENOMINATOR = 1000000;

    mapping(uint24 => mapping(address => uint256)) public reserveOf;
    bool public skipMinOutCheck;

    function setReserve(address token, uint24 fee, uint256 amount) external {
        reserveOf[fee][token] = amount;
    }

    function setSkipMinOutCheck(bool value) external {
        skipMinOutCheck = value;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn, uint24 fee) public view returns (uint256) {
        uint256 reserveIn = reserveOf[fee][tokenIn];
        uint256 reserveOut = reserveOf[fee][tokenOut];
        if (amountIn == 0 || reserveIn == 0 || reserveOut == 0) return 0;
        if (uint256(fee) % 100 != 0 || uint256(fee) >= FEE_DENOMINATOR) return 0;
        uint256 feeBps = uint256(fee) / 100;
        uint256 amountInWithFee = amountIn * (10000 - feeBps);
        return (amountInWithFee * reserveOut) / (reserveIn * 10000 + amountInWithFee);
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external returns (uint256 amountOut) {
        require(params.recipient != address(0), "V3: zero recipient");
        require(params.amountIn > 0, "V3: zero amount");
        require(params.sqrtPriceLimitX96 == 0, "V3: price limit unsupported");
        uint256 reserveIn = reserveOf[params.fee][params.tokenIn];
        uint256 reserveOut = reserveOf[params.fee][params.tokenOut];
        require(reserveIn > 0 && reserveOut > 0, "V3: NO_LIQUIDITY");

        require(
            params.tokenIn.callToken(
                abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), params.amountIn)
            ),
            "V3: transferFrom failed"
        );
        amountOut = quote(params.tokenIn, params.tokenOut, params.amountIn, params.fee);
        if (!skipMinOutCheck) require(amountOut >= params.amountOutMinimum, "V3: INSUFFICIENT_OUTPUT_AMOUNT");
        require(amountOut < reserveOut, "V3: INSUFFICIENT_LIQUIDITY");

        reserveOf[params.fee][params.tokenIn] = reserveIn + params.amountIn;
        reserveOf[params.fee][params.tokenOut] = reserveOut - amountOut;
        require(
            params.tokenOut.callToken(abi.encodeWithSignature("transfer(address,uint256)", params.recipient, amountOut)),
            "V3: transfer failed"
        );
    }
}

/// @dev Minimal QuoterV2-compatible mock (non-view is fine via eth_call) backed by MockV3Router.
contract MockQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    MockV3Router public immutable router;

    constructor(address router_) {
        router = MockV3Router(router_);
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams calldata params) external view returns (uint256 amountOut, uint160, uint32, uint256) {
        amountOut = router.quote(params.tokenIn, params.tokenOut, params.amountIn, params.fee);
    }
}

// ---------------------------------------------------------------------------------------------
// Step 4: Balancer V2 Vault + ProtocolFeesCollector mocks
// ---------------------------------------------------------------------------------------------

interface IProtocolFeesCollectorMock {
    function getFlashLoanFeePercentage() external view returns (uint256);
}

interface IBalancerFlashLoanRecipientMock {
    function receiveFlashLoan(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external;
}

interface IERC20BalanceMock {
    function balanceOf(address account) external view returns (uint256);
}

/// @dev Minimal Balancer V2 ProtocolFeesCollector. `vault` is the address the collector belongs
///      to (the canonical Vault address when deployed for the contract test via hardhat_setCode).
contract MockProtocolFeesCollector {
    address public immutable vault;
    uint256 public flashLoanFeePercentage;

    constructor(address vault_, uint256 fee_) {
        vault = vault_;
        flashLoanFeePercentage = fee_;
    }

    function setFlashLoanFeePercentage(uint256 fee_) external {
        flashLoanFeePercentage = fee_;
    }

    function getFlashLoanFeePercentage() external view returns (uint256) {
        return flashLoanFeePercentage;
    }
}

/// @dev Minimal Balancer V2 Vault flash-loan flow:
///       1. compute fee with FixedPoint.mulUp semantics from the live collector percentage,
///       2. transfer `amounts[0]` to the recipient and call receiveFlashLoan,
///       3. require the Vault balance grew by at least the fee after the callback.
///      All configuration is immutable so its runtime code can be installed at the canonical
///      Vault address with hardhat_setCode while preserving behavior.
///      behavior: 0 = normal, 1 = report fee + 1 wei, 2 = tamper userData before callback,
///                3 = invoke the callback a second time after it returns,
///                4 = transfer the loan out and return without ever calling back.
contract MockBalancerVault {
    using TokenCall for address;

    uint256 private constant FEE_ONE = 1e18;

    address public immutable collector;
    uint8 public immutable behavior;

    event FlashLoan(address indexed recipient, address indexed token, uint256 amount, uint256 feeAmount);

    constructor(address collector_, uint8 behavior_) {
        collector = collector_;
        behavior = behavior_;
    }

    function getProtocolFeesCollector() external view returns (address) {
        return collector;
    }

    function _actualFee(uint256 amount) private view returns (uint256) {
        uint256 percentage = IProtocolFeesCollectorMock(collector).getFlashLoanFeePercentage();
        if (percentage == 0) return 0;
        return (amount * percentage + FEE_ONE - 1) / FEE_ONE;
    }

    function _transferOut(address token, address to, uint256 amount) private {
        require(
            token.callToken(abi.encodeWithSignature("transfer(address,uint256)", to, amount)),
            "Vault: transfer out failed"
        );
    }

    function _callbackData(bytes calldata userData) private view returns (bytes memory data) {
        data = userData;
        if (behavior == 2 && data.length > 0) {
            data[data.length - 1] = bytes1(uint8(data[data.length - 1]) ^ 1);
        }
    }

    function _callRecipient(
        address recipient,
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] memory feeAmounts,
        bytes memory data
    ) private {
        IBalancerFlashLoanRecipientMock(recipient).receiveFlashLoan(tokens, amounts, feeAmounts, data);
    }

    function flashLoan(
        address recipient,
        address[] calldata tokens,
        uint256[] calldata amounts,
        bytes calldata userData
    ) external {
        require(tokens.length == 1 && amounts.length == 1, "Vault: expected one token");
        require(tokens[0] != address(0) && amounts[0] > 0, "Vault: bad token/amount");

        uint256 fee = _actualFee(amounts[0]);
        uint256[] memory feeAmounts = new uint256[](1);
        feeAmounts[0] = fee + (behavior == 1 ? 1 : 0);
        uint256 balanceBefore = IERC20BalanceMock(tokens[0]).balanceOf(address(this));
        _transferOut(tokens[0], recipient, amounts[0]);

        if (behavior != 4) {
            bytes memory data = _callbackData(userData);
            _callRecipient(recipient, tokens, amounts, feeAmounts, data);
            if (behavior == 3) {
                _callRecipient(recipient, tokens, amounts, feeAmounts, data);
            }
            require(
                IERC20BalanceMock(tokens[0]).balanceOf(address(this)) >= balanceBefore + fee,
                "Vault: loan not repaid"
            );
        }
        emit FlashLoan(recipient, tokens[0], amounts[0], fee);
    }

    /// @dev Test helper: invoke a recipient's callback with msg.sender == this Vault, without a
    ///      real loan. Used to exercise the callback guards directly.
    function rawReceive(
        address recipient,
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external {
        IBalancerFlashLoanRecipientMock(recipient).receiveFlashLoan(tokens, amounts, feeAmounts, userData);
    }
}
