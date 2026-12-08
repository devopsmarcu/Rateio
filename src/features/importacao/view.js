// ==========================================================================
// Rateio de Faturas — Telas de Importação de Fatura (Etapas 1 a 4)
// ==========================================================================
import { S } from '../../core/state.js';
import { esc, R, mesLabel, dataCurta, diverge, f2, parcInfo } from '../../core/format.js';
import { $, overlay, top, backBtn, ICO, empty } from '../../core/ui.js';
import { bancoMeta } from '../../core/banco.js';
import { q } from '../../core/db.js';
import { oauthService } from '../../integrations/oauth/service.js';
import { ADMIN_NOT_CONFIGURED_MSG } from '../../integrations/oauth/config.js';
import { plain, parseFat } from './parse.js';
import { casar, norm } from '../rateio.js';
import { genUUID } from '../../core/pix.js';
import { go } from '../../main.js';

// ==========================================================================
// Telas de Importação de Fatura (Etapas 1 a 4)
// ==========================================================================
// Lista de mensagens normalizada pelo oauth-service (formato único p/ Gmail e Outlook).
const gl = () => S.msgs.map((m, i) => {
  const jaImportada = oauthService.isImported(m.key);
  return `
  <div class="cell pressable msg-row" data-a="gpick" data-i="${i}" role="button" tabindex="0">
    <div class="grow">
      <div class="bold ellipsis">${esc(m.subject)}</div>
      <div class="sm mut ellipsis">${esc(m.from)}</div>
    </div>
    ${jaImportada ? '<span class="pill badge-gap">Importada</span>' : ''}
    ${m.hasAttachments ? '<span class="pill accent badge-gap">anexo</span>' : ''}
    <span class="chev">${ICO.chev}</span>
  </div>
`}).join('');

// Chips de busca rápida para e-mail
const SEARCH_CHIPS = ['fatura', 'boleto', 'fechamento', 'cartão', 'nubank', 'mercado pago'];
const searchChips = (q) => `
  <div class="search-chips">
    ${SEARCH_CHIPS.map(c => `<button type="button" class="chip ${q === c ? 'active' : ''}" data-a="setchip" data-k="${esc(c)}">${esc(c)}</button>`).join('')}
  </div>`;

const importSteps = (active) => {
  const labels = ['Origem', 'Importar', 'Revisar', 'Confirmar'];
  return `<nav class="import-steps" aria-label="Etapas da importação">${labels.map((label, i) => {
    const n = i + 1;
    const state = n < active ? 'complete' : n === active ? 'active' : 'pending';
    return `<div class="import-step ${state}" ${n === active ? 'aria-current="step"' : ''}>
      <span class="import-step-number">${n < active ? ICO.check : n}</span><span>${label}</span>
    </div>`;
  }).join('')}</nav>`;
};

const sourceBanner = (imp) => {
  const names = { gmail: 'Gmail', outlook: 'Outlook', arquivo: 'Arquivo', texto: 'Texto copiado' };
  const label = names[imp.origin] || 'Origem selecionada';
  return `<div class="import-source-note"><span class="import-source-icon">${ICO.check}</span><span><b>${label}</b><small>Processamento local neste aparelho</small></span></div>`;
};

const busyPanel = (imp) => {
  const pageProgress = imp.progress
    && Number.isFinite(+imp.progress.current)
    && Number.isFinite(+imp.progress.total)
    && +imp.progress.total > 0;
  const progress = pageProgress
    ? `<progress max="${+imp.progress.total}" value="${+imp.progress.current}" aria-label="Leitura da fatura: página ${+imp.progress.current} de ${+imp.progress.total}"></progress>
       <small>Página ${+imp.progress.current} de ${+imp.progress.total}</small>`
    : '';
  return `
  <section class="import-progress" aria-live="polite" aria-busy="true">
    <span class="import-spinner" aria-hidden="true"></span>
    <div><strong>${esc(imp.status || 'Processando sua fatura…')}</strong>
      <p>Os dados são analisados neste aparelho. Aguarde a validação.</p>
      ${progress}
    </div>
  </section>`;
};

