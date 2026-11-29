#!/usr/bin/env python3
"""Capability check for the OpenAI-compatible (for example Open WebUI) models the job pipeline would use.

Reads the API key from the macOS Keychain (service "otium.model", stored by
scripts/model-key-setup.sh) and never prints it.

Tests:
  1. Tool calling            - main-model, fast-model, vision-model
  2. Tool round trip         - main-model gets a tool result back and must answer from it
  3. Image input             - which models can see a generated two-colour image
  4. Image + tool together   - can vision-model see AND call a tool in one turn
  5. Parallel load           - N simultaneous small main-model requests (default 5)

Usage:  python3 -I scripts/model-test.py [--parallel N] [--base URL]
Only the Python standard library is used.
"""
import argparse
import base64
import json
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor

DEFAULT_BASE = "https://chat-1.ki-awz.iisys.de/api/v1"
SERVICE = "otium.model"
MODELS = ["main-model", "fast-model", "vision-model"]

WEATHER_TOOL = {
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Get the current weather for a city",
        "parameters": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"],
        },
    },
}
COLOUR_TOOL = {
    "type": "function",
    "function": {
        "name": "report_colours",
        "description": "Report the colour of the left half and the right half of the image",
        "parameters": {
            "type": "object",
            "properties": {
                "left": {"type": "string"},
                "right": {"type": "string"},
            },
            "required": ["left", "right"],
        },
    },
}


def get_key() -> str:
    try:
        out = subprocess.run(
            ["security", "find-generic-password", "-s", SERVICE, "-w"],
            capture_output=True, text=True, check=True,
        )
    except subprocess.CalledProcessError:
        sys.exit(f"No Keychain item '{SERVICE}'. Run: bash scripts/model-key-setup.sh")
    return out.stdout.strip()


def make_png(w: int = 96, h: int = 64) -> str:
    """Left half red, right half blue. Returns a data URL."""
    rows = b""
    for _ in range(h):
        row = b"\x00"
        for x in range(w):
            row += b"\xff\x00\x00" if x < w // 2 else b"\x00\x00\xff"
        rows += row

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows))
        + chunk(b"IEND", b"")
    )
    return "data:image/png;base64," + base64.b64encode(png).decode()


class Client:
    def __init__(self, base: str, key: str):
        self.base = base.rstrip("/")
        self.key = key

    def chat(self, payload: dict, timeout: int = 180):
        req = urllib.request.Request(
            self.base + "/chat/completions",
            data=json.dumps(payload).encode(),
            headers={"Authorization": f"Bearer {self.key}", "Content-Type": "application/json"},
            method="POST",
        )
        t0 = time.monotonic()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                body = r.read().decode()
                status = r.status
        except urllib.error.HTTPError as e:
            body, status = e.read().decode(errors="replace"), e.code
        except Exception as e:  # timeout, DNS, TLS
            return 0, {"error": repr(e)}, time.monotonic() - t0
        dt = time.monotonic() - t0
        try:
            return status, json.loads(body), dt
        except json.JSONDecodeError:
            return status, {"raw": body[:300]}, dt


def msg_of(resp: dict) -> dict:
    try:
        return resp["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        return {}


def short(resp: dict) -> str:
    return json.dumps(resp)[:300]


results = []


def record(test: str, model: str, ok: bool, detail: str, dt: float):
    results.append((test, model, "PASS" if ok else "FAIL", f"{dt:5.1f}s", detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {test:<16} {model:<12} {dt:5.1f}s  {detail}")


def test_tools(c: Client, model: str):
    st, r, dt = c.chat({
        "model": model,
        "messages": [{"role": "user", "content": "What is the weather in Hof?"}],
        "tools": [WEATHER_TOOL],
    })
    calls = msg_of(r).get("tool_calls") or []
    ok = st == 200 and any(tc.get("function", {}).get("name") == "get_weather" for tc in calls)
    detail = calls[0]["function"]["arguments"] if ok else f"HTTP {st} {short(r)}"
    record("tool call", model, ok, detail, dt)


def test_round_trip(c: Client, model: str):
    messages = [{"role": "user", "content": "What is the weather in Hof? Use the tool."}]
    st, r, dt1 = c.chat({"model": model, "messages": messages, "tools": [WEATHER_TOOL]})
    m = msg_of(r)
    calls = m.get("tool_calls") or []
    if st != 200 or not calls:
        record("tool round trip", model, False, f"no tool call: HTTP {st} {short(r)}", dt1)
        return
    messages.append({"role": "assistant", "content": m.get("content") or "", "tool_calls": calls})
    messages.append({
        "role": "tool",
        "tool_call_id": calls[0]["id"],
        "content": json.dumps({"city": "Hof", "temp_c": 7, "condition": "light rain"}),
    })
    st, r, dt2 = c.chat({"model": model, "messages": messages, "tools": [WEATHER_TOOL]})
    text = (msg_of(r).get("content") or "").lower()
    ok = st == 200 and "7" in text and "rain" in text
    record("tool round trip", model, ok, text[:120].replace("\n", " ") if st == 200 else f"HTTP {st} {short(r)}", dt1 + dt2)


def test_image(c: Client, model: str, img: str):
    st, r, dt = c.chat({
        "model": model,
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": "What colour is the left half and the right half of this image? Answer in one short line."},
            {"type": "image_url", "image_url": {"url": img}},
        ]}],
    })
    text = (msg_of(r).get("content") or "").lower()
    ok = st == 200 and "red" in text and "blue" in text
    record("image input", model, ok, text[:120].replace("\n", " ") if st == 200 else f"HTTP {st} {short(r)}", dt)


def test_image_tool(c: Client, model: str, img: str):
    st, r, dt = c.chat({
        "model": model,
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": "Look at the image and report the colours using the report_colours tool."},
            {"type": "image_url", "image_url": {"url": img}},
        ]}],
        "tools": [COLOUR_TOOL],
    })
    calls = msg_of(r).get("tool_calls") or []
    args = calls[0]["function"]["arguments"].lower() if calls else ""
    ok = st == 200 and "red" in args and "blue" in args
    record("image + tool", model, ok, args[:120] if calls else f"HTTP {st} {short(r)}", dt)


def test_parallel(c: Client, n: int):
    def one(i):
        return c.chat({
            "model": "main-model",
            "messages": [{"role": "user", "content": f"Reply with only the number {i}."}],
            "max_tokens": 20,
        }, timeout=240)

    t0 = time.monotonic()
    with ThreadPoolExecutor(max_workers=n) as ex:
        outs = list(ex.map(one, range(n)))
    wall = time.monotonic() - t0
    statuses = [st for st, _, _ in outs]
    lat = sorted(dt for _, _, dt in outs)
    ok = all(s == 200 for s in statuses)
    detail = f"{n} parallel, statuses={sorted(set(statuses))}, latency min/med/max={lat[0]:.1f}/{lat[len(lat)//2]:.1f}/{lat[-1]:.1f}s"
    record("parallel", "main-model", ok, detail, wall)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--parallel", type=int, default=5)
    ap.add_argument("--base", default=DEFAULT_BASE)
    args = ap.parse_args()

    c = Client(args.base, get_key())
    img = make_png()

    print(f"Base URL: {c.base}\n")
    for m in MODELS:
        test_tools(c, m)
    test_round_trip(c, "main-model")
    for m in MODELS:
        test_image(c, m, img)
    test_image_tool(c, "vision-model", img)
    test_parallel(c, args.parallel)

    print("\nSummary")
    for row in results:
        print("  " + " | ".join(row[:4]))


if __name__ == "__main__":
    main()
