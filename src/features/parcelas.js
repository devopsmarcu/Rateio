// ==========================================================================
// Rateio de Faturas — Tela: Parcelas (Projeção de parcelas futuras e recorrências)
// ==========================================================================
import { S } from '../core/state.js';
import { esc, R, mesLabel, dataCurta } from '../core/format.js';
import { genUUID } from '../core/pix.js';
import { overlay, empty, monthSel, top, backBtn, ICO } from '../core/ui.js';
import { q, meses } from '../core/db.js';
import { norm, parc } from './rateio.js';

const mesNumero = mes => {
  const [ano, numero] = mes.split('-').map(Number);
  return ano * 12 + numero - 1;
};

const mesISO = numero => `${Math.floor(numero / 12)}-${String(numero % 12 + 1).padStart(2, '0')}`;

function agruparParcelas(rows) {
  const entradas = [];
  const candidatos = new Map();
  for (const row of rows) {
    const recorrente = Number(row.recorrente) === 1;
    const info = parc(row.descricao);
    const total = row.n_parcelas ?? info.t;
    const numero = row.parcela_atual ?? info.n;
    if (!recorrente && !(Number.isInteger(total) && total > 1)) continue;
    const posicao = Number.isInteger(numero) && numero >= 1 && numero <= total ? numero : null;
    if (!recorrente && !row.n_parcelas && !posicao) continue;

    const entrada = { ...row, recorrente, total, posicao };
    entradas.push(entrada);
    if (!recorrente && posicao) {
      // Sem um ID persistido, a competência da primeira parcela ajuda a
      // distinguir compras iguais que começaram em meses diferentes.
      entrada.assinatura = JSON.stringify([
        row.banco_id, info.k, total, mesNumero(row.mes_referencia) - posicao + 1, Math.round(row.valor * 100)
      ]);
      if (!candidatos.has(entrada.assinatura)) candidatos.set(entrada.assinatura, []);
      candidatos.get(entrada.assinatura).push(entrada);
    }
  }

  const chavesLegadas = new Map();
  for (const [assinatura, itens] of candidatos) {
    const ids = new Set(itens.map(item => item.grupo_parcela_id).filter(Boolean));
    const posicoes = new Set(itens.map(item => item.posicao));
    // Posições repetidas ou vários IDs indicam compras que podem ser distintas.
    if (ids.size > 1 || posicoes.size !== itens.length) continue;
    chavesLegadas.set(assinatura, ids.size ? `grupo:${ids.values().next().value}` : `legado:${assinatura}`);
  }

  const grupos = new Map();
  for (const row of entradas) {
    const chave = row.grupo_parcela_id ? `grupo:${row.grupo_parcela_id}`
      : row.recorrente ? `rec:${row.banco_id}:${norm(row.descricao)}`
        : chavesLegadas.get(row.assinatura) || `lancamento:${row.id}`;
    if (!grupos.has(chave)) {
      grupos.set(chave, {
        chave,
        idPersistido: chave.startsWith('grupo:') ? chave.slice('grupo:'.length) : null,
        recorrente: row.recorrente,
        banco: row.banco,
        descricao: row.descricao,
        total: row.total,
        parcelas: []
      });
    }
    const grupo = grupos.get(chave);
    grupo.parcelas.push({
      id: row.id,
      mes: row.mes_referencia,
      numero: row.posicao,
      valor: row.valor,
      vencimento: row.data_vencimento,
      importado: true
    });
  }
  return grupos;
}

async function carregarGrupos() {
  const { rows } = await q(`
    SELECT l.id, l.descricao, l.valor, l.n_parcelas, l.parcela_atual, l.grupo_parcela_id, l.recorrente,
           f.mes_referencia, f.banco_id, b.nome banco, f.data_vencimento
    FROM lancamentos l
    JOIN faturas f ON f.id = l.fatura_id
    JOIN bancos b ON b.id = f.banco_id
    WHERE l.n_parcelas IS NOT NULL OR l.recorrente = 1
       OR l.descricao LIKE '%/%' OR l.descricao LIKE '%parcela%'
    ORDER BY f.mes_referencia, l.id
  `);
  return agruparParcelas(rows);
}