const errorPanel = (imp) => imp.error ? `
  <div class="import-error" role="alert">
    <span class="import-error-icon">${ICO.warn}</span>
    <div class="grow"><strong>Não foi possível concluir</strong><p>${esc(imp.error)}</p>
      <div class="import-error-actions"><button type="button" data-a="impretry">Tentar novamente</button><button type="button" data-a="impback">Voltar</button></div>
    </div>
  </div>` : '';

// Banner de conta conectada
const accountBanner = (provider, status) => {
  const icon = provider === 'google' ? `<span class="brand-icon gmail">${ICO.mail}</span>` : `<span class="brand-icon outlook">${ICO.mail}</span>`;
  const label = provider === 'google' ? 'Gmail' : 'Outlook';
  const emailText = status.email ? `<span class="sm mut ellipsis account-email">${esc(status.email)}</span>` : '';
  const statusBadge = status.status === 'expirado'
    ? `<span class="pill warn">Expirado</span>`
    : `<span class="pill ok">Conectado</span>`;
  return `
    <div class="account-banner">
      <div class="account-layout-start">
        ${icon}
        <div>
          <div class="bold">${label}</div>
          ${emailText}
        </div>
      </div>
      <div class="account-layout-start">
        ${statusBadge}
        <button type="button" class="pill bad" data-a="disconn" data-prov="${provider}">Desconectar</button>
      </div>
    </div>`;
};

