use std::io::{self, Read};
use serde::Deserialize;
use serde_json::{json, Value};

// Byte-exact official transaction tree from Parano1d 848209d, the same protocol
// revision as the existing noid_tx/Poseidon2b dependencies. See its license header.
#[allow(dead_code)]
#[path = "reserve_tx_tree.rs"]
mod tx_tree;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchivedInclusion {
    intent_hex: String,
    txid: String,
    tx_root: String,
    txids: Vec<String>,
}

fn digest(text: &str) -> Result<[u8; 32], String> {
    if text.len() != 64 || !text.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err("Invalid archived NOID digest".into());
    }
    hex::decode(text).map_err(|_| "Invalid archived NOID digest".to_string())?
        .try_into().map_err(|_| "Invalid archived NOID digest".into())
}

// No keys, proof generation or network access. The explorer supplies only the
// ordered block leaves; the caller supplies a fresh canonical node header root.
// The saved intent is independently decoded, hashed and summarized before its
// leaf is accepted against the protocol's count-bound transaction tree.
fn verify_archived_inclusion(input: &str) -> Result<Value, String> {
    let request: ArchivedInclusion = serde_json::from_str(input).map_err(|_| "Invalid archived NOID inclusion request")?;
    let txid = digest(&request.txid)?;
    let tx_root = digest(&request.tx_root)?;
    if request.txids.is_empty() || request.txids.len() > tx_tree::TX_TREE_LEAVES ||
        request.intent_hex.len() > 606_990 || request.intent_hex.len() % 2 != 0 ||
        !request.intent_hex.starts_with("a3") ||
        !request.intent_hex.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err("Invalid archived NOID inclusion bounds".into());
    }
    let hashes = request.txids.iter().map(|id| digest(id)).collect::<Result<Vec<_>, _>>()?;
    if hashes.iter().collect::<std::collections::HashSet<_>>().len() != hashes.len() {
        return Err("Duplicate archived NOID transaction leaf".into());
    }
    let index = hashes.iter().position(|id| id == &txid).ok_or("Saved NOID payment is absent from archived block")?;
    let bytes = hex::decode(&request.intent_hex).map_err(|_| "Invalid saved NOID intent")?;
    let intent = noid_tx::PagedSpendIntent::from_bytes(&bytes).map_err(|_| "Invalid saved NOID intent")?;
    let facts = noid_tx::validate_paged_spend(&intent.pages).map_err(|_| "Invalid saved NOID payment")?;
    if facts.logical_txid.0 != txid {
        return Err("Saved NOID intent does not match its transaction ID".into());
    }
    if tx_tree::root_from_hashes(&hashes) != tx_root {
        return Err("Archived NOID transactions do not match the canonical header root".into());
    }
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for page in &intent.pages {
        if page.body.is_coinbase || page.body.input_owner != facts.input_owner ||
            page.body.validity_bitmap & noid_tx::PAGED_SPEND_V2_CONTRACT_MASK != 0 {
            return Err("Unexpected archived NOID transaction type".into());
        }
        for (_, item) in page.body.live_inputs() {
            if item.creation_id >> 62 == 1 {
                return Err("Unexpected native-asset input in saved NOID payment".into());
            }
            inputs.push(json!({"slot_index": item.slot_index, "amount_micronoid": item.amount,
                "creation_id": item.creation_id.to_string(), "owner": facts.input_owner.to_bech32(), "native": false}));
        }
        for (_, item) in page.body.live_outputs() {
            outputs.push(json!({"slot_index": item.slot_index, "amount_micronoid": item.amount,
                "owner": item.owner.to_bech32(), "native": false}));
        }
    }
    Ok(json!({"verified": true, "txid": request.txid, "txRoot": request.tx_root,
        "index": index, "count": hashes.len(), "receipt": {
            "txid": request.txid, "coinbase": false, "development_payout": false,
            "contract": null, "trade_count": 0, "input_owner": facts.input_owner.to_bech32(),
            "fee_micronoid": facts.fee, "live_inputs": facts.live_inputs, "live_outputs": facts.live_outputs,
            "input_sum_micronoid": facts.input_sum.to_string(), "output_sum_micronoid": facts.output_sum.to_string(),
            "inputs": inputs, "outputs": outputs
        }}))
}

