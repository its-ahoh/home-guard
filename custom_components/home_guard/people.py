"""Who may do what: a role for each Home Assistant account, and PINs for shared screens."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import hashlib
import hmac
import re
import secrets
import time
from typing import Any

from homeassistant.auth.models import User
from homeassistant.core import HomeAssistant

from .const import MAX_NAME

# owner: controls everything. member: arms, and disarms with one tap. shared: arms, and needs a PIN to disarm.
OWNER = "owner"
MEMBER = "member"
SHARED = "shared"
ROLES = [OWNER, MEMBER, SHARED]

LOCKOUT_AFTER = 5  # wrong PINs within 5 minutes
WRONG_SECONDS = 5 * 60
LOCKOUT_SECONDS = 60


class Refused(Exception):
    """Not allowed, or not possible now. The message is for the person."""

    def __init__(self, message: str, code: str = "refused") -> None:
        super().__init__(message)
        self.code = code


def clean_name(name: str) -> str:
    clean = name.strip()[:MAX_NAME]
    if not clean:
        raise Refused("Enter a name")
    return clean


def _scrypt(pin: str, salt: bytes) -> bytes:
    return hashlib.scrypt(pin.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)


def hash_pin(pin: str) -> str:
    """Salt and hash, never the PIN itself."""
    if not re.fullmatch(r"[0-9]{4,8}", pin):
        raise Refused("PIN must be 4 to 8 digits")
    salt = secrets.token_bytes(16)
    return f"{salt.hex()}:{_scrypt(pin, salt).hex()}"


def check_pin(pin: str, stored: str) -> bool:
    salt, _, expected = stored.partition(":")
    return hmac.compare_digest(_scrypt(pin, bytes.fromhex(salt)), bytes.fromhex(expected))


class People:
    def __init__(self, hass: HomeAssistant, on_change: Callable[[], None], now: Callable[[], float] = time.time) -> None:
        self._hass = hass
        self._on_change = on_change
        self._now = now
        self.roles: dict[str, str] = {}  # only the ones an owner has chosen
        self.pins: list[dict[str, Any]] = []  # name, hash, until (seconds since 1970, or None)
        self._pin_lock = asyncio.Lock()  # one try at a time, or many at once would get around the lockout
        self._wrong: list[float] = []
        self._locked_until = 0.0

    # ---------- roles ----------

    async def list(self) -> list[tuple[User, str]]:
        """Everybody with an account, and their role. There is always an owner.

        Administrators of Home Assistant can change everything anyway, so they start as owners.
        """
        users = [u for u in await self._hass.auth.async_get_users() if u.is_active and not u.system_generated]
        roles = {u.id: self.roles.get(u.id, OWNER if u.is_admin else MEMBER) for u in users}
        if users and OWNER not in roles.values():
            best = min(users, key=lambda u: (not u.is_owner, not u.is_admin, roles[u.id] == SHARED))
            roles[best.id] = OWNER
        return [(u, roles[u.id]) for u in users]

    async def find(self, user_id: str) -> tuple[str | None, str]:
        """Name and role. An account that isn't a person's gets the least."""
        for user, role in await self.list():
            if user.id == user_id:
                return user.name, role
        return None, SHARED

    async def set_role(self, user_id: str, role: str, next_owner: str | None = None) -> None:
        """Changes a role. The only owner has to name the next one, who is a member now."""
        roles = {u.id: r for u, r in await self.list()}
        if user_id not in roles or role not in ROLES:
            raise Refused("Unknown person or role")
        if next_owner is not None:
            if roles.get(next_owner) != MEMBER or next_owner == user_id:
                raise Refused("Choose a member as the next owner")
            roles[next_owner] = OWNER
        roles[user_id] = role
        if OWNER not in roles.values():
            raise Refused("This is the only owner. Make somebody else an owner first.")
        self.roles = roles
        self._on_change()

    # ---------- PINs ----------

    async def name_for_pin(self, pin: str) -> str:
        """Whose PIN this is. Too many wrong ones block all PINs for a minute."""
        async with self._pin_lock:
            if self._now() < self._locked_until:
                raise Refused("Too many wrong PINs. Try again in a minute.", "locked")
            valid = [p for p in self.pins if p["until"] is None or p["until"] > self._now()]
            if name := await self._hass.async_add_executor_job(_owner_of, pin, valid):
                self._wrong = []
                return name
            now = self._now()
            self._wrong = [*(t for t in self._wrong if now - t < WRONG_SECONDS), now]
            if len(self._wrong) >= LOCKOUT_AFTER:
                self._locked_until = now + LOCKOUT_SECONDS
                self._wrong = []
            raise Refused("Wrong PIN", "wrong_pin")

    async def save_pin(self, current: str | None, changes: dict[str, Any]) -> None:
        """Adds a PIN, or changes the one called `current`. `changes`: name, pin, until (None: forever)."""
        async with self._pin_lock:
            old = next((p for p in self.pins if p["name"] == current), None)
            if current is not None and not old:
                raise Refused("Unknown PIN")
            others = [p for p in self.pins if p is not old]
            new = {"until": None, **(old or {}), **{k: changes[k] for k in ("name", "until") if k in changes}}
            new["name"] = clean_name(new.get("name", ""))
            if any(p["name"] == new["name"] for p in others):
                raise Refused("This name is taken")
            pin = changes.get("pin")
            if pin or not old:
                new["hash"] = await self._hass.async_add_executor_job(hash_pin, pin or "")
                # The PIN decides whose name goes in the history and when it expires, so no two may be the same
                if await self._hass.async_add_executor_job(_owner_of, pin, others):
                    raise Refused("This PIN is taken")
            self.pins = [new if p is old else p for p in self.pins] if old else [*self.pins, new]
        self._on_change()

    async def remove_pin(self, name: str) -> None:
        async with self._pin_lock:
            self.pins = [p for p in self.pins if p["name"] != name]
        self._on_change()


def _owner_of(pin: str, pins: list[dict[str, Any]]) -> str | None:
    return next((p["name"] for p in pins if check_pin(pin, p["hash"])), None)
