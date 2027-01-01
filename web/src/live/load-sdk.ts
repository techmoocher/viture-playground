/** Loads the user's own copy of the VITURE Web SDK on demand. Nothing here opens HID or touches the glasses. */
import type { SdkDevice, SdkRuntime } from './sdk-types.ts';

const BASE = '/viture-sdk/';
export const SDK_VERSION = '2.4.2';

interface Api { readonly GlassesDevice: new (module: unknown) => SdkDevice & { sdkVersion(): string } }

let loading: Promise<SdkRuntime> | null = null;

/** One WASM module per page. A failed load may be retried. */
export function loadSdk(): Promise<SdkRuntime> {
  return (loading ??= load().catch((e: unknown) => { loading = null; throw e; }));
}

async function load(): Promise<SdkRuntime> {
  const head = await fetch(`${BASE}glasses.js`, { method: 'HEAD' });
  // A static host may answer an unknown path with its index page.
  if (!head.ok || !head.headers.get('content-type')?.includes('javascript')) {
    throw new Error('VITURE Web SDK not found: put its zip in sdk/ and run scripts/setup_web_sdk.py');
  }
  await new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `${BASE}glasses.js`;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('glasses.js did not load'));
    document.head.append(s);
  });
  const factory = (globalThis as { GlassesModule?: () => Promise<unknown> }).GlassesModule;
  if (!factory) throw new Error('glasses.js did not define GlassesModule');
  const url = `${BASE}glasses-api.js`;
  const [module, api] = await Promise.all([factory(), import(/* @vite-ignore */ url) as Promise<Api>]);
  const version = new api.GlassesDevice(module).sdkVersion();
  if (!version.includes(SDK_VERSION)) throw new Error(`W0 covers Web SDK ${SDK_VERSION} only; this is ${version}`);
  return { version, createDevice: () => new api.GlassesDevice(module) };
}