function projetarGrupo(grupo, referencia) {
  const importadas = grupo.parcelas;
  const recentes = importadas.filter(p => p.mes <= referencia);
  const valor = (recentes.at(-1) ?? importadas[0]).valor;
  if (grupo.recorrente) {
    const porMes = new Map(importadas.map(p => [p.mes, p]));
    const inicio = mesNumero(referencia);
    const cronograma = Array.from({ length: 7 }, (_, i) => {
      const mes = mesISO(inicio + i);
      return porMes.get(mes) ?? { mes, valor };
    });
    return { valor, cronograma };
  }

  const porNumero = new Map(importadas.filter(p => p.numero).map(p => [p.numero, p]));
  const ancora = recentes.findLast(p => p.numero) ?? importadas.find(p => p.numero);
  if (!ancora) return { valor, cronograma: importadas, restantes: null, futuro: null, etapa: null };

  const inicio = mesNumero(ancora.mes) - ancora.numero + 1;
  const etapas = Array.from({ length: grupo.total }, (_, i) =>
    porNumero.get(i + 1) ?? { mes: mesISO(inicio + i), numero: i + 1, valor });
  const extras = importadas.filter(p => !p.numero || porNumero.get(p.numero) !== p);
  const futuras = etapas.filter(p => p.mes > referencia);
  return {
    valor,
    cronograma: [...etapas, ...extras],
    restantes: futuras.length,
    futuro: futuras.reduce((soma, p) => soma + Math.round(p.valor * 100), 0) / 100,
    totalEstimado: etapas.reduce((soma, p) => soma + Math.round(p.valor * 100), 0) / 100,
    etapa: etapas.findLast(p => p.mes <= referencia)?.numero ?? 0
  };
}

async function parcelas() {
  overlay(0);
  const ms = await meses();
  const grupos = await carregarGrupos();
  const seletor = grupos.size ? monthSel(ms) : '';
  const header = `
    <div class="page-header">
      <div class="brand-greeting">
        <span class="brand-sub">Projeção</span>
        <h1 class="large-title">Parcelas & Recorrências</h1>
      </div>
      ${seletor}
    </div>`;

  if (!grupos.size) {
    return header + empty(
      'Nenhuma parcela ou recorrência',
      'Importe faturas com compras parceladas ou marque lançamentos como assinatura mensal.',
      ''
    );
  }

  const planos = [...grupos.values()].map(grupo => ({ grupo, ...projetarGrupo(grupo, S.mes) }));
  return `${header}
    ${navigator.onLine ? '' : '<div class="offline-bar">Sem conexão. Funções locais continuam disponíveis.</div>'}
    <p class="section-label parcel-group-title">Compras parceladas</p>
    ${renderGrupos(planos.filter(p => !p.grupo.recorrente).sort((a, b) => Number(b.restantes > 0) - Number(a.restantes > 0)), false)}
    <p class="section-label parcel-group-title">Assinaturas mensais (recorrentes)</p>
    ${renderGrupos(planos.filter(p => p.grupo.recorrente), true)}`;
}

function renderGrupos(planos, recorrente) {
  if (!planos.length) {
    return `<div class="group"><div class="cell mut sm">${recorrente ? 'Nenhuma assinatura recorrente cadastrada.' : 'Nenhuma compra parcelada encontrada.'}</div></div>`;
  }
  return `
    <div class="group">
      ${planos.map(({ grupo, valor, etapa, restantes, futuro }) => {
        const temNoMes = grupo.parcelas.some(p => p.mes === S.mes);
        const proximo = grupo.parcelas.find(p => p.mes > S.mes)?.mes;
        const periodo = temNoMes ? 'Neste mês' : (proximo ? `A partir de ${mesLabel(proximo)}` : '—');
        return `
          <div class="cell pressable" data-a="vergrupo" data-grupo="${esc(grupo.chave)}" role="button" tabindex="0">
            <div class="grow">
              <div class="item-main">
                <span class="desc ellipsis">${esc(grupo.descricao)}</span>
                <span class="money">${R(valor)}${recorrente ? '/mês' : ` × ${grupo.total}`}</span>
              </div>
              <div class="item-meta sm mut">
                <span>${esc(grupo.banco)}</span>
                ${recorrente ? `<span>· ${periodo}</span>` : `
                  ${etapa ? `<span>· Parcela ${etapa}/${grupo.total}</span>` : ''}
                  ${restantes > 0 ? `<span class="warn">· ${restantes} restante${restantes > 1 ? 's' : ''}</span>` : ''}
                `}
              </div>
              <div class="item-meta">
                ${restantes > 0 ? `<span class="pill warn">Futuro: ${R(futuro)}</span>` : ''}
                ${recorrente ? `<span class="pill accent">${ICO.star} Recorrente</span>` : ''}
              </div>
            </div>
            <span class="chev">${ICO.chev}</span>
          </div>`;
      }).join('')}
    </div>`;
}

