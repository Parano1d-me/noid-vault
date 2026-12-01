"""Private same-origin web interface for the reserve relays."""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Queue
from threading import Lock, Thread
from urllib.request import urlopen
from urllib.parse import urlsplit
import math
import hashlib, json, os, re, subprocess, sys, time

APP = Path(__file__).resolve().parent
JOBS = Path(os.getenv("STATE_DIRECTORY", "/var/lib/noid-reserve-web"))
SITE = Path(
    os.getenv(
        "RESERVE_WEB_SITE", "/root/NOID/reserve-multichain/evidence/temp/web-site"
    )
)
ORIGIN = "https://noid-devnet.157-173-103-136.sslip.io"
MAINNET = os.getenv("NOID_BASE_PROFILE") == "mainnet"
SOL = os.getenv("NOID_SOLANA_PROFILE") == "mainnet"
PORT = 8784 if SOL else 8783 if MAINNET else 8782
QUEUE = Queue()
LOCK = Lock()


def atomic(path, data):
    tmp = path.with_suffix(".new")
    tmp.write_text(json.dumps(data))
    tmp.replace(path)


def write_status(job, state, **details):
    atomic(job / "status.json", dict(state=state, **details))


def call_chain(mode, data, job=None):
    command = (
        ["/usr/bin/node", str(APP / "base-relay.mjs")]
        if data.get("chain") in ("base", "base-mainnet")
        else [sys.executable, str(APP / "chain.py")]
    )
    return subprocess.run(
        [*command, mode, *([str(job)] if job else [])],
        input=json.dumps(data),
        text=True,
        capture_output=True,
        timeout=900,
    )


def worker():
    while True:
        job = QUEUE.get()
        try:
            record = json.loads((job / "request.json").read_text())
            mode = record["mode"]
            data = record["data"]
            for attempt in range(4):
                write_status(job, "pending")
                try:
                    proc = call_chain(mode, data, job)
                except subprocess.TimeoutExpired:
                    proc = None
                if proc and proc.returncode == 0:
                    write_status(job, "confirmed", **json.loads(proc.stdout))
                    break
                if proc and proc.returncode != 75:
                    msg = proc.stderr.strip().splitlines()
                    (job / "error.log").write_text(proc.stderr)
                    write_status(
                        job,
                        "error",
                        error=(
                            msg[-1][:220]
                            if msg and "Traceback" not in proc.stderr
                            else "Relay verification failed. Check the reserve balance and receipt before retrying."
                        ),
                    )
                    break
                time.sleep(2 + attempt)
            else:
                write_status(
                    job,
                    "paused",
                    error="Relay connection interrupted. Resume the same withdrawal.",
                )
        except Exception as e:
            (job / "error.log").write_text(type(e).__name__ + ": " + str(e))
            write_status(job, "paused", error="Relay interrupted. Resume this request.")
        finally:
            QUEUE.task_done()


PRICE_LOCK = Lock()
price_cache = (0, 0.0)

def eth_usd():
    global price_cache
    with PRICE_LOCK:
        if time.monotonic() - price_cache[0] >= 60 or not price_cache[1]:
            with urlopen("https://api.coinbase.com/v2/prices/ETH-USD/spot", timeout=5) as response:
                spot = json.load(response)["data"]
            rate = float(spot["amount"])
            if spot["base"] != "ETH" or spot["currency"] != "USD" or not math.isfinite(rate) or rate <= 0:
                raise ValueError("Invalid ETH price")
            price_cache = time.monotonic(), rate
        return {"rate": price_cache[1]}

