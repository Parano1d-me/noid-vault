import json
import re
import time
import requests

PORTAL = "https://portal.sqd.dev/datasets/base-mainnet"
FACTORY = "0x6229dd4fdcbbc25dee4c449011e0728f26592a06"
USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
WITHDRAWN = "0xe5df19de43c8c04fd192bc68e484b2593570925fbb6ad8c07ccafbc2aa5c37a1"
ZERO = "0x" + "0" * 40


def base_rows(block, vault, gas_account=None):
    rows = []
    transactions = {t["transactionIndex"]: t for t in block.get("transactions", [])}
    hashes = {i: t["hash"] for i, t in transactions.items()}
    def add(event, asset, units, index, key, **extra):
        if index in hashes:
            rows.append(dict(mode=event, asset=asset, amount=str(units) if units else None,
                             block=block["header"]["number"], signature=hashes[index], event=key,
                             displayedAt=1000*block["header"]["timestamp"], **extra))
    traces = block.get("traces", [])
    failed = {(t["transactionIndex"], tuple(t["traceAddress"])) for t in traces if t.get("error")}
    for t in traces:
        path = t["traceAddress"]
        idx = t["transactionIndex"]
        if transactions.get(idx, {}).get("status") != 1:
            continue
        if any((idx, tuple(path[:k])) in failed for k in range(len(path)+1)):
            continue
        a = t.get("action") or {}
        key = "trace-" + ".".join(map(str,path))
        if t["type"] == "suicide" and a.get("refundAddress") in (vault, gas_account):
            value = int(a.get("balance", "0x0"), 16)
            if value:
                add("deposit" if a["refundAddress"] == vault else "gas_received", "ETH", value, idx, key)
        elif t["type"] == "create" and a.get("from") == FACTORY and (t.get("result") or {}).get("address") == vault:
            add("creation", "ETH", 0, idx, key)
        elif a.get("callType") == "call" and a.get("to") == vault and a.get("from") != vault:
            value = int(a.get("value","0x0"),16)
            if value:
                add("deposit","ETH",value,idx,key)
        elif gas_account and a.get("callType") == "call" and a.get("to") == gas_account and a.get("from") != gas_account:
            value = int(a.get("value","0x0"),16)
            if value:
                add("gas_received","ETH",value,idx,key)
    for log in block.get("logs", []):
        if transactions.get(log["transactionIndex"], {}).get("status") != 1:
            continue
        topics = log["topics"]
        idx = log["transactionIndex"]
        key = "log-"+str(log["logIndex"])
        if log["address"] == vault and topics[0] == WITHDRAWN and len(topics) == 4:
            asset = "ETH" if "0x" + topics[2][-40:] == ZERO else "USDC" if "0x" + topics[2][-40:] == USDC else None
            if asset:
                add("withdraw",asset,int(log["data"],16),idx,key,indexed=True)
        elif log["address"] == USDC and topics[0] == TRANSFER and len(topics) == 3 and topics[1] != topics[2]:
            sender, recipient = "0x" + topics[1][-40:], "0x" + topics[2][-40:]
            value = int(log["data"],16)
            if recipient == vault:
                add("deposit","USDC",value,idx,key)
            if gas_account and recipient == gas_account:
                add("gas_received","USDC",value,idx,key)
            if gas_account and sender == gas_account:
                add("gas_sent","USDC",value,idx,key)
    # Older vaults do not emit the v3 withdrawal event. Their successful
    # outgoing ETH calls provide the payment record; do not duplicate v3 events.
    event_transactions = {r["signature"] for r in rows if r["mode"] == "withdraw"}
    for t in traces:
        path, idx = t["traceAddress"], t["transactionIndex"]
        a = t.get("action") or {}
        if (transactions.get(idx, {}).get("status") != 1 or
            any((idx, tuple(path[:k])) in failed for k in range(len(path)+1)) or
            hashes.get(idx) in event_transactions):
            continue
        if t["type"] == "call" and a.get("callType") == "call" and a.get("from") == vault and a.get("to") != vault:
            value = int(a.get("value", "0x0"),16)
            if value:
                add("withdraw", "ETH", value, idx, "trace-" + ".".join(map(str,path)), indexed=True)
    for idx, tx in transactions.items():
        if gas_account and tx.get("from") == gas_account:
            success = tx.get("status") == 1
            value = int(tx.get("value", "0x0"),16) if success else 0
            add("gas_sent" if value else "gas_transaction", "ETH", value, idx, "gas-tx", failed=not success)
        elif gas_account and tx.get("to") == gas_account and (tx.get("status") != 1 or int(tx.get("value", "0x0"),16) == 0):
            add("gas_transaction", "ETH", 0, idx, "gas-tx", failed=tx.get("status") != 1)
    return rows


