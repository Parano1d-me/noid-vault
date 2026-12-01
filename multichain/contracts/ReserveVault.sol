// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;
import {VVerifier,VBase,VQuery} from "./VVerifier.sol";
import {IERC20,SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

// Staged verification follows the pinned MIT-licensed Parano1dX native vault.
contract ReserveVault {
    using SafeERC20 for IERC20;

    bytes32 public immutable authority;
    bytes32 public immutable parameters;
    VVerifier public immutable verifier;
    uint256 public nonce;
    mapping(address => bool) public enabled;
    struct Stage { uint256 next; bytes32 cacheKeccak; bytes32 cacheSha; }
    mapping(bytes32 => mapping(bytes32 => Stage)) public stages;

    event Withdrawn(uint256 indexed withdrawalNonce, address indexed asset, address indexed recipient, uint256 amount);
    constructor(bytes32 ownerCommitment, bytes32 parameterId, VVerifier checker, address[] memory tokens) {
        authority = ownerCommitment;
        parameters = parameterId;
        verifier = checker;
        for (uint256 i; i < tokens.length; ++i) {
            require(tokens[i].code.length != 0 && !enabled[tokens[i]], "token");
            enabled[tokens[i]] = true;
        }
    }
    receive() external payable {}

    struct Payment { address asset; address payable recipient; uint256 amount; uint256 expiry; }

    function digests(Payment calldata p) public view returns (bytes32 request, bytes32 context) {
        bytes memory message = abi.encode("NOID-Reserve/v2/withdraw/EVM", block.chainid, address(this),
            parameters, nonce, p.asset, p.recipient, p.amount, p.expiry);
        return (sha256(message), keccak256(message));
    }

    function authorize(Payment calldata p, VBase calldata base, VQuery[] calldata queries, bytes calldata cache) external {
        require(block.number <= p.expiry && p.amount > 0 && p.recipient != address(0) && p.recipient != address(this), "payment");
        require(p.asset == address(0) || enabled[p.asset], "asset");
        require(verifier.commitment(base) == authority, "authority");
        (bytes32 request, bytes32 context) = digests(p);
        bytes memory message = abi.encode(request, context, base);
        bytes32 job = sha256(message);
        bytes32 second = keccak256(message);
        Stage storage stage = stages[job][second];
        if (stage.next == 0) {
            require(queries.length == 0 && cache.length == 0, "initialize first");
            bytes memory prepared = abi.encode(verifier.prepareCache(base, request, context));
            stage.cacheKeccak = keccak256(prepared);
            stage.cacheSha = sha256(prepared);
            stage.next = 1;
            return;
        }
        uint256 next = stage.next + queries.length;
        require(queries.length > 0 && next <= 65, "range");
        require(keccak256(cache) == stage.cacheKeccak && sha256(cache) == stage.cacheSha, "cache");
        require(verifier.checkQueries(base, stage.next - 1, queries, abi.decode(cache,(VVerifier.QueryCache))), "queries");
        if (next < 65) {
            stage.next = next;
            return;
        }
        delete stages[job][second];
        uint256 consumed = nonce++;
        if (p.asset == address(0)) {
            (bool sent,) = p.recipient.call{value:p.amount}("");
            require(sent, "native payout");
        } else {
            IERC20(p.asset).safeTransfer(p.recipient, p.amount);
        }
        emit Withdrawn(consumed, p.asset, p.recipient, p.amount);
    }
}

contract ReserveFactory {
    VVerifier public immutable verifier;
    bytes32 public immutable parameters;
    address[] private tokens;
    constructor(VVerifier checker, bytes32 parameterId, address[] memory accepted) {
        verifier = checker;
        parameters = parameterId;
        tokens = accepted;
    }
    function addressOf(bytes32 authority, uint256 index) public view returns(address) {
        bytes32 salt = keccak256(abi.encode(authority,index,parameters));
        bytes32 init = keccak256(abi.encodePacked(type(ReserveVault).creationCode, abi.encode(authority,parameters,verifier,tokens)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff),address(this),salt,init)))));
    }
    function create(bytes32 authority, uint256 index) external returns(ReserveVault) {
        bytes32 salt = keccak256(abi.encode(authority,index,parameters));
        return new ReserveVault{salt:salt}(authority,parameters,verifier,tokens);
    }
}
