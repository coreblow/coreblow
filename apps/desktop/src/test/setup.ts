/**
 * Shared Vitest setup for CoreBlow Studio Desktop.
 *
 * Node 26+ exposes an experimental `localStorage` getter that resolves to
 * `undefined` when `--localstorage-file` is omitted, overriding jsdom's default
 * Storage instance. Provide a compliant in-memory Storage shim whenever
 * `localStorage` is unavailable or incomplete.
 */
function createInMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length(): number {
      return store.size;
    },
    clear(): void {
      store.clear();
    },
    getItem(key: string): string | null {
      const normalized = String(key);
      return store.has(normalized) ? (store.get(normalized) ?? null) : null;
    },
    key(index: number): string | null {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string): void {
      store.delete(String(key));
    },
    setItem(key: string, value: string): void {
      store.set(String(key), String(value));
    },
  };
}

function hasValidStorage(candidate: unknown): candidate is Storage {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const storage = candidate as Partial<Storage>;
  return (
    typeof storage.clear === "function" &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

function installStorageFallbackIfNeeded(): void {
  let existing: unknown;
  try {
    existing = globalThis.localStorage;
  } catch {
    existing = undefined;
  }
  if (hasValidStorage(existing)) {
    return;
  }

  const memoryStorage = createInMemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: memoryStorage,
  });

  if (typeof window !== "undefined" && window !== globalThis) {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      writable: true,
      value: memoryStorage,
    });
  }
}

installStorageFallbackIfNeeded();