def base_history(vault, before, gas_account=None):
    if not re.fullmatch(r"0x[0-9a-fA-F]{40}", vault):
        raise ValueError("Invalid Base address")
    vault = vault.lower()
    if gas_account is not None:
        if not re.fullmatch(r"0x[0-9a-fA-F]{40}", gas_account):
            raise ValueError("Invalid gas account address")
        gas_account = gas_account.lower()
    if before is None:
        res = requests.get(PORTAL+"/head",timeout=10)
        res.raise_for_status()
        end = res.json()["number"]
    elif type(before) is int and 0 <= before < 2**40:
        end = before
    else:
        raise ValueError("Invalid block cursor")
    start = max(0,end-29999)
    query = {"type":"evm","fromBlock":start,"toBlock":end,
        "fields":{"block":{"number":True,"timestamp":True},"transaction":{"transactionIndex":True,"hash":True,"status":True,"from":True,"to":True,"value":True},
                  "trace":dict.fromkeys(("transactionIndex","traceAddress","type","error","callValue","callTo","callFrom","callCallType","createResultAddress","createFrom","suicideRefundAddress","suicideBalance"),True),
                  "log":dict.fromkeys(("address","transactionIndex","logIndex","data","topics"),True)},
        "logs":[{"address":[USDC],"topic0":[TRANSFER],"topic2":["0x"+vault[2:].zfill(64)],"transaction":True},
                {"address":[vault],"topic0":[WITHDRAWN],"transaction":True}],
        "traces":[{"type":["call"],"callTo":[vault],"parents":True,"transaction":True},
                  {"type":["call"],"callFrom":[vault],"parents":True,"transaction":True},
                  {"type":["suicide"],"suicideRefundAddress":[vault],"parents":True,"transaction":True},
                  {"type":["create"],"createResultAddress":[vault],"parents":True,"transaction":True}]}
    if gas_account:
        topic = "0x" + gas_account[2:].zfill(64)
        query["logs"].extend([{"address":[USDC],"topic0":[TRANSFER],"topic1":[topic],"transaction":True},
                              {"address":[USDC],"topic0":[TRANSFER],"topic2":[topic],"transaction":True}])
        query["traces"].append({"type":["call"],"callTo":[gas_account],"parents":True,"transaction":True})
        query["traces"].append({"type":["suicide"],"suicideRefundAddress":[gas_account],"parents":True,"transaction":True})
        query["transactions"] = [{"from":[gas_account]},{"to":[gas_account]}]
    rows = []
    while query["fromBlock"] <= end:
        last = query["fromBlock"]-1
        for attempt in range(4):
            response = requests.post(PORTAL+"/stream",json=query,timeout=15,stream=True)
            if response.status_code not in (429,502,503,529) or attempt == 3:
                break
            response.close()
            time.sleep(0.5 * 2**attempt)
        with response:
            response.raise_for_status()
            for line in response.iter_lines():
                if not line.strip():
                    continue
                block = json.loads(line)
                last = block["header"]["number"]
                rows.extend(base_rows(block,vault,gas_account))
        if last < query["fromBlock"]:
            raise OSError("Incomplete Base history")
        query["fromBlock"] = last+1
    return {"rows":rows,"fromBlock":start,"toBlock":end,"next":start-1 if start else None}


def noid_history(owner, page):
    if type(page) is not int or not 1 <= page <= 1000000:
        raise ValueError("Invalid page")
    res = requests.get(f"https://noidexplorer.org/api/v1/address/{owner}",params={"page":page,"page_size":50},timeout=12)
    res.raise_for_status()
    data = res.json()
    if data["address"] != owner:
        raise OSError("Unexpected history address")
    rows = []
    for tx in data["transactions"]:
        delta = int(tx["address_delta_micronoid"])
        if not re.fullmatch(r"[0-9a-f]{64}",tx["txid"]):
            raise OSError("Invalid transaction identifier")
        rows.append(dict(mode="sent" if delta<0 else "received",asset="NOID",amount=str(abs(delta)),
                         signature=tx["txid"],displayedAt=tx["timestamp"]*1000,event="native"))
    return {"rows":rows,"next":page+1 if page*50 < data["total"] else None}