function importarView() {
  overlay(1);
  const imp = S.imp ||= { step: 1 };
  const head = top('Importar fatura', backBtn('impback', 'Voltar'));

  if (imp.step >= 3 && imp.p) return preview(imp);

  if (imp.step === 1 || !imp.origin) {
    const gStatus = oauthService.getStatus('google');
    const mStatus = oauthService.getStatus('microsoft');
    const statusText = status => status.status === 'conectado' ? 'Conectado' : status.status === 'expirado' ? 'Sessão expirada' : 'Não conectado';
    const statusClass = status => status.status === 'conectado' ? 'ok' : status.status === 'expirado' ? 'warn' : 'mut';
    const sourceRow = (key, title, detail, icon, status, action) => `
      <button type="button" class="origin-row" data-a="origem" data-k="${key}">
        <span class="ico ${icon}">${icon === 'gmail' || icon === 'outlook' ? ICO.mail : icon === 'file' ? ICO.file : ICO.clip}</span>
        <span class="origin-copy"><b>${title}</b><span>${detail}</span>${status ? `<small class="origin-status ${statusClass(status)}">${statusText(status)}</small>` : ''}</span>
        <span class="origin-action">${action}${ICO.chev}</span>
      </button>`;
    return head + importSteps(1) + `
      <section class="import-intro"><h1>Escolha a origem da fatura</h1><p>Selecione de onde deseja importar.</p></section>
      <div class="origin origin-list" role="group" aria-label="Origens disponíveis">
        ${sourceRow('gmail', 'Gmail', gStatus.email ? esc(gStatus.email) : 'Acesse suas mensagens com autorização', 'gmail', gStatus, gStatus.status === 'conectado' ? 'Selecionar' : gStatus.status === 'expirado' ? 'Reconectar' : 'Conectar')}
        ${sourceRow('outlook', 'Outlook', mStatus.email ? esc(mStatus.email) : 'Acesse suas mensagens com autorização', 'outlook', mStatus, mStatus.status === 'conectado' ? 'Selecionar' : mStatus.status === 'expirado' ? 'Reconectar' : 'Conectar')}
        ${sourceRow('arquivo', 'Arquivo', 'PDF, HTML ou TXT · até 15 MB', 'file', null, 'Selecionar arquivo')}
        ${sourceRow('texto', 'Texto copiado', 'Cole o conteúdo da fatura', 'clip', null, 'Colar texto')}
      </div>
      <section class="privacy-note"><span class="privacy-icon">${ICO.check}</span><div><strong>Processamento local</strong><p>Arquivos e textos são analisados neste aparelho. E-mails só são acessados após sua autorização.</p><small>Você revisará tudo antes de salvar.</small></div></section>
      ${errorPanel(imp)}`;
  }

  const sourceName = { gmail: 'Gmail', outlook: 'Outlook', arquivo: 'Arquivo', texto: 'Texto copiado' }[imp.origin] || 'Origem selecionada';
  const stage = importSteps(2);
  if (imp.busy) return head + stage + sourceBanner(imp) + busyPanel(imp) + errorPanel(imp) + `<div class="actions"><button type="button" class="btn secondary" data-a="impcancel">Cancelar importação</button></div>`;

  if (imp.origin === 'gmail' || imp.origin === 'outlook') {
    const provider = imp.origin === 'gmail' ? 'google' : 'microsoft';
    const status = oauthService.getStatus(provider);
    const nome = sourceName;
    const configured = imp.origin === 'gmail' ? oauthService.isGoogleConfigured() : oauthService.isMicrosoftConfigured();
    if (!configured) return head + stage + sourceBanner(imp) + `<div class="import-unavailable"><span class="ico">${ICO.mail}</span><h2>Integração indisponível</h2><p>${esc(ADMIN_NOT_CONFIGURED_MSG)}</p><button type="button" class="btn secondary" data-a="impback">Escolher outra origem</button></div>`;
    if (status.status !== 'conectado') return head + stage + sourceBanner(imp) + `<div class="import-connection"><h2>${status.status === 'expirado' ? `Reconectar ${nome}` : `Conectar ${nome}`}</h2><p>${!navigator.onLine ? 'Esta origem requer conexão com a internet.' : 'Autorize o acesso para buscar mensagens. O conteúdo da fatura será analisado localmente.'}</p>${status.status === 'expirado' ? accountBanner(provider, status) : ''}<button type="button" class="btn primary" data-a="${imp.origin === 'gmail' ? 'gauth' : 'mauth'}" ${!navigator.onLine ? 'disabled' : ''}>${status.status === 'expirado' ? 'Reconectar' : 'Conectar'} ${nome}</button></div>${errorPanel(imp)}`;
    const term = imp.q || 'fatura';
    return head + stage + sourceBanner(imp) + `${accountBanner(provider, status)}
      <section class="import-search" ${imp.searching ? 'aria-busy="true"' : ''}><h2>Buscar mensagens</h2><p>Os resultados vêm da sua conta autorizada.</p>${searchChips(term)}<label class="import-field"><span>Termo de busca</span><input id="gq" class="field" value="${esc(term)}" placeholder="Ex.: fatura Nubank" aria-label="Termo de busca no ${nome}"></label>
      <button type="button" class="btn primary" data-a="${imp.origin === 'gmail' ? 'gbusca' : 'mbusca'}" ${imp.searching ? 'disabled aria-busy="true"' : ''}>${imp.searching ? 'Buscando mensagens…' : 'Buscar mensagens'}</button></section>
      ${errorPanel(imp)}<div id="gl" class="group import-message-list" aria-live="polite">${gl() || (imp.searched ? `<div class="import-empty">Nenhuma mensagem encontrada. Tente outro termo.</div>` : '')}</div>
      ${imp.nextPage ? `<div class="actions"><button type="button" class="btn secondary" data-a="loadmore" ${imp.loadingMore ? 'disabled aria-busy="true"' : ''}>${imp.loadingMore ? 'Carregando…' : 'Carregar mais mensagens'}</button></div>` : ''}<div id="ga"></div>`;
  }

  if (imp.origin === 'texto') return head + stage + sourceBanner(imp) + `
    <section class="import-entry"><h2>Cole o texto ou HTML da fatura</h2><p>PDF copiado como texto também pode ser analisado.</p>
      <label class="import-field"><span>Conteúdo da fatura</span><textarea id="tx" class="field form-area" placeholder="Cole aqui o conteúdo da fatura" aria-describedby="import-local-hint">${esc(imp.sourceText || '')}</textarea></label>
      ${errorPanel(imp)}<button type="button" class="btn primary" data-a="parse" ${imp.busy ? 'disabled aria-busy="true"' : ''}>${imp.busy ? esc(imp.status || 'Analisando…') : 'Analisar texto'}</button>
      <p class="footnote" id="import-local-hint">O conteúdo permanece neste aparelho.</p></section>`;

  if (imp.origin === 'arquivo') return head + stage + sourceBanner(imp) + `
    <section class="import-entry"><h2>Selecione a fatura</h2><p>Formatos aceitos: PDF (inclusive protegido por senha), HTML e TXT. Tamanho máximo: 15 MB.</p>
      ${errorPanel(imp)}<button type="button" class="btn primary" data-a="origem" data-k="arquivo" ${imp.busy ? 'disabled aria-busy="true"' : ''}>${imp.busy ? esc(imp.status || 'Lendo arquivo…') : 'Selecionar arquivo'}</button>
      <p class="footnote">A leitura e a validação acontecem neste aparelho.</p></section>`;

  return head + importSteps(1) + empty('Escolha uma origem', 'Selecione Gmail, Outlook, um arquivo PDF, HTML ou TXT, ou cole o texto da fatura.', '');
}

