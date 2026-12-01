use std::io::{self, Read};
use noid_gkr::{wallet_authorization::verify_paged_spend_authorization, WalletAuthorizationBundle};
use noid_tx::{validate_paged_spend, PagedSpendIntent};
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let mut encoded = String::new();
    io::stdin().take(610000).read_to_string(&mut encoded).unwrap();
    let intent = PagedSpendIntent::from_bytes(&hex::decode(encoded).expect("hex")).expect("intent");
    assert_eq!(intent.pages.len(), 1);
    let facts = validate_paged_spend(&intent.pages).unwrap();
    assert_eq!(hex::encode(facts.epoch_anchor), args[1]);
    assert_eq!(facts.input_owner.to_bech32(), args[2]);
    let bundle = WalletAuthorizationBundle::from_bytes(&intent.authorization_bytes).unwrap();
    verify_paged_spend_authorization(&intent.pages, &bundle).expect("invalid proof");
}
