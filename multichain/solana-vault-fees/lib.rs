// SPDX-License-Identifier: Apache-2.0
// Based on Parano1dX at 11b17282d2. The v2 payout and transcript add SPL assets.
mod payment;
use parano1dx_vault_auth::{parameter_id,sha256,keccak256,stream};
use solana_program::{
    account_info::{AccountInfo,next_account_info},entrypoint,entrypoint::ProgramResult,
    program::{invoke,invoke_signed},program_error::ProgramError,pubkey::Pubkey,
    rent::Rent,sysvar::Sysvar,clock::Clock,system_instruction,system_program,
};
#[cfg(target_os="solana")]
mod allocator {
    use core::{alloc::{GlobalAlloc,Layout},ptr::NonNull};
    use talc::{Talc,ErrOnOom,Span};
    pub struct Allocator;
    unsafe fn heap()->&'static mut Talc<ErrOnOom> {
        let marker=0x300000000 as *mut u64;let pointer=0x300000200 as *mut Talc<ErrOnOom>;
        unsafe {
            if marker.read()==0 {
                assert!(core::mem::size_of::<Talc<ErrOnOom>>()<=3584);
                pointer.write(Talc::new(ErrOnOom));
                (*pointer).claim(Span::from_base_size(0x300001000 as *mut u8,258_048)).unwrap();marker.write(1);
            }&mut *pointer
        }
    }
    unsafe impl GlobalAlloc for Allocator {
        unsafe fn alloc(&self,l:Layout)->*mut u8 {unsafe{heap().malloc(l)}.map_or(core::ptr::null_mut(),|x|x.as_ptr())}
        unsafe fn dealloc(&self,p:*mut u8,l:Layout) {if let Some(p)=NonNull::new(p){unsafe{heap().free(p,l)}}}
    }
    #[global_allocator]
    static HEAP:Allocator=Allocator;
}
entrypoint!(process_instruction);
const CAP:&[u8]=include_bytes!("../../results/preprocessed-cap.bin");
const VAULT_LEN:usize=80;
const HEADER:usize=256;
const WORK:usize=HEADER+stream::CACHE_BYTES;
const JOB_LEN:usize=WORK+stream::BASE_BYTES;
const VAULT_SEED:&[u8]=b"Parano1dX-vault";
const VAULT_MAGIC:&[u8;8]=b"BANKv001";
const JOB_MAGIC:&[u8;8]=b"STRMv001";
fn error(code:u32)->ProgramError {ProgramError::Custom(code)}
fn require(ok:bool,code:u32)->ProgramResult {if ok {Ok(())}else{Err(error(code))}}
fn u64_at(d:&[u8],i:usize)->Result<u64,ProgramError>{Ok(u64::from_le_bytes(d.get(i..i+8).ok_or(error(100))?.try_into().unwrap()))}
fn u32_at(d:&[u8],i:usize)->Result<usize,ProgramError>{Ok(u32::from_le_bytes(d.get(i..i+4).ok_or(error(100))?.try_into().unwrap()) as usize)}
fn put32(d:&mut [u8],i:usize,v:usize)->ProgramResult {
    let value=u32::try_from(v).map_err(|_|error(100))?;
    d[i..i+4].copy_from_slice(&value.to_le_bytes());Ok(())
}
pub fn process_instruction(pid:&Pubkey,accounts:&[AccountInfo],data:&[u8])->ProgramResult {
    let (&op,args)=data.split_first().ok_or(error(100))?;
    match op {
        0=>initialize_vault(pid,accounts,args),1=>initialize_job(pid,accounts,args),
        2=>consume(pid,accounts,args,false),5=>close_job(pid,accounts,args),
        6=>consume(pid,accounts,args,true),_=>Err(error(101)),
    }
}
fn initialize_vault(pid:&Pubkey,accounts:&[AccountInfo],args:&[u8])->ProgramResult {
    require(args.len()==32,110)?;let mut iter=accounts.iter();
    let payer=next_account_info(&mut iter)?;let vault=next_account_info(&mut iter)?;let system=next_account_info(&mut iter)?;
    require(payer.is_signer&&payer.is_writable&&vault.is_writable,111)?;require(system.key==&system_program::id(),112)?;
    let c:[u8;32]=args.try_into().unwrap();let (expected,bump)=Pubkey::find_program_address(&[VAULT_SEED,&c],pid);
    require(vault.key==&expected&&vault.owner==&system_program::id()&&vault.data_is_empty(),113)?;
    let rent=Rent::get()?.minimum_balance(VAULT_LEN);
    if vault.lamports()<rent {invoke(&system_instruction::transfer(payer.key,vault.key,rent-vault.lamports()),&[payer.clone(),vault.clone(),system.clone()])?;}
    let bump=[bump];let seeds:&[&[u8]]=&[VAULT_SEED,&c,&bump];
    invoke_signed(&system_instruction::allocate(vault.key,VAULT_LEN as u64),&[vault.clone(),system.clone()],&[seeds])?;
    invoke_signed(&system_instruction::assign(vault.key,pid),&[vault.clone(),system.clone()],&[seeds])?;
    let mut d=vault.try_borrow_mut_data()?;d[..8].copy_from_slice(VAULT_MAGIC);d[8..40].copy_from_slice(&c);
    d[40..48].copy_from_slice(&0u64.to_le_bytes());d[48..80].copy_from_slice(&parameter_id(CAP));Ok(())
}
fn initialize_job(pid:&Pubkey,accounts:&[AccountInfo],args:&[u8])->ProgramResult {
    require(args.len()==128,120)?;
    let mut iter=accounts.iter();
    let job=next_account_info(&mut iter)?;let uploader=next_account_info(&mut iter)?;
    require(job.owner==pid&&job.is_writable&&job.is_signer&&uploader.is_signer,121)?;
    let mut d=job.try_borrow_mut_data()?;
    require(d.len()==JOB_LEN && d.iter().all(|&x|x==0),123)?;
    d[..8].copy_from_slice(JOB_MAGIC);
    d[17..49].copy_from_slice(&args[..32]);
    d[49..81].copy_from_slice(uploader.key.as_ref());
    d[81..113].copy_from_slice(&args[32..64]);
    d[134..166].copy_from_slice(&args[64..96]);
    d[166..198].copy_from_slice(&args[96..128]);
    Ok(())
}
// Persistent header fields: phase 8, total input bytes 9, query index 113,
// bitmap bytes received 198, literal cursor 202, bitmap 206..218.
fn consume(pid:&Pubkey,accounts:&[AccountInfo],args:&[u8],with_fee:bool)->ProgramResult {
    let prefix=if with_fee {36} else {28};
    require(args.len()>prefix && args.len()<=prefix+3600,150)?;
    let mut iter=accounts.iter();
    let vault=next_account_info(&mut iter)?;let recipient=next_account_info(&mut iter)?;
    let job=next_account_info(&mut iter)?;let uploader=next_account_info(&mut iter)?;
    require(vault.owner==pid&&job.owner==pid&&vault.is_writable&&recipient.is_writable&&job.is_writable,151)?;
    require(uploader.is_signer && vault.key!=recipient.key && vault.key!=job.key &&
            recipient.key!=job.key && uploader.key!=job.key,152)?;
    let nonce=u64_at(args,0)?;let amount=u64_at(args,8)?;let expires=u64_at(args,16)?;
    // The uploader advances network costs. Its reimbursement is authorized by
    // the same proof as the payment and is only paid after all 64 queries pass.
    let fee=if with_fee {
        let value=u64_at(args,28)?;
        require(value>0 && uploader.is_writable && uploader.key!=vault.key,185)?;
        Some(value)
    } else {None};
    let vd=vault.try_borrow_data()?;
    require(vd.len()==VAULT_LEN&&&vd[..8]==VAULT_MAGIC&&u64_at(&vd,40)?==nonce,154)?;
    require(vd[48..80]==parameter_id(CAP),155)?;
    let commitment:[u8;32]=vd[8..40].try_into().unwrap();
    let (expected,bump)=Pubkey::find_program_address(&[VAULT_SEED,&commitment],pid);
    require(vault.key==&expected,156)?;drop(vd);
    require(Clock::get()?.slot<=expires&&amount>0,157)?;
    let extras=iter.as_slice();
    let mint=match extras {
        []=>None,
        [mint,_,_,_] if payment::accepted(mint.key)=>Some(mint.key),
        _=>return Err(error(158)),
    };
    let mut message=payment::message(pid,vault.key,recipient.key,mint,nonce,amount,expires,parameter_id(CAP));
    if let Some(value)=fee {
        message.extend_from_slice(b"/relay-fee/v1");
        message.extend_from_slice(uploader.key.as_ref());
        message.extend_from_slice(&value.to_le_bytes());
    }
    let mut d=job.try_borrow_mut_data()?;
    require(d.len()==JOB_LEN&&&d[..8]==JOB_MAGIC&&d[8]<2,180)?;
    require(d[49..81]==uploader.key.to_bytes() &&
            d[81..113]==sha256(&message)&&d[166..198]==keccak256(&message),163)?;
    let offset=u32_at(args,24)?;
    require(offset==u32_at(&d,9)?,164)?;
    let input=&args[prefix..];
    let mut at=0;
    let mut cache:Option<stream::QueryCache>=None;
    if d[8]==0 {
        require(offset<stream::BASE_BYTES,164)?;
        let count=input.len().min(stream::BASE_BYTES-offset);
        d[WORK+offset..WORK+offset+count].copy_from_slice(&input[..count]);at+=count;
        if offset+count==stream::BASE_BYTES {
            let base=&d[WORK..];
            require(sha256(base)==d[17..49]&&keccak256(base)==d[134..166],165)?;
            let prepared=stream::prepare_deferred(base,sha256(&message),keccak256(&message),commitment)
                .map_err(|e|error(400+e.0))?;
            d[HEADER..WORK].copy_from_slice(&prepared.encode());
            cache=Some(prepared);d[8]=1;d[WORK..].fill(0);
        }
    }
    while at<input.len() {
        let position=u32_at(&d,113)?;
        require(d[8]==1&&position<64,181)?;
        let header_received=u32_at(&d,198)?;
        require(header_received<=stream::DELTA_HEADER_BYTES,181)?;
        if header_received<stream::DELTA_HEADER_BYTES {
            let count=(stream::DELTA_HEADER_BYTES-header_received).min(input.len()-at);
            d[206+header_received..206+header_received+count].copy_from_slice(&input[at..at+count]);
            at+=count;put32(&mut d,198,header_received+count)?;
            if header_received+count<stream::DELTA_HEADER_BYTES {break;}
            if cache.is_none() {cache=Some(stream::QueryCache::read(&d[HEADER..WORK]).map_err(|e|error(400+e.0))?);}
            let bitmap=d[206..218].to_vec();
            stream::begin_delta(cache.as_ref().unwrap(),position,&mut d[WORK..WORK+stream::QUERY_BYTES],&bitmap)
                .map_err(|e|error(400+e.0))?;
        }
        let bitmap=d[206..218].to_vec();
        let cursor=u32_at(&d,202)?;
        let total=stream::delta_literal_bytes(&bitmap);
        require(cursor<=total,182)?;
        let count=(total-cursor).min(input.len()-at);
        stream::write_delta(&mut d[WORK..WORK+stream::QUERY_BYTES],&bitmap,cursor,&input[at..at+count])
            .map_err(|e|error(400+e.0))?;
        at+=count;put32(&mut d,202,cursor+count)?;
        if cursor+count<total {break;}
        if cache.is_none() {cache=Some(stream::QueryCache::read(&d[HEADER..WORK]).map_err(|e|error(400+e.0))?);}
        stream::finish_query(cache.as_mut().unwrap(),position,&d[WORK..WORK+stream::QUERY_BYTES])
            .map_err(|e|error(400+e.0))?;
        put32(&mut d,113,position+1)?;put32(&mut d,198,0)?;put32(&mut d,202,0)?;
        d[206..218].fill(0);
        if position+1==64 {require(at==input.len(),183)?;d[8]=2;}
    }
    if let Some(c)=cache {d[HEADER..WORK].copy_from_slice(&c.encode());}
    put32(&mut d,9,offset.checked_add(input.len()).ok_or(error(184))?)?;
    let complete=d[8]==2;drop(d);
    if complete {
        let next_nonce=nonce.checked_add(1).ok_or(error(160))?;
        vault.try_borrow_mut_data()?[40..48].copy_from_slice(&next_nonce.to_le_bytes());
        if mint.is_some() {
            payment::pay(vault,recipient,extras,amount,&[VAULT_SEED,&commitment,&[bump]])?;
        } else {pay_sol(vault,recipient,amount)?;}
        // Solana rolls back the complete transaction (including the recipient
        // payment and nonce) if this fee transfer cannot succeed.
        if let Some(value)=fee {pay_sol(vault,uploader,value)?;}
    }
    Ok(())
}
fn pay_sol(vault:&AccountInfo,recipient:&AccountInfo,amount:u64)->ProgramResult {
    let remaining=vault.lamports().checked_sub(amount).ok_or(error(158))?;
    require(remaining>=Rent::get()?.minimum_balance(VAULT_LEN),158)?;
    let recipient_balance=recipient.lamports().checked_add(amount).ok_or(error(159))?;
    **vault.try_borrow_mut_lamports()?=remaining;**recipient.try_borrow_mut_lamports()?=recipient_balance;Ok(())
}
fn close_job(pid:&Pubkey,accounts:&[AccountInfo],args:&[u8])->ProgramResult {
    require(args.is_empty(),170)?;
    let mut iter=accounts.iter();let job=next_account_info(&mut iter)?;let uploader=next_account_info(&mut iter)?;
    require(job.owner==pid&&job.is_writable&&uploader.is_signer&&uploader.is_writable&&job.key!=uploader.key,171)?;
    let d=job.try_borrow_data()?;
    require(d.len()==JOB_LEN&&&d[..8]==JOB_MAGIC&&d[49..81]==uploader.key.to_bytes(),172)?;drop(d);
    let balance=uploader.lamports().checked_add(job.lamports()).ok_or(error(173))?;
    **uploader.try_borrow_mut_lamports()?=balance;**job.try_borrow_mut_lamports()?=0;
    job.resize(0)?;job.assign(&system_program::id());Ok(())
}
