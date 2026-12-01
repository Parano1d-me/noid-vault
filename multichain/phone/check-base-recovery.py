"""Recover once, then unlock the same device passkey on both networks without submitting payments."""
from pathlib import Path
import json, runpy
from playwright.sync_api import expect, sync_playwright

qa = runpy.run_path(str(Path(__file__).with_name("check-web.py")))
vaults = json.loads((qa["private"] / "base-v2-web-timings.json").read_text())
legacy = json.loads((qa["private"] / "packed-web-v2-timings.json").read_text())
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome")
    ctx, p = qa["profile"](browser, {"width": 390, "height": 844})
    selector = p.get_by_label("Wallet network")
    qa["open_wallet"](p)
    assert qa["get_balance"](p, "SOL") == legacy["SOL"]["balanceAfter"]
    sol_address = legacy["SOL"]["vault"]
    expect(p.locator("#hero-caption")).to_have_text(sol_address[:6] + "…" + sol_address[-5:])
    selector.select_option("base")
    qa["click"](p, "Unlock reserve")
    qa["visible"](p, "Deposit")
    address = vaults["deposits"]["ETH"]["vault"]
    expect(p.locator("#hero-caption")).to_have_text(address[:6] + "…" + address[-5:])
    for asset, value in [("ETH", "0.00002 ETH"), ("USDC", "0.013 USDC")]:
        assert qa["get_balance"](p, asset) == value
        qa["click"](p, "Withdraw")
        p.get_by_label("Asset", exact=True).select_option(asset)
        p.get_by_label("Recipient address").fill(sol_address)
        p.get_by_label("Amount in " + asset).fill("0.000001")
        qa["click"](p, "Review withdrawal")
        expect(p.locator("#sheet-error")).to_contain_text("valid Base Sepolia address")
        qa["click"](p, "Use test recipient")
        qa["click"](p, "Review withdrawal")
        expect(p.locator("#sheet")).to_contain_text(vaults["withdrawals"][asset]["to"])
        expect(p.locator("#sheet")).to_contain_text("Recipient on Base Sepolia")
        qa["click"](p, "Back")
        expect(p.get_by_label("Amount in " + asset)).to_have_value("0.000001")
        qa["click"](p, "Close dialog")
    selector.select_option("solana")
    qa["click"](p, "Unlock reserve")
    qa["visible"](p, "Deposit")
    expect(p.locator("#hero-caption")).to_have_text(sol_address[:6] + "…" + sol_address[-5:])
    assert qa["get_balance"](p, "USDC") == legacy["USDC"]["balanceAfter"]
    browser.close()
print(
    "Fresh profile recovered both reserves and post-withdrawal balances with one code. Both network switches unlocked with the same passkey. Invalid network addresses rejected for both Base assets."
)
