import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('./sw.js', import.meta.url), 'utf8');

function loadWorker(scope, cache, fetchAsset) {
  let skippedWaiting = false;
  const self = {
    registration: { scope },
    skipWaiting() { skippedWaiting = true; }
  };
  runInNewContext(script, {
    self, URL, Response, Headers,
    location: new URL(scope),
    caches: { open: async () => cache },
    fetch: fetchAsset
  });
  return {
    install() {
      let completion;
      self.oninstall({ waitUntil(promise) { completion = promise; } });
      return completion;
    },
    request(file) {
      let response;
      self.onfetch({
        request: { method: 'GET', url: new URL(file, scope).href },
        respondWith(promise) { response = promise; }
      });
      return response;
    },
    skippedWaiting: () => skippedWaiting
  };
}

test('a instalação coloca os módulos de importação no cache e permite carregá-los offline', async () => {
  const scope = 'https://example.test/rateio/';
  const assets = new Map();
  const worker = loadWorker(scope, {
    async addAll(files) {
      for (const file of files) {
        assert.ok(existsSync(new URL(file, import.meta.url)), `Arquivo ausente: ${file}`);
        assets.set(new URL(file, scope).href, file);
      }
    },
    async match(request) {
      const asset = assets.get(request.url);
      return asset && new Response(asset);
    }
  }, async () => { throw Error('offline'); });

  await worker.install();
  assert.ok(worker.skippedWaiting());
  for (const file of ['src/features/importacao/parse.js', 'src/features/importacao/view.js']) {
    assert.equal(await (await worker.request(file)).text(), file);
  }
});

test('uma falha no cache impede a ativação imediata da nova versão', async () => {
  const worker = loadWorker('https://example.test/', {
    async addAll() { throw Error('arquivo indisponível'); }
  });

  await assert.rejects(worker.install(), /arquivo indisponível/);
  assert.equal(worker.skippedWaiting(), false);
});

for (const scope of ['https://example.test/', 'https://example.test/rateio/']) {
  test(`a ponte OAuth fica sem COOP e COEP em ${new URL(scope).pathname}`, async () => {
    const worker = loadWorker(scope, {
      async match() { return new Response('cache'); }
    }, async () => { throw Error('offline'); });

    for (const file of ['oauth.html?state=teste', 'oauth-relay.js']) {
      const { headers } = await worker.request(file);
      assert.equal(headers.get('Cross-Origin-Opener-Policy'), null);
      assert.equal(headers.get('Cross-Origin-Embedder-Policy'), null);
    }

    const { headers } = await worker.request('index.html');
    assert.equal(headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
    assert.equal(headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
  });
}
