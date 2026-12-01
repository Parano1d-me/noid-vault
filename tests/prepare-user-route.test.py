import importlib.util, json, os, pathlib, tempfile, threading, urllib.request
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
os.environ["NOID_BASE_PROFILE"] = "mainnet"
path = pathlib.Path("multichain/phone/server.py")
spec = importlib.util.spec_from_file_location("noid_test_server", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
def fake_chain(mode, data, job=None):
    assert mode == "prepare-user-proof"
    assert job is not None
    return SimpleNamespace(returncode=0, stdout=json.dumps({"calls":[{"to":"synthetic","data":"0x"}],"initialized":True}), stderr="")
module.call_chain = fake_chain
with tempfile.TemporaryDirectory() as directory:
    module.JOBS = pathlib.Path(directory)
    threading.Thread(target=module.worker, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", 0), module.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:" + str(server.server_port)
    headers = {"Host": "vault.parano1d.me", "Origin":"https://vault.parano1d.me", "Content-Type":"application/json"}
    def post(mode, data):
        req=urllib.request.Request(base+"/api/mainnet/"+mode,data=json.dumps(data).encode(),headers=headers,method="POST")
        with urllib.request.urlopen(req,timeout=5) as res: return json.load(res)
    id_="12"*16
    result=post("prepare-user-proof",{"chain":"base-mainnet","id":id_,"commitment":"34"*32,"asset":"ETH","nonce":"0","expiry":"10","amount":"1","request":"56"*32,"context":"78"*32,"proof":"synthetic","vault":"synthetic","to":"synthetic","relayer":"synthetic"})
    assert result == {"id":id_}
    module.QUEUE.join()
    status=post("status",{"chain":"base-mainnet","id":id_})
    assert status["state"]=="confirmed" and status["calls"]==[{"to":"synthetic","data":"0x"}]
    server.shutdown()
print("PASS: synthetic prepare job accepted and result retrievable without a signer")