// Etapas 3 e 4: revisão completa e confirmação
function preview(imp) {
  const p = imp.p, step = imp.step;
  const head = top('Importar fatura', backBtn('impback', 'Voltar'));
  const ok = !diverge(p.soma, p.total) && p.itens.length > 0;
  const bm = bancoMeta(p.banco);
  const duplicate = imp.duplicate || p.duplicate;
  const duplicateStillMatches = !!duplicate
    && (!duplicate.banco || duplicate.banco === p.banco)
    && (!duplicate.mes_referencia || duplicate.mes_referencia === p.mes);
  const blockedDuplicate = duplicateStillMatches && !imp.allowDuplicate;
  const totalValid = Number.isFinite(+p.total) && +p.total >= 0;
  const fieldsValid = !!p.banco?.trim() && /^\d{4}-\d{2}$/.test(p.mes || '') && totalValid && p.itens.length > 0;
  const difference = Math.abs((+p.total || 0) - (+p.soma || 0));

  if (step === 3) {
    const content = `
      ${head}${importSteps(3)}${sourceBanner(imp)}
      ${errorPanel(imp)}
      <section class="import-preview-summary">
        <div class="import-preview-heading"><span class="banco-badge ${bm.cls}">${esc(bm.sigla)}</span><div><h1>${esc(p.banco || 'Banco não identificado')}</h1><p>${esc(mesLabel(p.mes))}</p></div><strong class="import-preview-total">${R(p.total)}</strong></div>
        <div class="import-preview-meta"><span>${p.itens.length} lançamentos</span><span>Vencimento ${esc(dataCurta(p.venc) || 'não informado')}</span><span>Soma ${R(p.soma)}</span></div>
      </section>
      <section class="import-check ${ok ? 'ok' : 'warn'}" role="status"><span>${ok ? ICO.check : ICO.warn}</span><div><strong>${ok ? 'Valores conferem' : 'Revise os valores'}</strong><small>${ok ? 'Total e lançamentos têm o mesmo valor.' : `Diferença entre total e lançamentos: ${R(difference)}.`}</small></div></section>
      ${duplicate ? `<section class="import-duplicate" role="alert"><span>${ICO.warn}</span><div><strong>Possível fatura duplicada</strong><p>Já existe uma fatura ${esc(duplicate.banco || p.banco)} para ${esc(mesLabel(p.mes))}${duplicate.valor_total != null ? ` no valor de ${R(duplicate.valor_total)}` : ''}. Confira antes de continuar.</p>${imp.allowDuplicate ? '<small>Duplicidade reconhecida. Você poderá confirmar a importação.</small>' : '<button type="button" data-a="allowduplicate">Importar mesmo assim</button>'}</div></section>` : `<p class="import-no-duplicate"><span>${ICO.check}</span>Nenhuma fatura duplicada encontrada nesta competência.</p>`}
      <section class="import-review-fields"><h2>Informações reconhecidas</h2>
        <label><span>Banco</span><input id="bn" class="field" list="bl" value="${esc(p.banco)}" placeholder="Nome do banco" autocomplete="organization"></label>
        <label><span>Competência</span><input id="pm" class="field" type="month" value="${esc(p.mes)}"></label>
        <label><span>Vencimento</span><input id="pd" class="field" type="date" value="${esc(p.venc)}"></label>
        <label><span>Total da fatura</span><input id="pt" class="field money" inputmode="decimal" value="${esc(p.total)}" aria-describedby="invoice-total-hint"><small id="invoice-total-hint">Valor reconhecido no documento</small></label>
        <datalist id="bl">${(p.bancos || []).map(b => `<option value="${esc(b.nome)}">`).join('')}</datalist>
      </section>
      ${p.recorrentesSugeridos?.length ? `<section class="import-recurrents"><h2>Despesas recorrentes sugeridas</h2><p>Confira e adicione apenas as que não apareceram na fatura.</p><div class="group">${p.recorrentesSugeridos.map((r, idx) => `<div class="cell"><div class="grow"><div class="item-main"><span class="desc">${esc(r.descricao)}</span><span class="money">${R(r.valor)}</span></div><span class="sm mut">Mês anterior</span></div><button type="button" class="btn secondary sm" data-a="addrec" data-idx="${idx}">${ICO.plus} Adicionar</button></div>`).join('')}</div></section>` : ''}
      <section class="import-items"><div class="import-items-heading"><div><h2>Lançamentos</h2><p>${p.itens.length} itens · toque para corrigir</p></div><strong>${R(p.soma)}</strong></div><div class="group">${p.itens.map((i, k) => { const parc = parcInfo(i.s); const m = p.m && p.m[k]; return `<button type="button" class="cell pressable import-item" data-a="edititem" data-k="${k}"><span class="grow"><span class="item-main"><span class="desc">${esc(i.s || 'Descrição pendente')}</span><span class="money">${R(i.v)}</span></span><span class="item-meta sm mut">${i.d ? esc(dataCurta(i.d)) : 'Data não informada'}${parc ? ` · parcela ${esc(parc)}` : ''}${m ? ` · rateio reutilizado: ${esc(m.info)}` : ''}</span></span><span class="chev">${ICO.chev}</span></button>`; }).join('') || '<div class="cell mut">Nenhum lançamento encontrado.</div>'}</div></section>
      <p class="import-privacy-inline">${ICO.check} Seus dados permanecem neste aparelho.</p>
      <div class="actions import-primary-action"><button type="button" class="btn primary" data-a="impstep" data-n="4" ${(!fieldsValid || blockedDuplicate || imp.busy) ? 'disabled' : ''}>Continuar para confirmar</button></div>`;
    return content;
  }

  return `${head}${importSteps(4)}${sourceBanner(imp)}${errorPanel(imp)}
    <section class="import-confirm-summary"><span class="banco-badge ${bm.cls}">${esc(bm.sigla)}</span><div><h1>${esc(p.banco || 'Banco')}</h1><p>${esc(mesLabel(p.mes))} · vencimento ${esc(dataCurta(p.venc) || '—')}</p></div><strong>${R(p.total)}</strong></section>
    <section class="import-confirm-details"><h2>Confira antes de salvar</h2><div><span>Lançamentos</span><strong>${p.itens.length}</strong></div><div><span>Soma dos lançamentos</span><strong>${R(p.soma)}</strong></div><div><span>Conferência</span><strong class="${ok ? 'ok' : 'warn'}">${ok ? 'Valores conferem' : `Diferença de ${R(difference)}`}</strong></div>${duplicate ? `<div><span>Duplicidade</span><strong class="warn">Importação autorizada</strong></div>` : ''}</section>
    <div class="group"><label class="cell"><input type="checkbox" id="auto" ${p.auto === false ? '' : 'checked'} class="item-check"><span class="grow"><span class="bold">Aplicar rateios automáticos</span><br><span class="sm mut">Reaproveita divisões de parcelas e despesas recorrentes já cadastradas.</span></span></label></div>
    <p class="import-privacy-inline">${ICO.check} Salvamento local neste aparelho.</p>
    <div class="actions import-primary-action"><button type="button" class="btn primary" data-a="savefat" ${imp.saving || imp.busy ? 'disabled aria-busy="true"' : ''}>${imp.saving ? 'Salvando fatura…' : 'Salvar fatura'}</button></div>`;
}

