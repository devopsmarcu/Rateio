import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initDb } from './src/core/db.js';
import { S } from './src/core/state.js';
import { agruparParcelas, projetarGrupo, verGrupo } from './src/features/parcelas.js';

const registro = (id, mes, numero, total, valor, grupo = null) => ({
  id, mes_referencia: mes, banco_id: 1, banco: 'Banco',
  descricao: `Loja Parcela ${numero}/${total}`,
  valor, n_parcelas: grupo ? total : null,
  parcela_atual: grupo ? numero : null, grupo_parcela_id: grupo, recorrente: 0
});

test('projeta o cronograma pela posição real da parcela e conserva os valores importados', () => {
  const grupos = agruparParcelas([
    registro(1, '2026-12', 3, 5, 100, 'a'),
    registro(2, '2027-01', 4, 5, 99.99, 'a')
  ]);
  const p = projetarGrupo(grupos.get('grupo:a'), '2026-12');
  assert.equal(p.etapa, 3);
  assert.equal(p.restantes, 2);
  assert.equal(p.futuro, 199.99);
  assert.equal(p.totalEstimado, 499.99);
  assert.deepEqual(p.cronograma.map(item => [item.mes, item.numero, !!item.importado]), [
    ['2026-10', 1, false], ['2026-11', 2, false], ['2026-12', 3, true],
    ['2027-01', 4, true], ['2027-02', 5, false]
  ]);
});

test('reconhece a última parcela mesmo com meses anteriores ausentes', () => {
  const grupos = agruparParcelas([registro(1, '2026-12', 3, 3, 100, 'a')]);
  const p = projetarGrupo(grupos.get('grupo:a'), '2026-12');
  assert.equal(p.etapa, 3);
  assert.equal(p.restantes, 0);
  assert.equal(p.futuro, 0);
});

test('recupera parcelas antigas e só combina grupos com correspondência única', () => {
  const grupos = agruparParcelas([
    registro(1, '2026-11', 2, 4, 20, 'a'),
    registro(2, '2026-12', 3, 4, 20),
    registro(3, '2026-11', 2, 4, 50, 'b'),
    registro(4, '2026-11', 2, 4, 50, 'c'),
    registro(5, '2026-12', 3, 4, 50),
    registro(6, '2026-12', 2, 6, 30),
    registro(7, '2027-01', 3, 6, 30)
  ]);
  assert.deepEqual(grupos.get('grupo:a').parcelas.map(p => p.id), [1, 2]);
  assert.deepEqual(grupos.get('lancamento:5').parcelas.map(p => p.id), [5]);
  const legado = [...grupos.values()].find(g => g.chave.startsWith('legado:'));
  assert.deepEqual(legado.parcelas.map(p => p.id), [6, 7]);
});

test('abre os detalhes por chave, exibe as competências e distingue registros de previsões', async t => {
  const originalWorker = globalThis.Worker;
  const originalMonth = S.mes;
  t.after(() => { globalThis.Worker = originalWorker; S.mes = originalMonth; });
  globalThis.Worker = class {
    postMessage({ id }) {
      this.onmessage({ data: { id, r: { rows: [registro(1, '2026-12', 3, 4, 20, 'a')] } } });
    }
  };
  initDb();
  S.mes = '2026-12';
  const html = await verGrupo('grupo:a');
  assert.match(html, /Outubro de 2026 · 1\/4/);
  assert.match(html, /Dezembro de 2026 · 3\/4[\s\S]*?Importado/);
  assert.match(html, /Janeiro de 2027 · 4\/4[\s\S]*?Previsto/);
  assert.match(html, /data-a="closesheet"/);
});
