// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;
import {VVerifier,VBase,VQuery} from "./VVerifier.sol";
import {IERC20,SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract FeeReserve {
    using SafeERC20 for IERC20;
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
    event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount);

    constructor(bytes32 commitment,bytes32 parameterId,VVerifier checker,address token) {
        require(address(checker).code.length!=0 && token.code.length!=0,"configuration");
        authority=commitment; parameters=parameterId; verifier=checker; usdc=token;
    }
    receive() external payable {}
    function enabled(address asset) external view returns(bool){return asset==usdc;}
    function digests(Payment calldata p) public view returns(bytes32 request,bytes32 context) {
        bytes memory message=abi.encode("NOID-Reserve/v3/withdraw/EVM/fee",block.chainid,address(this),parameters,nonce,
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
        delete stages[id][second];uint256 consumed=nonce++;
        paying=true;
        if(p.asset==address(0)) sendETH(p.recipient,p.amount);
        else IERC20(usdc).safeTransfer(p.recipient,p.amount);
        if(p.feeWei!=0)sendETH(p.relayer,p.feeWei);
        paying=false;
        emit Withdrawn(consumed,p.asset,p.recipient,p.amount);
        emit RelayFeePaid(consumed,p.relayer,p.feeWei);
    }
    function sendETH(address payable target,uint256 value) private {
        (bool paid,)=target.call{value:value}("");require(paid,"ETH transfer");
    }
}
contract FeeReserveFactory {
    VVerifier public immutable verifier;
    bytes32 public immutable parameters;
    address public immutable usdc;
    constructor(VVerifier checker,bytes32 parameterId,address token) {
        require(address(checker).code.length!=0&&token.code.length!=0,"configuration");
        verifier=checker;parameters=parameterId;usdc=token;
    }
    function addressOf(bytes32 owner,uint256 index) public view returns(address){
        bytes32 salt=keccak256(abi.encode(owner,index,parameters));
        bytes32 init=keccak256(abi.encodePacked(type(FeeReserve).creationCode,abi.encode(owner,parameters,verifier,usdc)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff),address(this),salt,init)))));
    }
    function create(bytes32 owner,uint256 index) external returns(FeeReserve){
        return new FeeReserve{salt:keccak256(abi.encode(owner,index,parameters))}(owner,parameters,verifier,usdc);
    }
}
