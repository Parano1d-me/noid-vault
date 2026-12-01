// SPDX-License-Identifier: Apache-2.0
use solana_program::{
    account_info::AccountInfo, program_error::ProgramError, entrypoint::ProgramResult, program::invoke_signed,
    program_pack::Pack, pubkey, pubkey::Pubkey,
};
use spl_token::state::{Account, Mint};

const ASSOCIATED_PROGRAM: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
#[cfg(not(feature = "devnet-assets"))]
const MINTS: [Pubkey; 2] = [
    pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
];
#[cfg(feature = "devnet-assets")]
const MINTS: [Pubkey; 2] = [
    pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
    pubkey!("G5mVuYYVyYHGAHTQMfGgvea7cNZq2DNHdox5aRz7zfHd"),
];
pub fn message(program:&Pubkey,vault:&Pubkey,recipient:&Pubkey,mint:Option<&Pubkey>,nonce:u64,amount:u64,expiry:u64,parameters:[u8;32])->Vec<u8>{
    let mut bytes=b"NOID-Reserve/v2/withdraw/SOL".to_vec();
    bytes.extend(parano1dx_vault_auth::NETWORK);
    bytes.extend(program.to_bytes()); bytes.extend(vault.to_bytes()); bytes.extend(parameters);
    bytes.extend(nonce.to_le_bytes()); bytes.push(u8::from(mint.is_some()));
    bytes.extend(mint.copied().unwrap_or_default().to_bytes()); bytes.extend(recipient.to_bytes());
    bytes.extend(amount.to_le_bytes()); bytes.extend(expiry.to_le_bytes());
    bytes
}
pub fn accepted(mint:&Pubkey)->bool{MINTS.contains(mint)}
fn ata(owner:&Pubkey,mint:&Pubkey)->Pubkey{
    Pubkey::find_program_address(&[owner.as_ref(),spl_token::ID.as_ref(),mint.as_ref()],&ASSOCIATED_PROGRAM).0
}
pub fn pay<'a>(vault:&AccountInfo<'a>,recipient:&AccountInfo<'a>,accounts:&[AccountInfo<'a>],amount:u64,seeds:&[&[u8]])->ProgramResult {
    let [mint, source, destination, program] = accounts else {return Err(ProgramError::NotEnoughAccountKeys)};
    if !accepted(mint.key) || *program.key!=spl_token::ID || !program.executable || mint.owner!=program.key ||
        source.owner!=program.key || destination.owner!=program.key ||
        *source.key!=ata(vault.key,mint.key) || *destination.key!=ata(recipient.key,mint.key) {
        return Err(ProgramError::InvalidAccountData)
    }
    let mint_state=Mint::unpack(&mint.try_borrow_data()?)?;
    let from=Account::unpack(&source.try_borrow_data()?)?;
    let to=Account::unpack(&destination.try_borrow_data()?)?;
    if mint_state.decimals!=6 || from.owner!=*vault.key || to.owner!=*recipient.key ||
        from.mint!=*mint.key || to.mint!=*mint.key {return Err(ProgramError::InvalidAccountData)}
    let ix=spl_token::instruction::transfer_checked(program.key,source.key,mint.key,destination.key,vault.key,&[],amount,mint_state.decimals)?;
    invoke_signed(&ix,&[source.clone(),mint.clone(),destination.clone(),vault.clone(),program.clone()],&[seeds])
}
