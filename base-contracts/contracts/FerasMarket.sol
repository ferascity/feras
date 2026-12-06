// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title FerasMarket
 * @notice Pari-mutuel prediction market for Feras Stocks Arena on Base.
 *         Mirrors the Solana Anchor `feras_market` program semantics.
 */
contract FerasMarket is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant MAX_FEE_BASIS_POINTS = 1_000; // 10%
    uint256 public constant BASIS_POINTS_DENOMINATOR = 10_000;
    uint8 public constant USDC_DECIMALS = 6;
    uint256 public constant MAX_CLAIM_WINDOW_SECONDS = 180 days;

    enum MarketStatus {
        Open,
        Locked,
        Settled,
        Cancelled,
        Closed
    }

    enum MarketOutcome {
        White,
        Draw,
        Black
    }

    struct Market {
        bytes32 matchIdHash;
        address creator;
        uint64 lockTime;
        MarketStatus status;
        bool hasResult;
        MarketOutcome result;
        uint256[3] poolTotals;
        uint256 totalPool;
        uint256 settledBlock;
        bytes32 transcriptHash;
        uint256 feeAmount;
        uint256 claimedTotal;
        uint64 claimDeadline;
        uint256 remainderSwept;
        bool exists;
    }

    struct Position {
        bytes32 matchIdHash;
        address owner;
        MarketOutcome outcome;
        uint256 amount;
        uint64 clientNonce;
        bool claimed;
        bool refunded;
        bool exists;
    }

    address public authority;
    address public pendingAuthority;
    address public settlementAuthority;
    address public treasury;
    IERC20 public immutable acceptedToken;
    uint16 public immutable feeBasisPoints;
    uint64 public immutable claimWindowSeconds;
    bool public paused;
    uint256 public marketCount;

    mapping(bytes32 => Market) private _markets;
    mapping(bytes32 => Position) private _positions;

    event MarketCreated(bytes32 indexed matchIdHash, uint64 lockTime, address indexed creator);
    event PositionPlaced(
        bytes32 indexed matchIdHash,
        bytes32 indexed positionId,
        address indexed owner,
        MarketOutcome outcome,
        uint256 amount,
        uint64 clientNonce
    );
    event MarketLocked(bytes32 indexed matchIdHash);
    event MarketSettled(
        bytes32 indexed matchIdHash,
        MarketOutcome result,
        bytes32 transcriptHash,
        uint256 feeAmount,
        uint64 claimDeadline
    );
    event MarketCancelled(bytes32 indexed matchIdHash);
    event ClaimPaid(
        bytes32 indexed matchIdHash,
        bytes32 indexed positionId,
        address indexed owner,
        uint256 amount
    );
    event RefundPaid(
        bytes32 indexed matchIdHash,
        bytes32 indexed positionId,
        address indexed owner,
        uint256 amount
    );
    event RemainderSwept(bytes32 indexed matchIdHash, uint256 amount);
    event PauseChanged(bool paused);
    event AuthorityTransferProposed(address indexed currentAuthority, address indexed pendingAuthority);
    event PlatformAuthorityChanged(address indexed previousAuthority, address indexed newAuthority);
    event SettlementAuthorityChanged(address indexed previousAuthority, address indexed newAuthority);
    event TreasuryChanged(address indexed previousTreasury, address indexed newTreasury);

    error Unauthorized();
    error PlatformPaused();
    error FeeTooHigh();
    error InvalidAuthority();
    error InvalidMintDecimals();
    error InvalidClaimWindow();
    error InvalidLockTime();
    error MarketAlreadyExists();
    error MarketNotFound();
    error MarketNotOpen();
    error MarketLockedErr();
    error MarketNotLocked();
    error MarketNotSettled();
    error MarketNotCancelled();
    error MarketCannotCancel();
    error InvalidAmount();
    error PositionAlreadyExists();
    error PositionNotFound();
    error InvalidTranscriptHash();
    error NoWinningPool();
    error ClaimWindowClosed();
    error ClaimWindowOpen();
    error AlreadyClaimed();
    error AlreadyRefunded();
    error PositionDidNotWin();

    modifier onlyAuthority() {
        if (msg.sender != authority) revert Unauthorized();
        _;
    }

    modifier onlySettlementAuthority() {
        if (msg.sender != settlementAuthority) revert Unauthorized();
        _;
    }

    constructor(
        address _settlementAuthority,
        address _treasury,
        address _acceptedToken,
        uint16 _feeBasisPoints,
        uint64 _claimWindowSeconds
    ) {
        if (_feeBasisPoints > MAX_FEE_BASIS_POINTS) revert FeeTooHigh();
        _validateAuthoritySet(msg.sender, _settlementAuthority, _treasury);
        if (IERC20Metadata(_acceptedToken).decimals() != USDC_DECIMALS) revert InvalidMintDecimals();
        if (_claimWindowSeconds == 0 || _claimWindowSeconds > MAX_CLAIM_WINDOW_SECONDS) {
            revert InvalidClaimWindow();
        }

        authority = msg.sender;
        settlementAuthority = _settlementAuthority;
        treasury = _treasury;
        acceptedToken = IERC20(_acceptedToken);
        feeBasisPoints = _feeBasisPoints;
        claimWindowSeconds = _claimWindowSeconds;
    }

    function positionKey(
        bytes32 matchIdHash,
        address owner,
        uint64 clientNonce
    ) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(matchIdHash, owner, clientNonce));
    }

    function getMarket(bytes32 matchIdHash) external view returns (Market memory) {
        if (!_markets[matchIdHash].exists) revert MarketNotFound();
        return _markets[matchIdHash];
    }

    function getPosition(bytes32 positionId) external view returns (Position memory) {
        if (!_positions[positionId].exists) revert PositionNotFound();
        return _positions[positionId];
    }

    function createMarket(bytes32 matchIdHash, uint64 lockTime) external onlyAuthority {
        if (paused) revert PlatformPaused();
        if (lockTime <= block.timestamp) revert InvalidLockTime();
        if (_markets[matchIdHash].exists) revert MarketAlreadyExists();

        Market storage m = _markets[matchIdHash];
        m.matchIdHash = matchIdHash;
        m.creator = msg.sender;
        m.lockTime = lockTime;
        m.status = MarketStatus.Open;
        m.exists = true;

        marketCount += 1;
        emit MarketCreated(matchIdHash, lockTime, msg.sender);
    }

    function placePosition(
        bytes32 matchIdHash,
        MarketOutcome outcome,
        uint256 amount,
        uint64 clientNonce
    ) external nonReentrant returns (bytes32 posId) {
        if (paused) revert PlatformPaused();
        if (amount == 0) revert InvalidAmount();

        Market storage m = _markets[matchIdHash];
        if (!m.exists) revert MarketNotFound();
        if (m.status != MarketStatus.Open) revert MarketNotOpen();
        if (block.timestamp >= m.lockTime) revert MarketLockedErr();

        posId = positionKey(matchIdHash, msg.sender, clientNonce);
        if (_positions[posId].exists) revert PositionAlreadyExists();

        acceptedToken.safeTransferFrom(msg.sender, address(this), amount);

        uint8 idx = uint8(outcome);
        m.poolTotals[idx] += amount;
        m.totalPool += amount;

        _positions[posId] = Position({
            matchIdHash: matchIdHash,
            owner: msg.sender,
            outcome: outcome,
            amount: amount,
            clientNonce: clientNonce,
            claimed: false,
            refunded: false,
            exists: true
        });

        emit PositionPlaced(matchIdHash, posId, msg.sender, outcome, amount, clientNonce);
    }

    function lockMarket(bytes32 matchIdHash) external onlyAuthority {
        Market storage m = _markets[matchIdHash];
        if (!m.exists) revert MarketNotFound();
        if (m.status != MarketStatus.Open) revert MarketNotOpen();

        m.status = MarketStatus.Locked;
        emit MarketLocked(matchIdHash);
    }

    function settleMarket(
        bytes32 matchIdHash,
        MarketOutcome result,
        bytes32 transcriptHash
    ) external onlySettlementAuthority nonReentrant {
        Market storage m = _markets[matchIdHash];
        if (!m.exists) revert MarketNotFound();
        if (m.status != MarketStatus.Locked) revert MarketNotLocked();
        if (transcriptHash == bytes32(0)) revert InvalidTranscriptHash();
        if (m.poolTotals[uint8(result)] == 0) revert NoWinningPool();

        uint256 feeAmount = (m.totalPool * feeBasisPoints) / BASIS_POINTS_DENOMINATOR;
        if (feeAmount > 0) {
            acceptedToken.safeTransfer(treasury, feeAmount);
        }

        m.status = MarketStatus.Settled;
        m.hasResult = true;
        m.result = result;
        m.transcriptHash = transcriptHash;
        m.settledBlock = block.number;
        m.claimDeadline = uint64(block.timestamp) + claimWindowSeconds;
        m.feeAmount = feeAmount;

        emit MarketSettled(matchIdHash, result, transcriptHash, feeAmount, m.claimDeadline);
    }

    function claim(bytes32 positionId) external nonReentrant {
        Position storage p = _positions[positionId];
        if (!p.exists) revert PositionNotFound();
        if (p.owner != msg.sender) revert Unauthorized();
        if (p.claimed) revert AlreadyClaimed();
        if (p.refunded) revert AlreadyRefunded();

        Market storage m = _markets[p.matchIdHash];
        if (m.status != MarketStatus.Settled) revert MarketNotSettled();
        if (block.timestamp > m.claimDeadline) revert ClaimWindowClosed();
        if (!m.hasResult || p.outcome != m.result) revert PositionDidNotWin();

        uint256 netPool = m.totalPool - m.feeAmount;
        uint256 winningPool = m.poolTotals[uint8(m.result)];
        uint256 payout = (p.amount * netPool) / winningPool;

        p.claimed = true;
        m.claimedTotal += payout;

        acceptedToken.safeTransfer(msg.sender, payout);
        emit ClaimPaid(p.matchIdHash, positionId, msg.sender, payout);
    }

    function cancelMarket(bytes32 matchIdHash) external onlyAuthority {
        Market storage m = _markets[matchIdHash];
        if (!m.exists) revert MarketNotFound();
        if (m.status != MarketStatus.Open && m.status != MarketStatus.Locked) {
            revert MarketCannotCancel();
        }

        m.status = MarketStatus.Cancelled;
        emit MarketCancelled(matchIdHash);
    }

    function claimRefund(bytes32 positionId) external nonReentrant {
        Position storage p = _positions[positionId];
        if (!p.exists) revert PositionNotFound();
        if (p.owner != msg.sender) revert Unauthorized();
        if (p.claimed) revert AlreadyClaimed();
        if (p.refunded) revert AlreadyRefunded();

        Market storage m = _markets[p.matchIdHash];
        if (m.status != MarketStatus.Cancelled) revert MarketNotCancelled();

        p.refunded = true;
        acceptedToken.safeTransfer(msg.sender, p.amount);
        emit RefundPaid(p.matchIdHash, positionId, msg.sender, p.amount);
    }

    function sweepRemainder(bytes32 matchIdHash) external onlyAuthority nonReentrant {
        Market storage m = _markets[matchIdHash];
        if (!m.exists) revert MarketNotFound();
        if (m.status != MarketStatus.Settled) revert MarketNotSettled();
        if (block.timestamp <= m.claimDeadline) revert ClaimWindowOpen();

        uint256 netPool = m.totalPool - m.feeAmount;
        uint256 remainder = netPool > m.claimedTotal ? netPool - m.claimedTotal : 0;

        m.status = MarketStatus.Closed;
        m.remainderSwept = remainder;

        if (remainder > 0) {
            acceptedToken.safeTransfer(treasury, remainder);
        }
        emit RemainderSwept(matchIdHash, remainder);
    }

    function setPaused(bool _paused) external onlyAuthority {
        paused = _paused;
        emit PauseChanged(_paused);
    }

    function proposeAuthority(address newAuthority) external onlyAuthority {
        _validateAuthoritySet(newAuthority, settlementAuthority, treasury);
        if (newAuthority == authority) revert InvalidAuthority();
        pendingAuthority = newAuthority;
        emit AuthorityTransferProposed(authority, newAuthority);
    }

    function acceptAuthority() external {
        if (msg.sender != pendingAuthority || pendingAuthority == address(0)) revert Unauthorized();
        address previous = authority;
        authority = pendingAuthority;
        pendingAuthority = address(0);
        emit PlatformAuthorityChanged(previous, authority);
    }

    function updateSettlementAuthority(address newSettlement) external onlyAuthority {
        _validateAuthoritySet(authority, newSettlement, treasury);
        address previous = settlementAuthority;
        settlementAuthority = newSettlement;
        emit SettlementAuthorityChanged(previous, newSettlement);
    }

    function updateTreasury(address newTreasury) external onlyAuthority {
        _validateAuthoritySet(authority, settlementAuthority, newTreasury);
        address previous = treasury;
        treasury = newTreasury;
        emit TreasuryChanged(previous, newTreasury);
    }

    function _validateAuthoritySet(
        address _authority,
        address _settlement,
        address _treasury
    ) internal pure {
        if (_authority == address(0) || _settlement == address(0) || _treasury == address(0)) {
            revert InvalidAuthority();
        }
        if (_authority == _settlement || _authority == _treasury || _settlement == _treasury) {
            revert InvalidAuthority();
        }
    }
}
