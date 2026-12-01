"""Private, same-origin NOID holder link and fresh eligibility checks."""
from activity_history import base_history, noid_history
import subprocess
import hashlib, json, os, re, secrets, sqlite3, time
from contextlib import closing
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

ORIGIN = "https://noid-devnet.157-173-103-136.sslip.io"
COOKIE = "__Host-noid-holder"
GENESIS = "860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610"
REQUIRED = json.loads(Path(__file__).with_name("holder-policy.json").read_text())["minimumNoid"] * 1_000_000
DATABASE = (
    Path(os.environ.get("STATE_DIRECTORY", "/var/lib/noid-holder")) / "links.sqlite3"
)


class Invalid(ValueError):
    pass


class Unavailable(Exception):
    pass


def rpc(method, params):
    payload = json.dumps(
        dict(jsonrpc="2.0", id=1, method="paranoid_" + method, params=params)
    ).encode()
    req = Request(
        "http://127.0.0.1:19601",
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urlopen(req, timeout=90 if method == "submitTxIntent" else 12) as res:
            reply = json.load(res)
        if "error" in reply:
            raise Unavailable()
        return reply["result"]
    except (OSError, ValueError, KeyError) as exc:
        raise Unavailable() from exc


def tip():
    if rpc("getBlockHash", [0]) != GENESIS:
        raise Unavailable()
    info = rpc("getChainInfo", [])
    header = rpc("getBlockHeader", [info["height"]])
    if (
        not header
        or header["hash"] != info["best_hash"]
        or not -180 <= time.time() - header["timestamp"] <= 1800
    ):
        raise Unavailable()
    return info


def balance(address):
    rows = rpc("getSlotsByOwner", [address])
    if not isinstance(rows, list) or any(
        r.get("owner") != address
        or r.get("empty") is not False
        or type(r.get("value")) is not int
        or r["value"] < 0
        for r in rows
    ):
        raise Unavailable()
    return sum(r["value"] for r in rows if int(r.get("creation_id", 0)) >> 62 != 1)


def valid_address(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"o1[023456789acdefghjklmnpqrstuvwxyz]{58}", value
    ):
        raise Invalid("Enter a complete native NOID address.")
    result = rpc("validateAddress", [value])
    if not isinstance(result, dict) or result.get("valid") is not True:
        raise Invalid("Invalid NOID address.")
    return value


def init():
    with closing(sqlite3.connect(DATABASE)) as db:
        db.executescript(
            """
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS links(session TEXT PRIMARY KEY, owner TEXT NOT NULL,
          height INTEGER NOT NULL, block TEXT NOT NULL, tx TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS challenges(session TEXT PRIMARY KEY, owner TEXT NOT NULL,
          destination TEXT NOT NULL, units INTEGER NOT NULL, height INTEGER NOT NULL,
          anchor TEXT NOT NULL, expires INTEGER NOT NULL, UNIQUE(owner,destination,units));
        CREATE INDEX IF NOT EXISTS challenges_by_owner ON challenges(owner,expires);
        CREATE TABLE IF NOT EXISTS native_login(session TEXT PRIMARY KEY, owner TEXT NOT NULL,
          anchor TEXT NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS used_payments(tx TEXT PRIMARY KEY);
        INSERT OR IGNORE INTO used_payments SELECT tx FROM links;
        """
        )
        db.commit()


def confirmed_payment(tx, owner, destination, units):
    return (
        tx.get("coinbase") is False
        and tx.get("development_payout") is False
        and tx.get("contract") is None
        and tx.get("input_owner") == owner
        and any(
            out.get("owner") == destination and out.get("amount_micronoid") == units
            for out in tx.get("outputs", [])
        )
        and all(
            out.get("owner") in (owner, destination) for out in tx.get("outputs", [])
        )
    )


def handle(db, session, mode, d):
    db.row_factory = sqlite3.Row
    now = int(time.time())
    if mode in ("base-history", "native-history"):
        try:
            if mode == "base-history":
                return base_history(d.get("vault",""), d.get("before"), d.get("gasAccount"))
            return noid_history(valid_address(d.get("owner")), d.get("page",1))
        except (OSError, KeyError, TypeError) as exc:
            raise Unavailable() from exc
    if mode == "native-status":
        owner = valid_address(d.get("owner"))
        t = tip()
        rows = rpc("getSlotsByOwner", [owner])
        coins = [{"slotIndex": r["slot_index"], "value": r["value"], "creationId": str(r["creation_id"])}
                 for r in rows if r["owner"] == owner and r["empty"] is False
                 and int(r["creation_id"]) >> 62 != 1]
        return {"utxos": coins, "height": t["height"], "activeSlotCount": t["active_slot_count"],
                "logSlots": t["log_slots"], "relayFloor": rpc("getMempoolStats", [])["fee_floor"],
                "epochAnchorHex": rpc("getEpochAnchor", []),
                "slotHints": rpc("getSlotHintsSalted", [4, secrets.token_hex(16)])}
    if mode == "native-challenge":
        owner = valid_address(d.get("owner"))
        anchor = secrets.token_hex(32)
        db.execute("INSERT OR REPLACE INTO native_login VALUES(?,?,?,?)", (session, owner, anchor, now+600))
        return {"anchor": anchor}
    if mode == "native-challenge-renew":
        anchor = d.get("anchor")
        if not isinstance(anchor, str) or not re.fullmatch(r"[0-9a-f]{64}", anchor):
            raise Invalid("Invalid verification challenge.")
        updated = db.execute("UPDATE native_login SET expires=? WHERE session=? AND anchor=? AND expires>?",
                             (now+600, session, anchor, now)).rowcount
        if updated != 1:
            raise Invalid("Wallet verification expired. Please try again.")
        return {"active": True}
    if mode in ("native-submit", "native-link"):
        encoded = d.get("intentHex", "")
        if not isinstance(encoded, str) or not re.fullmatch("a3(?:[0-9a-f]{2}){1,303494}", encoded):
            raise Invalid("Invalid NOID proof encoding.")
        t = tip()
        if mode == "native-submit":
            txid = d.get("txid")
            if not isinstance(txid, str) or not re.fullmatch(r"[0-9a-f]{64}", txid):
                raise Invalid("Invalid transaction ID.")
            try:
                return {"txid": rpc("submitTxIntent", [encoded])}
            except Unavailable:
                for method in ("getTx", "getMempoolEntry"):
                    try:
                        if rpc(method, [txid]):
                            return {"txid": txid}
                    except Unavailable:
                        pass
                raise Invalid("The node has not confirmed acceptance. Check the transaction before starting another payment.")
        login = db.execute("SELECT * FROM native_login WHERE session=? AND expires>?", (session,now)).fetchone()
        if not login:
            raise Invalid("Wallet verification expired. Please try again.")
        checked = subprocess.run([os.environ.get("NOID_RESERVE_VERIFY", "/usr/local/lib/noid-reserve/reserve_verify"),login["anchor"],login["owner"]],
                                 input=encoded.encode(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        if checked.returncode:
            raise Invalid("The ownership proof could not be verified.")
        db.execute("INSERT OR REPLACE INTO links VALUES(?,?,?,?,?)",
                   (session,login["owner"],0,GENESIS,"native:"+login["anchor"]))
        db.execute("DELETE FROM native_login WHERE session=?", (session,))
        return {"linked": True}
    if mode == "pending":
        c = db.execute(
            "SELECT owner,destination,units FROM challenges WHERE session=? AND expires>?",
            (session, now),
        ).fetchone()
        return {"challenge": dict(c) if c else None}
    if mode == "start":
        owner, dst = valid_address(d.get("owner")), valid_address(d.get("destination"))
        if owner == dst:
            raise Invalid("Use a second receiving address that you control.")
        t = tip()
        old = db.execute(
            "SELECT * FROM challenges WHERE session=? AND expires>?", (session, now)
        ).fetchone()
        if old and (old["owner"], old["destination"]) != (owner, dst):
            raise Invalid("A verification is already pending in this browser.")
        if not old:
            db.execute("DELETE FROM challenges WHERE expires<=?", (now,))
            count = db.execute(
                "SELECT count(*) FROM challenges WHERE owner=?", (owner,)
            ).fetchone()[0]
            if count >= 4:
                raise Invalid(
                    "This address has pending verifications. Try again later."
                )
            # A random exact amount from 0.01 to 1.01 NOID. The session predates the payment.
            units = 10_000 + secrets.randbelow(1_000_000)
            db.execute(
                "INSERT INTO challenges VALUES(?,?,?,?,?,?,?)",
                (session, owner, dst, units, t["height"], t["best_hash"], now + 3600),
            )
        else:
            units = old["units"]
        return {"units": str(units), "destination": dst, "owner": owner}
    if mode == "verify":
        txid = d.get("txid", "")
        if not isinstance(txid, str) or not re.fullmatch("[0-9a-f]{64}", txid):
            raise Invalid("Enter the 64-character transaction ID.")
        c = db.execute(
            "SELECT * FROM challenges WHERE session=? AND expires>?", (session, now)
        ).fetchone()
        if not c:
            raise Invalid("Start a new wallet verification.")
        t = tip()
        ptr = rpc("getTx", [txid])
        if (
            not ptr
            or ptr["tx_hash"] != txid
            or not c["height"] < ptr["height"] <= t["height"] - 1
        ):
            raise Invalid(
                "Waiting for the payment and one more block. Check again shortly."
            )
        if rpc("getBlockHash", [c["height"]]) != c["anchor"]:
            raise Invalid(
                "The chain changed. Start again after this challenge expires."
            )
        block = rpc("getBlockDetails", [ptr["height"]])
        if (
            not block
            or block["header"]["hash"] != ptr["block_hash"]
            or not block.get("retained")
        ):
            raise Invalid("The payment is outside the node’s recent block window.")
        match = next(
            (x for x in block["retained"]["transactions"] if x["txid"] == txid), None
        )
        if not match or not confirmed_payment(
            match, c["owner"], c["destination"], c["units"]
        ):
            raise Invalid(
                "This payment does not match the sending address, receiving address and exact amount."
            )
        used = db.execute("SELECT tx FROM used_payments WHERE tx=?", (txid,)).fetchone()
        if used:
            raise Invalid("This payment has already been used.")
        db.execute("INSERT INTO used_payments VALUES(?)", (txid,))
        db.execute(
            "INSERT OR REPLACE INTO links VALUES(?,?,?,?,?)",
            (session, c["owner"], ptr["height"], ptr["block_hash"], txid),
        )
        db.execute("DELETE FROM challenges WHERE session=?", (session,))
        return {"linked": True}
    if mode not in ("create", "deposit"):
        raise Invalid("Unknown holder action.")
    link = db.execute("SELECT * FROM links WHERE session=?", (session,)).fetchone()
    if not link:
        return {"allowed": False, "linked": False}
    for _ in range(3):
        t = tip()
        if rpc("getBlockHash", [link["height"]]) != link["block"]:
            raise Invalid(
                "The linking payment was reorganized. Link your address again."
            )
        units = balance(link["owner"])
        if rpc("getChainInfo", [])["best_hash"] == t["best_hash"]:
            return {
                "allowed": units >= REQUIRED,
                "linked": True,
                "owner": link["owner"],
                "balanceUnits": str(units),
                "height": t["height"],
            }
    raise Unavailable()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        def reply(code, data, cookie=None):
            body = json.dumps(data).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            if cookie:
                self.send_header(
                    "Set-Cookie",
                    COOKIE
                    + "="
                    + cookie
                    + "; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Strict",
                )
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        try:
            if (
                (self.headers.get("Host"), self.headers.get("Origin")) not in {
                    (ORIGIN[8:], ORIGIN),
                    ("vault.parano1d.me", "https://vault.parano1d.me"),
                    # Node's fetch uses the loopback URL's Host, ignoring a
                    # caller-supplied Host header. Keep the exact app Origin.
                    ("127.0.0.1:8785", "https://vault.parano1d.me"),
                }
                or self.headers.get("Content-Type") != "application/json"
            ):
                return reply(403, {"error": "Open the reserve wallet to continue."})
            mode = self.path.removeprefix("/api/holder/")
            size = int(self.headers.get("Content-Length", "0"))
            if (
                mode not in ("base-history", "native-history", "pending", "start", "verify", "create", "deposit", "native-status", "native-challenge", "native-challenge-renew", "native-link", "native-submit")
                or not 0 < size <= (610000 if mode in ("native-submit", "native-link") else 2048)
            ):
                return reply(400, {"error": "Invalid request."})
            d = json.loads(self.rfile.read(size))
            if not isinstance(d, dict):
                raise Invalid("Expected an object.")
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            raw = cookies.get(COOKIE)
            token = (
                raw.value if raw and re.fullmatch("[0-9a-f]{64}", raw.value) else None
            )
            fresh = token is None
            token = token or secrets.token_hex(32)
            sid = hashlib.sha256(token.encode()).hexdigest()
            with closing(sqlite3.connect(DATABASE, timeout=10)) as db:
                if mode in ("start", "verify", "native-link", "native-challenge-renew"):
                    db.execute("BEGIN IMMEDIATE")
                answer = handle(db, sid, mode, d)
                db.commit()
            return reply(200, answer, token if fresh else None)
        except (Invalid, ValueError) as e:
            return reply(400, {"error": str(e)[:160]})
        except (Unavailable, subprocess.SubprocessError, sqlite3.Error, KeyError, TypeError):
            return reply(
                503, {"error": "NOID verification is unavailable. Try again shortly."}
            )


if __name__ == "__main__":
    init()
    ThreadingHTTPServer(("127.0.0.1", 8785), Handler).serve_forever()
