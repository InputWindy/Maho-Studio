# Independent standard-library recomputation of the C19 random vectors.
# Usage: python vector-recompute.py <request.json>
#
# The request carries only the public inputs; the expected values are never
# passed in. The byte encoding below is the normative specification in
# docs/implementation/C19.md, section 3. No third-party module is used.

import hashlib
import hmac
import json
import math
import struct
import sys

ALGO = "studio.random.hkdf-sha256-counter/1.0"
SALT = (ALGO + "/salt").encode("utf-8")
INFO = (ALGO + "/info").encode("utf-8")
TWO_POW_53 = 9007199254740992.0
TWO_POW_64 = 1 << 64
MAX_ATTEMPTS = 16
MIN_NORMAL_UNIFORM = 2.0 ** -53


def u32(value):
    return struct.pack(">I", value)


def u64(value):
    return struct.pack(">Q", value)


def length_prefixed(text):
    encoded = text.encode("utf-8")
    return u32(len(encoded)) + encoded


def identity_bytes(identity):
    fields = (
        identity["algoVersion"],
        identity["projectSeed"],
        identity["regionId"],
        identity["instanceId"],
        identity["attributeId"],
    )
    return b"".join(length_prefixed(field) for field in fields)


def seed_bytes(identity):
    return hmac.new(SALT, identity_bytes(identity), hashlib.sha256).digest()


def block(identity, draw_index, suffix=b""):
    message = INFO + u64(draw_index) + suffix
    return hmac.new(seed_bytes(identity), message, hashlib.sha256).digest()


def uint64(identity, draw_index):
    return int.from_bytes(block(identity, draw_index)[0:8], "big")


def uint32(identity, draw_index):
    return int.from_bytes(block(identity, draw_index)[8:12], "big")


def unit_float(identity, draw_index):
    return (uint64(identity, draw_index) >> 11) / TWO_POW_53


def int_range(identity, min_value, max_value, draw_index):
    span = max_value - min_value + 1
    if span == 1:
        return min_value
    limit = TWO_POW_64 - (TWO_POW_64 % span)
    for attempt in range(MAX_ATTEMPTS):
        value = int.from_bytes(block(identity, draw_index, u32(attempt))[0:8], "big")
        if value < limit:
            return min_value + (value % span)
    raise RuntimeError("int range rejected too many times")


def normal(identity, draw_index):
    u1 = unit_float(identity, draw_index * 2)
    u2 = unit_float(identity, draw_index * 2 + 1)
    if u1 == 0.0:
        u1 = MIN_NORMAL_UNIFORM
    return math.sqrt(-2.0 * math.log(u1)) * math.cos(2.0 * math.pi * u2)


def float_bits(value):
    return struct.pack(">d", value).hex()


def main():
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        request = json.load(handle)
    results = []
    for vector in request["vectors"]:
        identity = vector["identity"]
        draw_index = vector["drawIndex"]
        results.append({
            "id": vector["id"],
            "seedHex": seed_bytes(identity).hex(),
            "seedDigest": "sha256:" + hashlib.sha256(seed_bytes(identity)).hexdigest(),
            "uint64": str(uint64(identity, draw_index)),
            "uint32": uint32(identity, draw_index),
            "unitFloatBits": float_bits(unit_float(identity, draw_index)),
            "unitFloat": unit_float(identity, draw_index),
            "intRangeValue": int_range(
                identity,
                vector["intRange"]["min"],
                vector["intRange"]["max"],
                draw_index,
            ),
            "normal": normal(identity, 0),
        })
    json.dump({"vectors": results}, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