fn main() {
    let method = std::env::args().nth(1).expect("method");
    assert!(matches!(method.as_str(), "inspectSecret" | "planSend" | "planSweep" | "buildTransaction" | "verifyArchivedInclusion"));
    let mut input = zeroize::Zeroizing::new(String::new());
    io::stdin().take(2_000_000).read_to_string(&mut input).unwrap();
    if method == "verifyArchivedInclusion" {
        let reply = match verify_archived_inclusion(&input) {
            Ok(value) => json!({"ok": value}),
            Err(message) => json!({"error": {"message": message}}),
        };
        print!("{}", reply);
    } else {
        print!("{}", noid_mobile_core::call(&method, &input));
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use noid_poseidon2b::primitives::Address;
    use noid_tx::{PagedSpendIntent, TxBody, TxInput, TxOutput, TxPage,
        PAGED_SPEND_START_BIT, PAGED_SPEND_END_BIT};

    fn fixture() -> Value {
        let owner = Address([1u8; 32]);
        let recipient = Address([2u8; 32]);
        let mut inputs = [TxInput::dummy(); 8];
        inputs[0] = TxInput { slot_index: 1, amount: 1_000_000, creation_id: 9_223_372_036_855_087_119 };
        let outputs = [TxOutput { slot_index: 9, amount: 5_000, owner: recipient },
            TxOutput { slot_index: 10, amount: 986_000, owner }];
        let body = TxBody { epoch_anchor: [3u8; 32], fee: 9_000, input_owner: owner,
            inputs, outputs, validity_bitmap: 1 | (1 << 8) | (1 << 9) | PAGED_SPEND_START_BIT | PAGED_SPEND_END_BIT,
            is_coinbase: false };
        // This fixture carries no authorization proof and is never submitted.
        let intent = PagedSpendIntent::new(vec![TxPage::new(body).unwrap()], vec![]).unwrap();
        let id = intent.logical_txid().0;
        let leaves = [[7u8; 32], id];
        json!({"intentHex": hex::encode(intent.to_bytes().unwrap()), "txid": hex::encode(id),
            "txRoot": hex::encode(tx_tree::root_from_hashes(&leaves)),
            "txids": leaves.iter().map(hex::encode).collect::<Vec<_>>()})
    }

    #[test]
    fn independent_public_header_root_vector() {
        // Public block311629, observed on2026-11-16 on node and explorer.
        let leaf = digest("10066b6ec49a275a0e8111fddf92f68878217a93cf0f0647e40eed8f462df518").unwrap();
        assert_eq!(hex::encode(tx_tree::root_from_hashes(&[leaf])),
            "eed0521da7bfb417d2144ce98f1f7de1cf4b2f89e9eff4167ad5bc3d9160af23");
    }

    #[test]
    fn archived_inclusion_binds_intent_and_decodes_exact_fields() {
        let request = fixture();
        let checked = verify_archived_inclusion(&request.to_string()).unwrap();
        assert_eq!(checked["verified"], true);
        assert_eq!(checked["index"], 1);
        assert_eq!(checked["count"], 2);
        assert_eq!(checked["receipt"]["fee_micronoid"], 9_000);
        assert_eq!(checked["receipt"]["input_sum_micronoid"], "1000000");
        assert_eq!(checked["receipt"]["output_sum_micronoid"], "991000");
        assert_eq!(checked["receipt"]["inputs"][0]["creation_id"], "9223372036855087119");
        assert_eq!(checked["receipt"]["outputs"][0]["amount_micronoid"], 5_000);
        assert_eq!(checked["receipt"]["outputs"][1]["amount_micronoid"], 986_000);
        if let Ok(path) = std::env::var("NATIVE_INCLUSION_FIXTURE") {
            std::fs::write(path, serde_json::to_string_pretty(&json!({"request": request, "expected": checked})).unwrap()).unwrap();
        }
    }

    #[test]
    fn rejects_changed_intent_root_order_and_count() {
        let original = fixture();
        for field in ["txid", "txRoot"] {
            let mut changed = original.clone(); changed[field] = json!("ff".repeat(32));
            assert!(verify_archived_inclusion(&changed.to_string()).is_err());
        }
        let mut changed = original.clone(); changed["txids"].as_array_mut().unwrap().reverse();
        assert!(verify_archived_inclusion(&changed.to_string()).is_err());
        let mut changed = original.clone(); changed["txids"].as_array_mut().unwrap().push(json!("00".repeat(32)));
        assert!(verify_archived_inclusion(&changed.to_string()).is_err());
        let mut changed = original.clone(); changed["txids"] = json!([original["txid"], original["txid"]]);
        assert!(verify_archived_inclusion(&changed.to_string()).is_err());
        let mut changed = original.clone(); changed["intentHex"] = json!(format!("{}00", original["intentHex"].as_str().unwrap()));
        assert!(verify_archived_inclusion(&changed.to_string()).is_err());
        let mut intent = PagedSpendIntent::from_bytes(&hex::decode(original["intentHex"].as_str().unwrap()).unwrap()).unwrap();
        intent.pages[0].body.outputs[0].amount += 1;
        intent.pages[0].body.outputs[1].amount -= 1;
        let mut changed = original.clone(); changed["intentHex"] = json!(hex::encode(intent.to_bytes().unwrap()));
        assert!(verify_archived_inclusion(&changed.to_string()).is_err());
        let mut changed = original.clone(); changed["extra"] = json!(true);
        assert!(verify_archived_inclusion(&changed.to_string()).is_err());
    }
}
