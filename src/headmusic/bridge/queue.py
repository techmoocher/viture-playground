"""The queue between the acquisition thread and the sender. It never blocks the producer."""
from __future__ import annotations

import threading
from collections import deque
from typing import Callable, Optional

from headmusic.bridge.stamper import Item, StampedSample


class SampleQueue:
    """Holds at most `limit` samples. When full, the OLDEST is dropped: the page sees a hole in `seq` and resets.

    Stream starts and ends are never dropped. Without a client nothing is kept and nothing counts as dropped.
    """

    def __init__(self, limit: int, wake: Callable[[], None] = lambda: None) -> None:
        if limit < 1:
            raise ValueError("limit must be at least 1")
        self.limit = limit
        self._wake = wake
        self._lock = threading.Lock()
        self._items: deque[Item] = deque()
        self._samples = 0
        self._open = False
        self.dropped = 0
        self.high_water = 0

    def open(self, first: Optional[Item] = None) -> None:
        """A client is there: start empty, with the current stream's start if one runs."""
        with self._lock:
            self._items.clear()
            self._samples = self.dropped = self.high_water = 0
            self._open = True
            if first is not None:
                self._items.append(first)

    def close(self) -> None:
        with self._lock:
            self._open = False
            self._items.clear()
            self._samples = 0

    def put(self, item: Item) -> None:
        with self._lock:
            if not self._open:
                return
            if isinstance(item, StampedSample):
                if self._samples == self.limit:
                    self._drop_oldest_sample()
                self._samples += 1
                self.high_water = max(self.high_water, self._samples)
            self._items.append(item)
        self._wake()

    def take(self, max_samples: int) -> list[Item]:
        """The oldest items in order, with at most `max_samples` samples among them."""
        out: list[Item] = []
        with self._lock:
            while self._items:
                if isinstance(self._items[0], StampedSample):
                    if max_samples <= 0:
                        break
                    max_samples -= 1
                    self._samples -= 1
                out.append(self._items.popleft())
        return out

    def _drop_oldest_sample(self) -> None:
        for i, x in enumerate(self._items):  # at the front, or right behind a stream start or end
            if isinstance(x, StampedSample):
                del self._items[i]
                break
        self._samples -= 1
        self.dropped += 1

    def __len__(self) -> int:
        with self._lock:
            return self._samples
