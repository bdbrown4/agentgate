"""Ordered plugin ownership and revisions. Host callbacks are trusted application code."""

from __future__ import annotations

from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass
from threading import RLock
from typing import TYPE_CHECKING, Generic, TypeVar

if TYPE_CHECKING:
    from .gateway import AgentGateway as _PluginGateway
else:
    # The gateway imports the registry during initialization. Keep runtime
    # dataclass introspection independent of that import order.
    _PluginGateway = object

T = TypeVar("T")


class RegistryConflictError(ValueError):
    """A duplicate key retains the existing registration and owner."""

    def __init__(self, key, existing_owner, new_owner):
        super().__init__(
            f"{key!r} already belongs to {existing_owner!r}. Cannot register for {new_owner!r}."
        )
        self.key, self.existing_owner, self.new_owner = key, existing_owner, new_owner


class Registry(Generic[T]):
    """An insertion-ordered collection with atomic key registration and lookup."""

    def __init__(
        self, key_of: Callable[[T], str], validate=None, *, on_registered=None, on_unregistered=None
    ):
        self._key_of = key_of
        self._validate = validate
        self._on_register, self._on_remove = on_registered, on_unregistered
        self._items: dict[str, tuple[str, T]] = {}
        self._revision = 0
        self._lock = RLock()

    @property
    def revision(self):
        with self._lock:
            return self._revision

    def __len__(self):
        with self._lock:
            return len(self._items)

    def owner_of(self, key):
        with self._lock:
            row = self._items.get(key)
            return row[0] if row else None

    def has(self, key):
        with self._lock:
            return key in self._items

    def get(self, key):
        with self._lock:
            row = self._items.get(key)
            return row[1] if row else None

    def list(self) -> list[T]:
        with self._lock:
            return [item for _, item in self._items.values()]

    def _registrations(self):
        with self._lock:
            return list(self._items.items())

    def register(self, item: T, owner: str = "gateway") -> T:
        if self._validate:
            self._validate(item)
        key = self._key_of(item)
        if not key or not isinstance(key, str) or not owner:
            raise ValueError("An entry needs a key and an owner")
        with self._lock:
            if key in self._items:
                raise RegistryConflictError(key, self._items[key][0], owner)
            self._items[key] = owner, item
            self._revision += 1
        if self._on_register:
            self._on_register(item, owner)
        return item

    def unregister(self, key) -> bool:
        with self._lock:
            row = self._items.pop(key, None)
            if row is None:
                return False
            self._revision += 1
        if self._on_remove:
            self._on_remove(key, row[1])
        return True


class ToolProvider:
    """Read-only host view. Results are detached metadata, including private access declarations."""

    def __init__(self, registry, skill=False):
        self._registry, self._skill = registry, skill

    @property
    def revision(self):
        return self._registry.revision

    def __len__(self):
        return len(self._registry)

    def has(self, key):
        return self._registry.has(key)

    def owner_of(self, key):
        return self._registry.owner_of(key)

    def _copy(self, item):
        if self._skill:
            return deepcopy(item)
        doc = deepcopy(item.info)
        if item.scopes:
            doc["scopes"] = list(item.scopes)
        return doc

    def list(self):
        return [self._copy(entry) for entry in self._registry.list()]

    def get(self, key):
        entry = self._registry.get(key)
        return self._copy(entry) if entry else None


@dataclass(frozen=True)
class GatewayPlugin:
    name: str
    setup: Callable[[PluginApi], None]
    namespace: str = ""


@dataclass(frozen=True)
class PluginApi:
    gateway: _PluginGateway
    name: str
    namespace: str = ""

    def _key(self, key):
        return self.namespace + "__" + key if self.namespace else key

    def tool(self, name, **options):
        return self.gateway.tool(self._key(name), _owner=self.name, **options)

    def resource(self, uri, **options):
        return self.gateway.resource(uri, _owner=self.name, **options)

    def prompt(self, name, **options):
        return self.gateway.prompt(self._key(name), _owner=self.name, **options)

    def skill(self, skill):
        self.gateway.skill({**skill, "id": self._key(skill["id"])}, _owner=self.name)
