// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;
import {VVerifier,VBase,VQuery} from "./VVerifier.sol";

// Same staged NOID proof verification as FeeReserve. Only the final stage differs:
// the relayer fee is paid first, then the payout is tried and cannot revert the stage.
contract FeeReserveV2 {
    // Gas given to the recipient for an ETH payout (plus the 2300 call stipend). A Safe proxy
    // receiving ETH costs about 10k (cold singleton SLOAD, DELEGATECALL, SafeReceived event);
    // ERC-1967/4337 wallets and EIP-7702 delegates are similar. 100k leaves room for a few
    // more cold reads, and is the most gas a hostile recipient can burn of the relayer's gas.
    uint256 public constant ETH_PAYOUT_GAS=100_000;
    // Base USDC transfer (proxy delegatecall, pause/blacklist checks, two balances) is about
    // 40-60k. USDC is fixed at construction and is not attacker code, so the cap is generous
    // to survive a costlier future USDC implementation.
    uint256 public constant USDC_PAYOUT_GAS=300_000;
    // Gas the CALL itself takes before the callee runs: cold account 2600, value 9000, new
    // account 25000; plus the few opcodes between the check and the CALL.
    uint256 public constant CALL_OVERHEAD_GAS=50_000;

    bytes32 public immutable authority;
    bytes32 public immutable parameters;
    VVerifier public immutable verifier;
    address public immutable usdc;
    uint256 public nonce;

    struct Payment {address asset; address payable recipient; uint256 amount; uint256 expiry; address payable relayer; uint256 feeWei;}
    struct Stage {uint256 next; bytes32 cacheKeccak; bytes32 cacheSha;}
    mapping(bytes32 => mapping(bytes32 => Stage)) private stages;
    bool private paying;
    event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount);
    event PayoutFailed(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount);
    event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount);

    constructor(bytes32 commitment,bytes32 parameterId,VVerifier checker,address token) {
        require(address(checker).code.length!=0 && token.code.length!=0,"configuration");
        authority=commitment; parameters=parameterId; verifier=checker; usdc=token;
    }
    receive() external payable {}
    function enabled(address asset) external view returns(bool){return asset==usdc;}
    function digests(Payment calldata p) public view returns(bytes32 request,bytes32 context) {
        bytes memory message=abi.encode("NOID-Reserve/v4/withdraw/EVM/fee",block.chainid,address(this),parameters,nonce,
            p.asset,p.recipient,p.amount,p.expiry,p.relayer,p.feeWei);
        return (sha256(message),keccak256(message));
    }
    function authorize(Payment calldata p,VBase calldata base,VQuery[] calldata queries,bytes calldata cache) external {
        require(!paying && msg.sender==p.relayer && p.relayer!=address(this),"relayer");
        require(block.number<=p.expiry && p.amount>0 && p.recipient!=address(0) && p.recipient!=address(this),"payment");
        require(p.asset==address(0)||p.asset==usdc,"asset");
        require(verifier.commitment(base)==authority,"authority");
        (bytes32 request,bytes32 context)=digests(p);
        bytes memory bound=abi.encode(request,context,base);
        bytes32 id=sha256(bound); bytes32 second=keccak256(bound);
        Stage storage stage=stages[id][second];
        if(stage.next==0){
            require(queries.length==0 && cache.length==0,"initialize first");
            bytes memory prepared=abi.encode(verifier.prepareCache(base,request,context));
            stage.cacheKeccak=keccak256(prepared); stage.cacheSha=sha256(prepared); stage.next=1;
            return;
        }
        uint256 next=stage.next+queries.length;
        require(queries.length>0 && next<=65,"range");
        require(stage.cacheKeccak==keccak256(cache) && stage.cacheSha==sha256(cache),"cache");
        require(verifier.checkQueries(base,stage.next-1,queries,abi.decode(cache,(VVerifier.QueryCache))),"queries");
        if(next<65){stage.next=next;return;}
        // Funds the vault itself is short of revert the whole tx: no fee, stage and nonce unchanged,
        // so the same proof can finish once the vault is topped up. Only recipient-side failures
        // reach PayoutFailed below. USDC is the fixed constructor address, so a plain view call is used.
        require(p.asset==address(0) ? address(this).balance>=p.amount+p.feeWei
            : address(this).balance>=p.feeWei && IUSDC(usdc).balanceOf(address(this))>=p.amount,"balance");
        delete stages[id][second];uint256 consumed=nonce++;
        paying=true;
        if(p.feeWei!=0)sendETH(p.relayer,p.feeWei);
        bool paid=p.asset==address(0) ? tryETH(p.recipient,p.amount) : tryUSDC(p.recipient,p.amount);
        paying=false;
        // ponytail: a failed payout leaves the funds in the vault with no claim record; the owner
        // withdraws again with a new proof (new nonce). Add owed accounting only if retries must be free.
        if(paid) emit Withdrawn(consumed,p.asset,p.recipient,p.amount);
        else emit PayoutFailed(consumed,p.asset,p.recipient,p.amount);
        emit RelayFeePaid(consumed,p.relayer,p.feeWei);
    }
    function sendETH(address payable target,uint256 value) private {
        (bool paid,)=target.call{value:value}("");require(paid,"ETH transfer");
    }
    // The relayer picks the gas limit: without this check it could starve the payout on purpose
    // and still collect the fee. 63/64 rule: the callee only gets the full cap if gasleft covers cap*64/63.
    function requireGasFor(uint256 cap) private view {
        require(gasleft()>=cap+cap/63+CALL_OVERHEAD_GAS,"gas");
    }
    // Returns false instead of reverting. Returndata is never copied (out size 0), so a returndata bomb costs nothing.
    function tryETH(address target,uint256 value) private returns(bool ok) {
        requireGasFor(ETH_PAYOUT_GAS);
        uint256 cap=ETH_PAYOUT_GAS;
        assembly ("memory-safe") { ok:=call(cap,target,value,0,0,0,0) }
    }
    // transfer(target,value); success = call ok AND (no returndata OR exactly 32+ bytes whose first word is 1).
    // Only the first 32 bytes of returndata are copied.
    function tryUSDC(address target,uint256 value) private returns(bool ok) {
        requireGasFor(USDC_PAYOUT_GAS);
        uint256 cap=USDC_PAYOUT_GAS;
        address token=usdc;
        bytes memory data=abi.encodeCall(IUSDC.transfer,(target,value));
        assembly ("memory-safe") {
            ok:=call(cap,token,0,add(data,0x20),mload(data),0,0x20)
            let size:=returndatasize()
            ok:=and(ok,or(iszero(size),and(gt(size,0x1f),eq(mload(0),1))))
        }
    }
}
interface IUSDC {function transfer(address to,uint256 value) external returns(bool); function balanceOf(address owner) external view returns(uint256);}
contract FeeReserveV2Factory {
    VVerifier public immutable verifier;
    bytes32 public immutable parameters;
    address public immutable usdc;
    constructor(VVerifier checker,bytes32 parameterId,address token) {
        require(address(checker).code.length!=0&&token.code.length!=0,"configuration");
        verifier=checker;parameters=parameterId;usdc=token;
    }
    function addressOf(bytes32 owner,uint256 index) public view returns(address){
        bytes32 salt=keccak256(abi.encode(owner,index,parameters));
        bytes32 init=keccak256(abi.encodePacked(type(FeeReserveV2).creationCode,abi.encode(owner,parameters,verifier,usdc)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff),address(this),salt,init)))));
    }
    function create(bytes32 owner,uint256 index) external returns(FeeReserveV2){
        return new FeeReserveV2{salt:keccak256(abi.encode(owner,index,parameters))}(owner,parameters,verifier,usdc);
    }
}