class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if MAINNET and self.path == "/api/mainnet/eth-usd":
            try:
                return self.reply(200, eth_usd())
            except (OSError, ValueError, KeyError, TypeError):
                return self.reply(503, {"error": "ETH price temporarily unavailable"})
        if MAINNET or SOL:
            return self.send_error(404)
        super().do_GET()

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(SITE), **kwargs)

    def list_directory(self, path):
        self.send_error(404)
        return None

    def end_headers(self):
        for k, v in {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'self'; connect-src 'self' https://mainnet.base.org; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
        }.items():
            self.send_header(k, v)
        super().end_headers()

    def reply(self, status, data):
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        try:
            host = self.headers.get("Host", "")
            origin = self.headers.get("Origin")
            if (host, origin) not in {
                (ORIGIN[8:], ORIGIN),
                ("vault.parano1d.me", "https://vault.parano1d.me"),
                (f"localhost:{PORT}", f"http://localhost:{PORT}"),
            } or self.headers.get("Content-Type") != "application/json":
                return self.reply(403, {"error": "Open the wallet to continue."})
            n = int(self.headers.get("Content-Length", 0))
            if not 0 < n <= 3_000_000:
                raise ValueError("Invalid request length")
            d = json.loads(self.rfile.read(n))
            prefix = "/api/solana-mainnet/" if SOL else "/api/mainnet/" if MAINNET else "/api/v2/"
            path = urlsplit(self.path).path
            if not path.startswith(prefix):
                return self.reply(404, {"error": "Unknown network route"})
            mode = path.removeprefix(prefix)
            if not isinstance(d, dict):
                raise ValueError("Expected a JSON object")
            if MAINNET != (d.get("chain") == "base-mainnet") or SOL != (d.get("chain") == "solana-mainnet"):
                raise ValueError("Network does not match this relay")
            if SOL and mode == "availability":
                p=call_chain(mode,{"chain":"solana-mainnet"})
                return self.reply(200,json.loads(p.stdout)) if not p.returncode else self.reply(503,{"error":"Solana RPC unavailable"})
            if mode in ("status", "resume", "settlement"):
                if not re.fullmatch("[0-9a-f]{32}", d.get("id", "")):
                    raise ValueError("Invalid receipt ID")
                job = JOBS / d["id"]
                if not (job / "request.json").exists():
                    return self.reply(404, {"error": "Unknown request"})
                with LOCK:
                    s = json.loads((job / "status.json").read_text())
                    if mode == "resume" and s["state"] == "paused":
                        write_status(job, "pending")
                        QUEUE.put(job)
                        s = {"state": "pending"}
                if s["state"] == "pending" and (job / "progress.json").exists():
                    s["progress"] = json.loads((job / "progress.json").read_text())
                if (
                    mode == "settlement"
                    and s.get("chain") in ("base", "base-mainnet")
                    and s["state"] == "confirmed"
                    and not s.get("finalized")
                ):
                    check = call_chain("settlement", s)
                    if check.returncode:
                        return self.reply(
                            503, {"error": "Settlement check unavailable. Try again."}
                        )
                    settlement = json.loads(check.stdout)
                    s.update(settlement)
                    if s["finalized"]:
                        with LOCK:
                            atomic(job / "status.json", s)
                return self.reply(200, s)
            if mode not in (
                (("info", "quote", "withdraw") if SOL else ("info", "prepare-user-proof", "prepare-legacy-proof"))
                if MAINNET or SOL
                else ("info", "initialize", "deposit", "withdraw")
            ) or not re.fullmatch("[0-9a-f]{64}", d.get("commitment", "")):
                raise ValueError("Invalid reserve request")
            allowed = {
                "quoteId",
                "relayer",
                "feeWei",
                "feeLamports",
                "chain",
                "commitment",
                "id",
                "vault",
                "asset",
                "amount",
                "nonce",
                "expiry",
                "request",
                "context",
                "to",
                "proof",
            }
            if set(d) - allowed:
                raise ValueError("Unknown request field")
            chain = d.get("chain", "solana")
            if chain not in ("base", "solana", "base-mainnet", "solana-mainnet"):
                raise ValueError("Unknown network")
            if (MAINNET or SOL) and mode == "quote":
                if d.get("asset") not in ("SOL" if SOL else "ETH", "USDC") or not re.fullmatch(
                    r"(?:[0-9]{1,78}|max)", d.get("amount", "")
                ):
                    raise ValueError("Invalid quote amount or asset")
                result = call_chain(mode, d)
                if result.returncode:
                    return self.reply(
                        400,
                        {
                            "error": "Unable to quote this withdrawal. Check the reserve address and payment details."
                        },
                    )
                return self.reply(200, json.loads(result.stdout))
            if mode == "info":
                p = call_chain(mode, {"commitment": d["commitment"], "chain": chain})
                if p.returncode:
                    return self.reply(
                        503,
                        {
                            "error": "Reserve information unavailable. Refresh to try again."
                        },
                    )
                return self.reply(200, json.loads(p.stdout))
            id_ = d.pop("id", "")
            if not re.fullmatch("[0-9a-f]{32}", id_):
                raise ValueError("Invalid request ID")
            native = "SOL" if chain.startswith("solana") else "ETH"
            if mode in ("deposit", "withdraw", "prepare-user-proof", "prepare-legacy-proof") and d.get("asset") not in (
                native,
                "USDC",
            ):
                raise ValueError("Unsupported asset")
            if mode in ("withdraw", "prepare-user-proof", "prepare-legacy-proof"):
                if mode == "withdraw" and (MAINNET or SOL) and (
                    not re.fullmatch("[0-9a-f]{32}", d.get("quoteId", ""))
                    or not re.fullmatch("[0-9]{1,78}", d.get("feeLamports" if SOL else "feeWei", ""))
                ):
                    raise ValueError("A reviewed network fee quote is required")
                if not all(
                    re.fullmatch("[0-9a-f]{64}", d.get(k, ""))
                    for k in ("context", "request")
                ) or not isinstance(d.get("proof"), str):
                    raise ValueError("Invalid withdrawal proof")
                if not all(
                    re.fullmatch(
                        "[0-9]{1,20}" if chain.startswith("solana") else "[0-9]{1,78}",
                        d.get(k, ""),
                    )
                    for k in ("nonce", "expiry", "amount")
                ):
                    raise ValueError("Invalid withdrawal amount or slot")
            job = JOBS / id_
            record = {"mode": mode, "data": d}
            with LOCK:
                if (job / "request.json").exists():
                    if json.loads((job / "request.json").read_text()) != record:
                        return self.reply(
                            409, {"error": "Request ID is already in use."}
                        )
                else:
                    job.mkdir(exist_ok=True, mode=0o700)
                    write_status(job, "pending")
                    atomic(job / "request.json", record)
                    QUEUE.put(job)
            return self.reply(202, {"id": id_})
        except (TypeError, ValueError, KeyError) as e:
            self.reply(400, {"error": str(e)[:160]})


if __name__ == "__main__":
    os.umask(0o077)
    JOBS.mkdir(parents=True, exist_ok=True)
    for p in sorted(JOBS.glob("*/request.json"), key=lambda f: f.stat().st_mtime):
        if json.loads((p.parent / "status.json").read_text())["state"] == "pending":
            QUEUE.put(p.parent)
    Thread(target=worker, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