async function verGrupo(chave) {
  const grupo = (await carregarGrupos()).get(chave);
  if (!grupo) throw Error('Grupo de parcelas não encontrado. Volte à lista e tente novamente.');
  const { valor, cronograma, totalEstimado } = projetarGrupo(grupo, S.mes);
  const { recorrente, banco, descricao, total } = grupo;
  const importadas = grupo.parcelas.filter(p => p.mes <= S.mes).length;

  return `
    ${top(recorrente ? 'Detalhes da Assinatura' : 'Detalhes da Compra Parcelada', backBtn('closesheet', 'Parcelas'))}
    <div class="hero">
      <div class="bold parcel-description">${esc(descricao)}</div>
      <div class="sm mut parcel-bank">${esc(banco)}</div>
      <div class="money-xl parcel-total">${R(valor)}${recorrente ? '/mês' : ` × ${total}`}</div>
      <div class="item-meta parcel-meta">
        ${recorrente
          ? `<span class="pill accent">${ICO.star} Assinatura mensal ativa</span>`
          : `${totalEstimado == null ? '' : `<span class="pill">Total estimado ${R(totalEstimado)}</span>`}
            <span class="pill">${importadas} parcela${importadas === 1 ? '' : 's'} no histórico até este mês</span>`}
      </div>
    </div>
    <p class="section-label">Cronograma</p>
    <div class="group">
      ${cronograma.map(p => `
        <div class="cell ${!p.importado && p.mes <= S.mes ? 'bad' : ''}">
          <div class="grow">
            <div class="item-main">
              <span class="bold">${esc(mesLabel(p.mes))}${!recorrente && p.numero ? ` · ${p.numero}/${total}` : ''}</span>
              <span class="money">${R(p.valor)}</span>
            </div>
            <div class="item-meta sm mut">
              ${p.importado
                ? `<span class="ok">${ICO.check} Importado</span>${p.vencimento ? ` · Vence ${esc(dataCurta(p.vencimento))}` : ''}`
                : p.mes <= S.mes
                  ? `<span class="bad">${ICO.warn} Não importado</span>`
                  : `<span class="mut">${ICO.chev} Previsto</span>`}
            </div>
          </div>
        </div>
      `).join('')}
    </div>
    ${!recorrente ? `
      <div class="actions spaced-actions">
        <button type="button" class="btn secondary" data-a="togglerec" data-grupo="${esc(chave)}">
          ${ICO.star} Marcar como assinatura mensal
        </button>
      </div>
    ` : ''}
  `;
}

async function marcarGrupoRecorrente(chave) {
  const grupo = (await carregarGrupos()).get(chave);
  if (!grupo) throw Error('Grupo de parcelas não encontrado.');
  const ids = grupo.parcelas.map(p => p.id);
  const idGrupo = grupo.idPersistido ?? genUUID();
  await q(`UPDATE lancamentos SET recorrente = 1, grupo_parcela_id = COALESCE(NULLIF(grupo_parcela_id, ''), ?)
    WHERE id IN (${ids.map(() => '?').join(',')})`, [idGrupo, ...ids]);
}

export { parcelas, verGrupo, marcarGrupoRecorrente, agruparParcelas, projetarGrupo };