async function show(t) {
  if (S.imp) S.imp.status = 'Interpretando lançamentos…';
  t = plain(t);
  const p = parseFat(t);
  const bs = (await q('SELECT nome FROM bancos')).rows;
  p.bancos = bs;
  p.auto = true;
  if (S.imp?.origin === 'texto') {
    const tx = $('#tx');
    if (tx) tx.value = t;
  }
  const casarResult = await casar(p.banco, p.mes, p.itens.map(i => ({ s: i.s, v: +i.v })));
  // Merge casar results (grupo_parcela_id, recorrente) into preview items
  p.itens.forEach((item, i) => {
    if (casarResult[i]) {
      item.grupo_parcela_id = casarResult[i].grupo_parcela_id || genUUID();
      item.recorrente = casarResult[i].recorrente || false;
    } else if (item.n_parcelas && !item.grupo_parcela_id) {
      // Nova compra parcelada: gera novo grupo
      item.grupo_parcela_id = genUUID();
    }
  });

  // Detecta recorrentes do mês anterior que não estão na importação atual
  // Busca lançamentos recorrentes do mesmo banco no mês anterior
  const mesAnterior = (() => {
    const [ano, mes] = p.mes.split('-').map(Number);
    let m = mes - 1, a = ano;
    if (m === 0) { m = 12; a--; }
    return `${a}-${String(m).padStart(2, '0')}`;
  })();

  const recorrentesAnterior = (await q(`
    SELECT l.*, r.pessoa_id, r.valor_fracao, r.porcentagem, r.pago
    FROM lancamentos l
    JOIN faturas f ON f.id = l.fatura_id
    JOIN rateio_lancamento r ON r.lancamento_id = l.id
    WHERE f.banco_id = (SELECT id FROM bancos WHERE nome = ?)
    AND f.mes_referencia = ?
    AND COALESCE(l.recorrente, 0) = 1
  `, [p.banco, mesAnterior])).rows;

  // Filtra os que NÃO têm correspondência na importação atual
  const descricoesImportadas = new Set(p.itens.map(i => norm(i.s)));
  const recorrentesFaltando = recorrentesAnterior
    .filter(r => !descricoesImportadas.has(norm(r.descricao)))
    .map(r => ({
      descricao: r.descricao,
      valor: r.valor,
      rateio: { pessoa_id: r.pessoa_id, valor_fracao: r.valor_fracao, porcentagem: r.porcentagem, pago: r.pago }
    }));

  if (recorrentesFaltando.length > 0) {
    p.recorrentesSugeridos = recorrentesFaltando;
  }

  p.m = casarResult;
  S.imp = {
    ...S.imp,
    step: p.itens.length ? 3 : 2,
    p,
    error: p.itens.length ? null : 'Nenhum lançamento foi reconhecido. Verifique o conteúdo ou utilize outro arquivo.'
  };
  await go();
}

function syncPreviewFields() {
  const p = S.imp?.p;
  if (!p) return;
  const bn = $('#bn'), pt = $('#pt'), pd = $('#pd'), pm = $('#pm');
  if (bn) p.banco = bn.value.trim();
  if (pt && pt.value) p.total = f2(pt.value).toFixed(2);
  if (pd) p.venc = pd.value;
  if (pm) p.mes = pm.value;
  const auto = $('#auto');
  if (auto) p.auto = auto.checked;
}

export { gl, SEARCH_CHIPS, searchChips, accountBanner, importarView, preview, show, syncPreviewFields };
