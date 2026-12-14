"""Python plugin fixture for the C09 work order.

The same local binding is used from a second language on purpose: PROTOCOL.md
section 6 asks an implementation to align value digests, error replies, cancel,
pause, process interruption and original operation reconciliation across
languages. This fixture speaks the standard stream binding directly - one JSON
object per line, UTF-8, LF terminated - and produces the same artifact shape as
the Node fixture.

No machine path is written here: the workspace root is the process working
directory, and every location in a message is a forward slash relative path.
"""

import hashlib
import json
import os
import sys
import time

MODE = os.environ.get("MAHO_C09_MODE", "produce")
MANIFEST = os.environ.get("MAHO_C09_MANIFEST", "sha256:" + "0" * 64)
ENVIRONMENT = os.environ.get("MAHO_C09_ENVIRONMENT", "sha256:" + "1" * 64)
OFFERED_FRAME_BYTES = int(os.environ.get("MAHO_C09_MAX_FRAME_BYTES", "65536"))

TYPE_DIGEST = "sha256:" + hashlib.sha256("c09.text".encode("utf-8")).hexdigest()


def duplicate_rejecting_object(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise ValueError("duplicate member " + key)
        seen[key] = value
    return seen


def read_message():
    line = sys.stdin.buffer.readline()
    if not line:
        return None
    return json.loads(line.decode("utf-8"), object_pairs_hook=duplicate_rejecting_object)


def send(message):
    payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(payload + b"\n")
    sys.stdout.buffer.flush()


def send_result(request_id, result):
    send({"jsonrpc": "2.0", "id": request_id, "result": result})


def send_error(request_id, code, message):
    send({"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})


def notify_progress(attempt_id, completed, total, message):
    send(
        {
            "jsonrpc": "2.0",
            "method": "progress",
            "params": {
                "attemptId": attempt_id,
                "completed": completed,
                "total": total,
                "message": message,
            },
        }
    )


def absolute_of(relative_path):
    return os.path.join(os.getcwd(), *relative_path.split("/"))


def sha256_of(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def produce(request):
    workspace = request["workspace"]
    mount = workspace["inputs"][0]
    with open(absolute_of(mount["relativePath"]), "rb") as handle:
        source = handle.read()
    attempt_id = workspace["attemptId"]
    notify_progress(attempt_id, 1, 3, "读取输入")
    output = ("回显 " + mount["content"] + " " + source.decode("utf-8")).encode("utf-8")
    content = sha256_of(output)
    relative_path = workspace["staging"] + "/sha256/" + content[len("sha256:") :]
    target = absolute_of(relative_path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "wb") as handle:
        handle.write(output)
    notify_progress(attempt_id, 2, 3, "写入暂存")
    reference = {
        "content": content,
        "bytes": len(output),
        "dependencies": sorted([mount["content"]]),
    }
    value = {
        "type": {"id": "c09.text", "version": "1.0.0", "digest": TYPE_DIGEST},
        "storageType": "Artifact",
        "artifact": reference,
    }
    return {"statusType": "Produced", "outputs": {"result": value}, "diagnostics": [], "artifacts": [reference]}


def main():
    sys.stderr.write("maho c09 python worker: single stream binding ready\n")
    sys.stderr.flush()
    while True:
        try:
            message = read_message()
        except ValueError as error:
            send_error(None, -32700, str(error))
            return 1
        if message is None:
            return 0
        method = message.get("method")
        request_id = message.get("id")
        if method == "hello":
            params = message.get("params", {})
            offered = int(params.get("maxFrameBytes", OFFERED_FRAME_BYTES))
            send_result(
                request_id,
                {
                    "protocol": "studio.operator/1.0",
                    "features": [],
                    "maxFrameBytes": min(offered, OFFERED_FRAME_BYTES),
                    "manifest": MANIFEST,
                },
            )
            continue
        if method == "probe":
            send_result(
                request_id,
                {
                    "offerId": message["params"]["offerId"],
                    "availabilityType": "Ready",
                    "environment": ENVIRONMENT,
                    "diagnostics": [],
                },
            )
            continue
        if method == "execute":
            time.sleep(float(os.environ.get("MAHO_C09_DELAY_SECONDS", "0")))
            send_result(request_id, produce(message["params"]))
            continue
        if method in ("suspend", "cancel"):
            send_result(request_id, {"received": True})
            continue
        if method == "reconcile":
            send_result(request_id, {"statusType": "Unknown", "diagnostics": []})
            continue
        send_error(request_id, -32601, "unknown method " + str(method))


if __name__ == "__main__":
    sys.exit(main())
