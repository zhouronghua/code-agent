#!/usr/bin/env python3
"""Pack the code-agent portable ELF.

Layout of the produced file:

    [launcher ELF][payload][trailer]

payload  = repeated entries: u32 name_len | name | u64 raw_len | u64 comp_len | zlib(comp)
trailer  = b"CAELF001" | u64 payload_len | u64 build_id      (24 bytes, little endian)

Usage:
    pack-portable.py <launcher-elf> <output> name=path [name=path ...]
"""
import os
import struct
import sys
import time
import zlib

MAGIC = b"CAELF001"


def main(argv):
    if len(argv) < 4:
        sys.stderr.write(__doc__)
        return 2
    launcher, out = argv[1], argv[2]
    pairs = argv[3:]

    payload = bytearray()
    for pair in pairs:
        if "=" not in pair:
            sys.stderr.write("error: expected name=path, got %r\n" % pair)
            return 2
        name, path = pair.split("=", 1)
        with open(path, "rb") as fh:
            raw = fh.read()
        comp = zlib.compress(raw, 9)
        payload += struct.pack("<I", len(name))
        payload += name.encode("utf-8")
        payload += struct.pack("<QQ", len(raw), len(comp))
        payload += comp
        sys.stderr.write("  packed %-22s %8.1f KB -> %8.1f KB\n"
                         % (name, len(raw) / 1024.0, len(comp) / 1024.0))

    with open(launcher, "rb") as fh:
        head = fh.read()

    build_id = int(time.time())
    with open(out, "wb") as fh:
        fh.write(head)
        fh.write(payload)
        fh.write(MAGIC + struct.pack("<QQ", len(payload), build_id))
    os.chmod(out, 0o755)
    sys.stderr.write("  launcher %8.1f KB + payload %8.1f KB -> %s\n"
                     % (len(head) / 1024.0, len(payload) / 1024.0, out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
