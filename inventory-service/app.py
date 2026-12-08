import json
import logging
import os
import random
import time
from datetime import datetime, timezone
from fastapi import FastAPI, HTTPException, Query

app = FastAPI(title="inventory-service")

STOCK = {
    "laptop": 25,
    "monitor": 40,
    "keyboard": 100,
}


def log(level: str, message: str, **extra):
    payload = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "level": level,
        "service": "inventory-service",
        "message": message,
        **extra,
    }
    print(json.dumps(payload), flush=True)


@app.get("/health")
def health():
    return {"status": "ok", "service": "inventory-service"}


@app.get("/inventory")
def get_inventory():
    log("INFO", "Listing inventory", items=len(STOCK))
    return {"stock": STOCK}


@app.get("/reserve")
def reserve(
    item: str = Query(default="laptop"),
    qty: int = Query(default=1, ge=1),
):
    # Small jitter to make PurePath timings realistic
    jitter_ms = random.randint(20, 120)
    time.sleep(jitter_ms / 1000.0)

    if item not in STOCK:
        log("WARN", "Item not found in inventory", item=item, qty=qty)
        raise HTTPException(status_code=404, detail=f"Item '{item}' not found")

    if STOCK[item] < qty:
        log("WARN", "Insufficient stock", item=item, requested=qty, available=STOCK[item])
        raise HTTPException(status_code=409, detail=f"Insufficient stock for '{item}'")

    STOCK[item] -= qty
    log("INFO", "Stock reserved", item=item, qty=qty, remaining=STOCK[item], jitterMs=jitter_ms)
    return {"item": item, "reserved": qty, "remaining": STOCK[item], "jitterMs": jitter_ms}
