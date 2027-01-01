import { createReadStream, existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Connect, type Plugin } from 'vite';

/** SharedArrayBuffer, which the SDK's WASM threads need, exists only on a cross-origin isolated page. */
const ISOLATION = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

const SDK_FILES: Readonly<Record<string, string>> = {
  'glasses.js': 'text/javascript', 'glasses-api.js': 'text/javascript', 'glasses.wasm': 'application/wasm',
};

/** Serves the separately obtained SDK from the git-ignored vendor folder. It never becomes part of a build. */
function vitureSdk(): Plugin {
  const dir = new URL('../vendor/viture-web/', import.meta.url);
  const serve: Connect.NextHandleFunction = (req: IncomingMessage, res: ServerResponse, next) => {
    const name = /^\/viture-sdk\/([^?]*)/.exec(req.url ?? '')?.[1];
    if (name === undefined) return next();
    const type = SDK_FILES[name];
    const file = type && fileURLToPath(new URL(name, dir));
    if (!file || !existsSync(file)) {
      res.statusCode = 404;
      return void res.end('VITURE Web SDK file not found: run scripts/setup_web_sdk.py');
    }
    for (const [k, v] of Object.entries({ ...ISOLATION, 'Content-Type': type, 'Cache-Control': 'no-store' })) res.setHeader(k, v);
    createReadStream(file).pipe(res);
  };
  return {
    name: 'viture-sdk',
    configureServer: (s) => void s.middlewares.use(serve),
    configurePreviewServer: (s) => void s.middlewares.use(serve),
  };
}

export default defineConfig({
  plugins: [vitureSdk()],
  // localhost only: the SDK licence does not allow serving it to others, and WebHID needs a secure context.
  server: { host: 'localhost', port: 5173, strictPort: true, headers: ISOLATION },
  preview: { host: 'localhost', port: 4173, strictPort: true, headers: ISOLATION },
  build: { target: 'chrome120', chunkSizeWarningLimit: 700 },
});
