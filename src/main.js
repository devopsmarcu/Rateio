// ==========================================================================
// Rateio de Faturas — Bootstrap, Roteador e Delegação de Eventos
// Architecture: Pure Vanilla JS + SQLite WASM + OPFS + Service Worker
// ==========================================================================

import { S } from './core/state.js';
import { esc, f2, R, hojeISO } from './core/format.js';
import { $, toast, closeSheet, openSheet, confirmUI, emsg } from './core/ui.js';
import { initTheme, applyTheme } from './core/theme.js';
import { initDb, call, q, tx, importInvoice } from './core/db.js';
import { inicio } from './features/inicio.js';
import { faturas } from './features/faturas.js';
import { parcelas, verGrupo } from './features/parcelas.js';
import { pessoas, modalCobranca } from './features/pessoas.js';
import { cobrancas } from './features/cobrancas.js';
import { ajustes } from './features/ajustes.js';
import { norm, casar, cents, rateioRest, renderRateio, modalReaproveitamento } from './features/rateio.js';
import { gl, importarView, show, syncPreviewFields } from './features/importacao/view.js';
import { pdfText, utf } from './features/importacao/parse.js';
import { oauthService } from './integrations/oauth/service.js';

initTheme();

// ==========================================================================
// Retorno dos fluxos de autorização (Gmail e Outlook)
// ==========================================================================
// O Google é autorizado na página-ponte (oauth.html) e o resultado é recebido
// pelo serviço via BroadcastChannel — nada chega pela URL deste aplicativo.
// A Microsoft usa o redirecionamento do MSAL, cujo retorno é tratado abaixo.
(async () => {
  try {
    const ms = await oauthService.initMicrosoft();
    if (ms?.redirect) {
      S.tab = 'faturas';
      S.imp = { step: 1, origin: 'outlook' };
      setTimeout(() => toast('Outlook conectado com sucesso!'), 400);
    }
  } catch (e) {
    S.bootErr = emsg(e);
  }

  // Descarta resíduos de autorização (code/state/error) deixados na URL.
  const p = new URLSearchParams(location.search);
  if (p.has('code') || p.has('state') || p.has('error')) {
    history.replaceState(null, '', location.pathname);
  }
})();

try {
  await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
} catch (e) {
  console.warn('SW registration:', e);
}

if (!crossOriginIsolated) {
  if (!sessionStorage.coi) {
    sessionStorage.coi = 1;
    location.reload();
    await new Promise(() => {});
  }
  $('#app').textContent = 'Página não isolada (COOP/COEP): OPFS indisponível.';
  throw 0;
}

// Comunicação com o SQLite Worker (OPFS)
initDb();

// ==========================================================================
// Roteador e Navegação
// ==========================================================================
const V = { inicio, faturas, parcelas, pessoas, cobrancas, ajustes };

const friendlyImportError = error => {
  const message = String(error?.userMessage || error?.message || '');
  if (/Formato não suportado|tipo do arquivo não corresponde|não parece ser um PDF válido|limite de 15 MB|Selecione um arquivo|cole o texto/i.test(message)) return message;
  if (/senha|password/i.test(message)) return 'Não foi possível abrir o PDF. Confira a senha ou escolha outro arquivo.';
  if (/Invalid PDF|PDFDocumentLoadingTask|Unexpected server response/i.test(message)) return 'O PDF está inválido ou não pôde ser lido. Tente outro arquivo ou cole o texto da fatura.';
  if (/network|fetch|offline/i.test(message)) return 'Não foi possível acessar a origem agora. Verifique a conexão e tente novamente.';
  return error?.userMessage || 'Não foi possível processar a importação. Tente novamente ou escolha outra origem.';
};

async function importBusy(imp, status) {
  if (!imp || imp.busy || imp.saving) return false;
  imp._session ||= crypto.randomUUID();
  imp.busy = true;
  imp.error = null;
  imp.status = status;
  imp.progress = null;
  await go();
  return S.imp === imp;
}

async function endImportBusy(imp) {
  const current = S.imp;
  if (!current || (current !== imp && current._session !== imp._session)) return;
  current.busy = false;
  current.status = '';
  current.progress = null;
  await go();
}

async function showImportPreview(imp, content) {
  await show(content);
  let current = S.imp;
  if (!current || (current !== imp && current._session !== imp._session) || !current.p?.banco || !current.p?.mes) return;
  await refreshImportDuplicate(current);
}

async function refreshImportDuplicate(imp) {
  if (!imp?.p?.banco?.trim() || !imp.p.mes) {
    if (imp) {
      imp.duplicate = null;
      if (imp.p) imp.p.duplicate = null;
      imp.allowDuplicate = false;
    }
    return null;
  }
  const duplicate = (await q(`SELECT f.id, f.valor_total, f.data_vencimento, f.mes_referencia, b.nome AS banco
    FROM faturas f JOIN bancos b ON b.id = f.banco_id
    WHERE b.nome = ? AND f.mes_referencia = ? ORDER BY f.id DESC LIMIT 1`,
  [imp.p.banco.trim(), imp.p.mes])).rows[0] || null;
  if (S.imp !== imp) return null;
  const previousId = imp.duplicate?.id;
  imp.duplicate = duplicate;
  imp.p.duplicate = duplicate;
  if (duplicate?.id !== previousId) imp.allowDuplicate = false;
  return duplicate;
}

async function dispatchAction(action, data, element) {
  try {
    const result = A[action]?.(data, element);
    if (result && typeof result.then === 'function') await result;
  } catch (error) {
    if (S.imp && /^(gbusca|mbusca|loadmore|gpick|frombody|att|parse|impretry|savefat)$/.test(action)) {
      S.imp.busy = false;
      S.imp.saving = false;
      S.imp.status = '';
      S.imp.progress = null;
      S.imp.error = friendlyImportError(error);
      await go();
    } else {
      toast(emsg(error));
    }
  }
}

const MAX_IMPORT_BYTES = 15 * 1024 * 1024;
const importFileKind = (name, mime = '') => {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const type = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!['pdf', 'html', 'htm', 'txt'].includes(ext)) {
    throw Error('Formato não suportado. Escolha um arquivo PDF, HTML, HTM ou TXT.');
  }
  if (type && type !== 'application/octet-stream') {
    const valid = ext === 'pdf' ? type === 'application/pdf'
      : ['html', 'htm'].includes(ext) ? ['text/html', 'application/xhtml+xml', 'text/plain'].includes(type)
        : type.startsWith('text/');
    if (!valid) throw Error('O tipo do arquivo não corresponde à extensão. Escolha PDF, HTML ou TXT válido.');
  }
  return ext === 'pdf' ? 'pdf' : 'text';
};

function validateImportFile(file, bytes) {
  if (!file) throw Error('Selecione um arquivo para continuar.');
  if (file.size > MAX_IMPORT_BYTES) throw Error('O arquivo ultrapassa o limite de 15 MB. Escolha um arquivo menor.');
  const kind = importFileKind(file.name, file.type);
  if (kind === 'pdf' && bytes && new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
    throw Error('Este arquivo não parece ser um PDF válido. Confira o arquivo ou tente HTML/TXT.');
  }
  return kind;
}

export async function go(t) {
  if (t) {
    S.tab = t;
    if (t !== 'faturas') S.fat = null;
    if (t !== 'pessoas') S.pessoa = null;
    S.imp = null;
  }
  document.querySelectorAll('#tabbar button').forEach(b => {
    const on = b.dataset.t === S.tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-current', on ? 'page' : 'false');
  });

  try {
    $('#app').innerHTML = S.imp ? importarView() : await V[S.tab]();
  } catch (e) {
    $('#app').innerHTML = `<div class="empty"><h2>Não foi possível abrir esta tela</h2><p>${esc(emsg(e))}</p><button type="button" class="btn secondary" data-a="retryview">Tentar novamente</button></div>`;
  }
  if (S.bootErr) {
    toast(S.bootErr);
    S.bootErr = 0;
  }
}

// ==========================================================================
// Mapa de Ações de Eventos (Event Delegation)
// ==========================================================================
const A = {
  tab: d => {
    S.fat = null;
    S.pessoa = null;
    if (d.t !== 'faturas') S.imp = null;
    go(d.t);
  },
  open: d => {
    S.fat = +d.id;
    S.imp = null;
    S.tab = 'faturas';
    go();
  },
  back: () => {
    S.fat = null;
    go();
  },
  backp: () => {
    S.pessoa = null;
    go();
  },
  openp: d => {
    S.pessoa = +d.id;
    S.tab = 'pessoas';
    go();
  },
  ff: d => {
    S.ff = d.k;
    go();
  },
  clearfilters: () => {
    S.fq = '';
    go();
  },
  clearbank: () => {
    S.fb = '';
    go();
  },
  fb: (d, el) => {
    S.fb = el.value;
    go();
  },
  fo: (d, el) => {
    S.fo = el.value;
    go();
  },
  homePay: () => {
    S.fat = null;
    S.tab = 'faturas';
    S.ff = 'pendentes';
    S.fq = '';
    go();
  },
  homeReceive: () => {
    S.pessoa = null;
    S.tab = 'cobrancas';
    go();
  },
  homeBank: d => {
    S.fat = null;
    S.tab = 'faturas';
    S.ff = 'todas';
    S.fq = d.bank || '';
    go();
  },
  homePeopleAll: () => {
    S.pessoa = null;
    S.tab = 'pessoas';
    go();
  },
  scrollto: d => {
    const el = $(d.target);
    if (el) el.scrollIntoView({ behavior: 'smooth' });
  },
  importar: () => {
    S.imp = { step: 1, busy: false, saving: false, allowDuplicate: false };
    S.fat = null;
    go();
  },
  impback: () => {
    if (S.imp?.busy || S.imp?.saving) return;
    if (S.imp?.step >= 3) syncPreviewFields();
    if (!S.imp || S.imp.step <= 1) {
      S.imp = null;
      go();
      return;
    }
    if (S.imp.step === 2) {
      S.pdfTask?.destroy?.();
      S.imp.step = 1;
      S.imp.origin = null;
      S.imp.error = null;
      S.imp.retry = null;
      go();
      return;
    }
    S.imp.step = Math.max(1, S.imp.step - 1);
    if (S.imp.step < 2) S.imp.step = 2;
    S.imp.allowDuplicate = false;
    go();
  },
  impcancel: () => {
    if (S.imp?.saving) return;
    S.pdfTask?.destroy?.();
    S.imp = { step: 1, busy: false, saving: false, allowDuplicate: false };
    go();
  },
  origem: d => {
    if (d.k === 'gmail' || d.k === 'outlook') S.msgs = [];
    if (d.k === 'arquivo') {
      S.imp = { ...S.imp, step: 2, origin: 'arquivo', busy: false, retry: { type: 'file' } };
      go().then(() => $('#fl')?.click());
      return;
    }
    S.imp = { ...S.imp, step: 2, origin: d.k, q: 'fatura', busy: false, error: null, retry: null };
    go();
  },
  impstep: async d => {
    if (!S.imp || S.imp.busy || S.imp.saving) return;
    syncPreviewFields();
    const next = +d.n;
    if (next < 2 || next > 4 || (next === 4 && !S.imp.p)) return;
    if (next === 4) {
      const imp = S.imp;
      await refreshImportDuplicate(imp);
      if (S.imp !== imp) return;
      if (imp.duplicate && !imp.allowDuplicate) {
        imp.step = 3;
        imp.error = 'Já existe uma fatura deste banco e competência. Confira os dados antes de continuar.';
        await go();
        return;
      }
    }
    S.imp.step = next;
    await go();
  },
  allowduplicate: () => {
    if (!S.imp?.duplicate || S.imp.busy || S.imp.saving) return;
    S.imp.allowDuplicate = true;
    S.imp.error = null;
    go();
  },
  retryview: () => go(),
  mes: (d, el) => {
    S.mes = el.value;
    go();
  },
  mesp: (d, el) => {
    S.mes = el.value;
    go();
  },
  mesc: (d, el) => {
    S.mes = el.value;
    go();
  },
  theme: d => {
    localStorage.theme = d.k;
    applyTheme();
    go();
  },
  suname: () => {
    const n = $('#uname')?.value.trim();
    if (n) {
      localStorage.userName = n;
      toast('Nome atualizado');
    }
  },
  spixnome: () => {
    const n = $('#pixNome')?.value.trim();
    localStorage.pixNome = n;
    toast('Nome Pix salvo');
  },
  spixcidade: () => {
    const c = $('#pixCidade')?.value.trim();
    localStorage.pixCidade = c;
    toast('Cidade Pix salva');
  },
  paga: async d => {
    const f = (await q('SELECT pago FROM faturas WHERE id = ?', [d.id])).rows[0];
    const ok = await confirmUI(
      f.pago ? 'Marcar como pendente' : 'Marcar como paga',
      f.pago
        ? 'A fatura voltará ao estado pendente. Os pagamentos individuais atribuídos aos participantes não são alterados.'
        : 'Confirma o pagamento total desta fatura? Os pagamentos individuais dos participantes não são alterados.',
      'Confirmar',
      0
    );
    closeSheet();
    if (!ok) return;
    await q('UPDATE faturas SET pago = 1 - pago WHERE id = ?', [d.id]);
    toast(f.pago ? 'Fatura pendente' : 'Fatura marcada como paga');
    go();
  },
  fatmenu: d => {
    openSheet(`
      <h2>Opções da Fatura</h2>
      <div class="action-list">
        <button type="button" data-a="paga" data-id="${d.id}">Alternar status de pagamento</button>
        <button type="button" class="bad" data-a="delfat" data-id="${d.id}">Excluir fatura</button>
        <button type="button" data-a="closesheet">Cancelar</button>
      </div>`);
  },
  fatrateio: d => {
    if (d.id) {
      S.fat = +d.id;
      go().then(() => document.querySelector('#lancamentos-section')?.scrollIntoView({ behavior: 'smooth' }));
      return;
    }
    const el = $('#lancamentos-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
    toast('Selecione um lançamento para ratear');
  },
  fatresumo: () => {
    S.tab = 'inicio';
    go();
  },
  editfat: async d => {
    const f = (await q('SELECT f.*, b.nome banco FROM faturas f JOIN bancos b ON b.id=f.banco_id WHERE f.id=?', [d.id])).rows[0];
    openSheet(`
      <h2>Editar Fatura</h2>
      <div class="group">
        <label class="cell">
          <span class="field-label field-label-narrow">Total</span>
          <input id="ef_tot" class="field money bold" inputmode="decimal" value="${esc(f.valor_total)}">
        </label>
        <label class="cell">
          <span class="field-label field-label-narrow">Vencimento</span>
          <input id="ef_venc" class="field" type="date" value="${esc(f.data_vencimento || '')}">
        </label>
      </div>
      <div class="actions">
        <button type="button" class="btn primary" data-a="svefat" data-id="${d.id}">Salvar alterações</button>
      </div>`);
  },
  svefat: async d => {
    const v = f2($('#ef_tot')?.value);
    const dt = $('#ef_venc')?.value;
    if (isNaN(v) || v < 0) return toast('Valor inválido');
    await q('UPDATE faturas SET valor_total = ?, data_vencimento = ? WHERE id = ?', [v, dt || null, d.id]);
    closeSheet();
    toast('Fatura atualizada');
    go();
  },
  delfat: async d => {
    closeSheet();
    const ok = await confirmUI(
      'Excluir fatura',
      'A fatura, seus lançamentos e rateios associados serão removidos deste iPhone. Esta ação é irreversível.',
      'Excluir',
      1
    );
    closeSheet();
    if (!ok) return;
    await tx([
      ['DELETE FROM lancamentos WHERE fatura_id = ?', [d.id]],
      ['DELETE FROM faturas WHERE id = ?', [d.id]]
    ]);
    S.fat = null;
    toast('Fatura excluída com sucesso');
    go();
  },
  addpui: () => {
    openSheet(`
      <h2>Nova Pessoa</h2>
      <div class="group">
        <div class="cell">
          <input id="pn" class="field bold" placeholder="Nome completo" autocomplete="name">
        </div>
        <div class="cell">
          <input id="pp" class="field" placeholder="Chave Pix (opcional)" autocomplete="off">
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn primary" data-a="addp">Adicionar pessoa</button>
      </div>`);
  },
  addp: async () => {
    const n = $('#pn')?.value.trim();
    if (!n) return toast('Informe o nome da pessoa');
    await q('INSERT INTO pessoas(nome, chave_pix) VALUES(?, ?)', [n, $('#pp')?.value.trim() || null]);
    closeSheet();
    toast('Pessoa adicionada');
    if (S.l) {
      // Se estava no meio do rateio, recarrega a lista
      const Ps = (await q('SELECT * FROM pessoas ORDER BY nome')).rows;
      S.ps = Ps;
      renderRateio(Ps, S.rt);
    } else {
      go();
    }
  },
  editp: async d => {
    const p = (await q('SELECT * FROM pessoas WHERE id = ?', [d.id])).rows[0];
    openSheet(`
      <h2>Editar Cadastro</h2>
      <div class="group">
        <div class="cell">
          <input id="pn" class="field bold" value="${esc(p.nome)}" placeholder="Nome">
        </div>
        <div class="cell">
          <input id="pp" class="field" value="${esc(p.chave_pix || '')}" placeholder="Chave Pix">
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn primary" data-a="svpessoa" data-id="${d.id}">Salvar alterações</button>
      </div>`);
  },
  svpessoa: async d => {
    const n = $('#pn')?.value.trim();
    if (!n) return toast('Informe o nome');
    await q('UPDATE pessoas SET nome = ?, chave_pix = ? WHERE id = ?', [n, $('#pp')?.value.trim() || null, d.id]);
    closeSheet();
    toast('Cadastro atualizado');
    go();
  },
  delp: async d => {
    const ok = await confirmUI(
      'Excluir pessoa',
      'Se houver despesas ou rateios vinculados a esta pessoa, a exclusão será bloqueada para proteger o histórico financeiro.',
      'Excluir',
      1
    );
    closeSheet();
    if (!ok) return;
    try {
      await q('DELETE FROM pessoas WHERE id = ?', [d.id]);
      S.pessoa = null;
      toast('Pessoa excluída');
      go();
    } catch {
      toast('Não é possível excluir: existem rateios vinculados.');
    }
  },
  rpago: async (d, el) => {
    await q('UPDATE rateio_lancamento SET pago = ? WHERE id = ?', [el.checked ? 1 : 0, d.id]);
    toast(el.checked ? 'Pagamento marcado' : 'Pagamento pendente');
    go();
  },
  cobra: async d => {
    let a = S.g[d.pid];
    if (!a?.length) {
      const rows = (await q(`
        SELECT r.id, r.pago, r.valor_fracao v, l.descricao d, b.nome banco,
          f.mes_referencia, f.data_vencimento, p.nome, p.chave_pix, p.id pid
        FROM rateio_lancamento r
        JOIN lancamentos l ON l.id = r.lancamento_id
        JOIN faturas f ON f.id = l.fatura_id
        JOIN bancos b ON b.id = f.banco_id
        JOIN pessoas p ON p.id = r.pessoa_id
        WHERE r.pessoa_id = ? AND f.mes_referencia = ?
        ORDER BY b.nome COLLATE NOCASE, l.data_transacao DESC, l.id DESC
      `, [d.pid, S.mes])).rows;
      a = rows;
      S.g[d.pid] = rows;
    }
    if (!a?.length) return;
    modalCobranca(a, S.mes);
  },
  sharetext: async d => {
    const txt = decodeURIComponent(d.txt);
    try {
      if (navigator.share) {
        await navigator.share({ text: txt });
        toast('Cobrança compartilhada');
        return;
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
    await navigator.clipboard.writeText(txt);
    toast('Texto da cobrança copiado');
  },
  copytext: async d => {
    const txt = decodeURIComponent(d.txt);
    await navigator.clipboard.writeText(txt);
    toast('Texto da cobrança copiado');
  },
  copyemv: async d => {
    const txt = decodeURIComponent(d.txt);
    await navigator.clipboard.writeText(txt);
    toast('Código Pix copiado');
  },
  copypix: async d => {
    const p = (await q('SELECT chave_pix FROM pessoas WHERE id = ?', [d.id])).rows[0];
    if (!p?.chave_pix) return;
    await navigator.clipboard.writeText(p.chave_pix);
    toast('Chave Pix copiada com sucesso');
  },
  disconn: async d => {
    const prov = d.prov;
    try {
      if (prov === 'google') await oauthService.disconnectGoogle();
      else if (prov === 'microsoft') await oauthService.disconnectMicrosoft();
      toast(prov === 'google' ? 'Gmail desconectado' : 'Outlook desconectado');
    } catch (e) {
      toast(emsg(e));
    }
    go();
  },
  gauth: async () => {
    try {
      await oauthService.startGoogleAuth();
      toast('Gmail conectado com sucesso!');
    } catch (e) {
      toast(emsg(e));
    }
    go();
  },
  mauth: async () => {
    try {
      await oauthService.startMicrosoftAuth();
    } catch (e) {
      toast(emsg(e));
      go();
    }
  },
  gbusca: async () => {
    const imp = S.imp;
    if (!imp || !await importBusy(imp, 'Buscando mensagens no Gmail…')) return;
    if (!navigator.onLine) {
      imp.error = 'Você está offline. Conecte-se à internet para acessar suas mensagens.';
      return endImportBusy(imp);
    }
    const t = $('#gq')?.value.trim() || 'fatura';
    const q = /newer_than/.test(t) ? t : t + ' newer_than:90d';
    imp.q = t;
    imp.qeff = q;
    try {
      const result = await oauthService.searchGmail(q, 12);
      S.msgs = result.messages;
      imp.searched = true;
      imp.nextPage = result.nextPage || null;
      imp.error = null;
    } catch (e) {
      imp.error = emsg(e);
    } finally {
      await endImportBusy(imp);
    }
  },
  mbusca: async () => {
    const imp = S.imp;
    if (!imp || !await importBusy(imp, 'Buscando mensagens no Outlook…')) return;
    if (!navigator.onLine) {
      imp.error = 'Você está offline. Conecte-se à internet para acessar suas mensagens.';
      return endImportBusy(imp);
    }
    const t = $('#gq')?.value.trim() || 'fatura';
    imp.q = t;
    try {
      const result = await oauthService.searchOutlook(t, 12);
      S.msgs = result.messages;
      imp.searched = true;
      imp.nextPage = result.nextPage || null;
      imp.error = null;
    } catch (e) {
      imp.error = emsg(e);
    } finally {
      await endImportBusy(imp);
    }
  },
  loadmore: async () => {
    const imp = S.imp;
    if (!imp?.nextPage || !await importBusy(imp, 'Carregando mais mensagens…')) return;
    const page = imp.nextPage;
    try {
      const result = imp.origin === 'gmail'
        ? await oauthService.searchGmail(imp.qeff || imp.q || 'fatura', 12, page)
        : await oauthService.searchOutlook(imp.q || 'fatura', 12, page);
      S.msgs = [...S.msgs, ...result.messages];
      imp.nextPage = result.nextPage || null;
      imp.error = null;
    } catch (e) {
      imp.error = emsg(e);
    } finally {
      await endImportBusy(imp);
    }
  },
  setchip: d => {
    if (S.imp) S.imp.q = d.k;
    const qEl = $('#gq');
    if (qEl) qEl.value = d.k;
    go();
  },
  gpick: async d => {
    const imp = S.imp;
    const m = S.msgs[d.i];
    if (!m || !imp || !await importBusy(imp, 'Verificando opções da mensagem…')) return;
    try {
      const atts = await m.listAttachments();
      m._atts = atts.filter(a => {
        try { importFileKind(a.name, a.mimeType); return !a.size || a.size <= MAX_IMPORT_BYTES; }
        catch { return false; }
      });
      imp.busy = false;
      imp.status = '';
      await go();
      openSheet(`
        <h2>Opções da mensagem</h2>
        <p class="footnote">${esc(m.subject)}</p>
        ${m._atts.length ? `<div class="action-list">${m._atts.map((a, j) => `<button type="button" data-a="att" data-i="${d.i}" data-j="${j}">Anexo: ${esc(a.name)}${a.size ? ` · ${(a.size / 1048576).toFixed(1)} MB` : ''}</button>`).join('')}</div>` : '<p class="footnote">Não há anexos PDF, HTML ou TXT de até 15 MB nesta mensagem.</p>'}
        <div class="action-list">
          <button type="button" data-a="frombody" data-i="${d.i}">Usar texto do e-mail</button>
          <button type="button" data-a="closesheet">Cancelar</button>
        </div>`);
    } catch (e) {
      imp.busy = false;
      imp.error = 'Não foi possível listar os anexos. Tente novamente ou use o texto do e-mail.';
      await go();
    }
  },
  frombody: async d => {
    closeSheet();
    const imp = S.imp;
    const m = S.msgs[d.i];
    if (!imp || !m || imp.busy || imp.saving) return;
    imp.retry = { type: 'frombody', i: +d.i };
    if (!await importBusy(imp, 'Preparando a leitura do e-mail…')) return;
    if (oauthService.isImported(m.key)) {
      const ok = await confirmUI('Mensagem já importada', 'Esta mensagem já foi importada antes. Deseja importar novamente?', 'Importar', 0);
      if (!ok) { await endImportBusy(imp); return; }
      imp.allowMessageDuplicate = true;
    }
    imp.msgKey = m.key;
    imp.step = 2;
    imp.status = 'Lendo o conteúdo do e-mail…';
    await go();
    try {
      await showImportPreview(imp, m.body || m.snippet || '');
    } catch (e) {
      if (S.imp && S.imp._session === imp._session) {
        S.imp.step = 2;
        S.imp.error = friendlyImportError(e);
      }
    } finally {
      await endImportBusy(imp);
    }
  },
  att: async d => {
    closeSheet();
    const imp = S.imp;
    const m = S.msgs[d.i];
    const a = (m._atts || [])[d.j];
    if (!imp || !a || imp.busy || imp.saving) return toast('Anexo indisponível. Tente novamente.');
    imp.retry = { type: 'att', i: +d.i, j: +d.j };
    try { importFileKind(a.name, a.mimeType); }
    catch (e) { imp.error = e.message; await go(); return; }
    if (a.size > MAX_IMPORT_BYTES) {
      imp.error = 'O anexo ultrapassa o limite de 15 MB. Escolha outro anexo ou use o texto do e-mail.';
      await go();
      return;
    }
    if (!await importBusy(imp, 'Preparando o anexo…')) return;
    if (oauthService.isImported(m.key)) {
      const ok = await confirmUI('Mensagem já importada', 'Esta mensagem já foi importada antes. Deseja importar novamente?', 'Importar', 0);
      if (!ok) { await endImportBusy(imp); return; }
      imp.allowMessageDuplicate = true;
    }
    imp.msgKey = m.key;
    imp.step = 2;
    imp.status = 'Baixando o anexo autorizado…';
    await go();
    try {
      const b = await a.download();
      if (b.byteLength > MAX_IMPORT_BYTES) throw Error('O anexo ultrapassa o limite de 15 MB.');
      const kind = validateImportFile({ name: a.name, type: a.mimeType || '', size: b.byteLength }, b);
      const content = kind === 'pdf' ? await pdfText(b, async (page, total) => {
        if (S.imp !== imp) return;
        imp.status = `Lendo página ${page} de ${total}…`;
        imp.progress = { current: page, total };
        await go();
      }) : utf(b);
      if (S.imp !== imp) return;
      await showImportPreview(imp, content);
    } catch (e) {
      if (S.imp && S.imp._session === imp._session) {
        S.imp.step = 2;
        S.imp.error = friendlyImportError(e);
      }
    } finally {
      await endImportBusy(imp);
    }
  },
  parse: async () => {
    const imp = S.imp;
    if (!imp || imp.busy || imp.saving) return;
    const f = $('#fl')?.files?.[0] || imp.sourceFile || null;
    const rawText = $('#tx')?.value;
    const tx = rawText !== undefined ? rawText : (imp.sourceText || '');
    if (!f && !tx.trim()) {
      imp.error = 'Selecione um arquivo ou cole o texto da fatura para continuar.';
      await go();
      return;
    }
    if (f) {
      imp.origin = 'arquivo';
      imp.sourceFile = f;
      imp.retry = { type: 'file' };
    } else {
      imp.origin = imp.origin || 'texto';
      imp.sourceText = tx;
      imp.retry = { type: 'text' };
    }
    imp.step = 2;
    imp.allowDuplicate = false;
    if (!await importBusy(imp, f ? 'Validando o arquivo…' : 'Interpretando o texto…')) return;
    try {
      let content = tx;
      if (f) {
        const kind = validateImportFile(f);
        imp.status = kind === 'pdf' ? 'Lendo o arquivo PDF…' : 'Lendo o arquivo…';
        await go();
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (bytes.byteLength > MAX_IMPORT_BYTES) throw Error('O arquivo ultrapassa o limite de 15 MB. Escolha um arquivo menor.');
        const validatedKind = validateImportFile(f, bytes);
        content = validatedKind === 'pdf'
          ? await pdfText(bytes, async (page, total) => {
              if (S.imp !== imp) return;
              imp.status = `Lendo página ${page} de ${total}…`;
              imp.progress = { current: page, total };
              await go();
            })
          : utf(bytes);
      }
      if (S.imp === imp) await showImportPreview(imp, content);
    } catch (e) {
      if (S.imp && S.imp._session === imp._session) {
        S.imp.step = 2;
        S.imp.error = friendlyImportError(e);
      }
    } finally {
      const fl = $('#fl');
      if (fl) fl.value = '';
      await endImportBusy(imp);
    }
  },
  impretry: async () => {
    const imp = S.imp;
    if (!imp || imp.busy || imp.saving) return;
    const retry = imp.retry;
    imp.error = null;
    if (retry?.type === 'frombody') return A.frombody({ i: retry.i });
    if (retry?.type === 'att') return A.att({ i: retry.i, j: retry.j });
    if (retry?.type === 'file' && imp.sourceFile) return A.parse();
    if (retry?.type === 'text' && imp.sourceText) return A.parse();
    imp.step = 2;
    await go();
    toast('Selecione o arquivo ou cole o texto novamente para repetir a leitura.');
  },
  edititem: d => {
    syncPreviewFields();
    const i = S.imp.p.itens[+d.k];
    S.editK = +d.k;
    openSheet(`
      <h2>Editar Lançamento</h2>
      <div class="group">
        <label class="cell">
          <span class="grow">
            <span class="field-label">Descrição</span>
            <input id="is" class="field bold" value="${esc(i.s)}">
          </span>
        </label>
        <label class="cell">
          <span class="grow">
            <span class="field-label">Data</span>
            <input id="idat" class="field" type="date" value="${esc(i.d || '')}">
          </span>
        </label>
        <label class="cell">
          <span class="grow">
            <span class="field-label">Valor</span>
            <input id="iv" class="field money bold" inputmode="decimal" value="${esc(i.v)}">
          </span>
        </label>
      </div>
      <div class="actions">
        <button type="button" class="btn primary" data-a="svitem">Salvar</button>
        <button type="button" class="btn danger" data-a="rmit">Remover lançamento</button>
      </div>`);
  },
  svitem: () => {
    const it = S.imp.p.itens[S.editK];
    it.s = $('#is').value.trim();
    it.d = $('#idat').value;
    it.v = f2($('#iv').value).toFixed(2);
    S.imp.p.soma = S.imp.p.itens.reduce((a, i) => a + (+i.v), 0).toFixed(2);
    closeSheet();
    go();
  },
  rmit: () => {
    S.imp.p.itens.splice(S.editK, 1);
    if (S.imp.p.m) S.imp.p.m.splice(S.editK, 1);
    S.imp.p.soma = S.imp.p.itens.reduce((a, i) => a + (+i.v), 0).toFixed(2);
    closeSheet();
    go();
  },
  savefat: async () => {
    const imp = S.imp;
    if (!imp?.p || imp.busy || imp.saving) return;
    syncPreviewFields();
    const p = imp.p, nome = p.banco.trim();
    if (!nome) return toast('Informe o banco');
    const tot = +p.total, venc = p.venc, mes = p.mes;
    if (!(tot >= 0) || !mes) return toast('Total ou mês inválidos');
    if (imp.duplicate && !imp.allowDuplicate) {
      imp.step = 3;
      imp.error = 'Revise a fatura existente e autorize a importação duplicada antes de confirmar.';
      return go();
    }
    // O lock é síncrono para impedir que dois toques iniciem gravações concorrentes.
    imp.saving = true;
    imp.status = 'Salvando fatura com segurança…';
    imp.error = null;
    await go();
    try {
      let rateios = 0;
      const items = [];
      for (let i = 0; i < p.itens.length; i++) {
        const it = p.itens[i], description = it.s.trim(), value = +it.v;
        if (!description || !Number.isFinite(value)) continue;
        const row = {
          date: it.d || null,
          description,
          value,
          installments: it.n_parcelas || null,
          installmentNumber: it.parcela_atual || null,
          installmentGroup: it.grupo_parcela_id || null,
          recurring: !!it.recorrente,
          ownerId: null,
          splits: []
        };
        const match = p.auto !== false ? p.m?.[i] : null;
        if (match) {
          const totalCents = Math.round(value * 100);
          const amounts = cents(totalCents, match.sh.map(x => x.pct));
          row.splits = match.sh.map((share, j) => ({
            personId: share.pid,
            amount: amounts[j] / 100,
            percentage: totalCents ? +(amounts[j] / totalCents * 100).toFixed(4) : 0,
            paid: false
          }));
          if (match.sh.length === 1) row.ownerId = match.sh[0].pid;
          rateios++;
        }
        if (it._rateioSugerido) {
          const suggested = it._rateioSugerido;
          const totalCents = Math.round(value * 100);
          const percentage = suggested.porcentagem || (suggested.valor_fracao / value) * 100;
          const amount = cents(totalCents, [percentage])[0];
          row.splits.push({
            personId: suggested.pessoa_id,
            amount: amount / 100,
            percentage: totalCents ? +(amount / totalCents * 100).toFixed(4) : 0,
            paid: !!suggested.pago
          });
          rateios++;
        }
        items.push(row);
      }

      const result = await importInvoice({
        bank: nome,
        month: mes,
        total: tot,
        due: venc || null,
        allowDuplicate: !!imp.allowDuplicate,
        items
      });
      if (S.imp !== imp) return;
      if (result?.duplicate) {
        imp.saving = false;
        imp.status = '';
        imp.step = 3;
        imp.duplicate = result.duplicate;
        imp.p.duplicate = result.duplicate;
        imp.allowDuplicate = false;
        imp.error = 'Já existe uma fatura deste banco e competência. Confira os dados e autorize se deseja manter ambas.';
        await go();
        return;
      }
      if (imp.msgKey) oauthService.markImported(imp.msgKey);
      S.imp = null;
      S.fat = result.id;
      S.tab = 'faturas';
      S.mes = mes;
      toast(rateios ? `Fatura salva · ${rateios} rateios reaproveitados` : 'Fatura salva com sucesso');
      await go();
    } catch (error) {
      if (S.imp === imp) {
        imp.saving = false;
        imp.status = '';
        imp.step = 4;
        imp.error = friendlyImportError(error);
        await go();
      }
      throw error;
    }
  },
  ratear: async d => {
    const l = S.l = (await q('SELECT * FROM lancamentos WHERE id = ?', [d.id])).rows[0];
    const Ps = (await q('SELECT * FROM pessoas ORDER BY nome')).rows;
    const Rt = (await q('SELECT * FROM rateio_lancamento WHERE lancamento_id = ?', [l.id])).rows;
    if (!Ps.length) return toast('Cadastre pessoas participantes primeiro');
    S.rmode = 'v';
    S.rt = Rt;
    S.ps = Ps;
    renderRateio(Ps, Rt);
  },
  togglerecl: async (d, el) => {
    // Handler para o toggle de recorrência na folha de rateio
    const novoValor = el.checked ? 1 : 0;
    await q('UPDATE lancamentos SET recorrente = ? WHERE id = ?', [novoValor, S.l.id]);
    S.l.recorrente = novoValor;
    toast(novoValor ? 'Marcado como assinatura mensal' : 'Assinatura mensal removida');
    // Re-renderiza a folha para atualizar o estado
    renderRateio(S.ps, S.rt);
  },
  rmode: d => {
    const box = $('#sheet');
    const s = [...box.querySelectorAll('.rat-row')].map(row => ({
      c: row.querySelector('input[type=checkbox]'),
      v: f2(row.querySelector('.rv').value)
    }));
    const prev = S.rmode;
    S.rmode = d.k;
    const Rt = S.ps.map(p => {
      const row = s.find(x => +x.c.dataset.pid === p.id);
      if (!row || !row.c.checked || isNaN(row.v)) return S.rt.find(x => x.pessoa_id === p.id);
      if (prev === 'p' && S.rmode === 'v') return { pessoa_id: p.id, valor_fracao: (S.l.valor * row.v) / 100, porcentagem: row.v };
      if (prev === 'v' && S.rmode === 'p') return { pessoa_id: p.id, valor_fracao: row.v, porcentagem: S.l.valor ? (row.v / S.l.valor) * 100 : 0 };
      return { pessoa_id: p.id, valor_fracao: row.v, porcentagem: row.v };
    }).filter(Boolean);
    S.rt = Rt;
    renderRateio(S.ps, Rt);
  },
  igual: () => {
    const c = [...$('#sheet').querySelectorAll('input[type=checkbox]:checked')];
    if (!c.length) return toast('Selecione ao menos uma pessoa');
    const pct = S.rmode === 'p';
    c.forEach(x => {
      x.closest('.rat-row').querySelector('.rv').value = (pct ? 100 / c.length : S.l.valor / c.length).toFixed(2);
    });
    rateioRest();
  },
  ratclear: () => {
    $('#sheet').querySelectorAll('input[type=checkbox]').forEach(c => (c.checked = false));
    $('#sheet').querySelectorAll('.rv').forEach(i => (i.value = ''));
    rateioRest();
  },
  reuse: async () => {
    const f = (await q(`
      SELECT b.nome banco, f.mes_referencia mes
      FROM lancamentos l
      JOIN faturas f ON f.id = l.fatura_id
      JOIN bancos b ON b.id = f.banco_id
      WHERE l.id = ?
    `, [S.l.id])).rows[0];

    const M = await casar(f.banco, f.mes, [{ s: S.l.descricao, v: S.l.valor }]);
    if (!M[0]) return toast('Nenhum rateio anterior correspondente');
    modalReaproveitamento(M[0], S.l.id);
  },
  applyreuse: async d => {
    closeSheet();
    const f = (await q(`
      SELECT b.nome banco, f.mes_referencia mes
      FROM lancamentos l
      JOIN faturas f ON f.id = l.fatura_id
      JOIN bancos b ON b.id = f.banco_id
      WHERE l.id = ?
    `, [d.lid])).rows[0];

    const M = await casar(f.banco, f.mes, [{ s: S.l.descricao, v: S.l.valor }]);
    if (!M[0]) return;
    const Rt = M[0].sh.map(x => ({
      pessoa_id: x.pid,
      valor_fracao: (S.l.valor * x.pct) / 100,
      porcentagem: x.pct
    }));
    S.rt = Rt;
    renderRateio(S.ps, Rt, `Reaproveitado · ${M[0].info}`);
  },
  svrat: async () => {
    const l = S.l, T = Math.round(l.valor * 100), pct = S.rmode === 'p';
    const s = [...$('#sheet').querySelectorAll('input[type=checkbox]:checked')].map(c => ({
      pid: +c.dataset.pid,
      v: f2(c.closest('.rat-row').querySelector('.rv').value)
    }));
    if (!s.length || s.some(x => isNaN(x.v))) return toast('Preencha os valores de cada participante');

    let c;
    if (pct) {
      if (Math.abs(s.reduce((a, x) => a + x.v, 0) - 100) > 0.05) return toast('Percentuais devem somar 100%');
      c = s.map(x => Math.round((T * x.v) / 100));
    } else {
      c = s.map(x => Math.round(x.v * 100));
    }

    const df = T - c.reduce((a, b) => a + b, 0);
    if (!pct && Math.abs(df) > s.length) return toast('A soma dos valores difere do total de ' + R(l.valor));
    // Ajuste de centavos na última pessoa
    c[c.length - 1] += df;

    const old = Object.fromEntries((await q('SELECT pessoa_id, pago FROM rateio_lancamento WHERE lancamento_id = ?', [l.id])).rows.map(r => [r.pessoa_id, r.pago]));

    await tx([
      ['DELETE FROM rateio_lancamento WHERE lancamento_id = ?', [l.id]],
      ...s.map((x, i) => [
        'INSERT INTO rateio_lancamento(lancamento_id, pessoa_id, valor_fracao, porcentagem, pago) VALUES(?, ?, ?, ?, ?)',
        [l.id, x.pid, c[i] / 100, T ? +(c[i] / T * 100).toFixed(4) : 0, old[x.pid] || 0]
      ]),
      ['UPDATE lancamentos SET dono_id = ? WHERE id = ?', [s.length === 1 ? s[0].pid : null, l.id]]
    ]);

    closeSheet();
    toast('Rateio salvo com sucesso');
    go();
  },
  closesheet: () => {
    if (!S.sheetLock) closeSheet();
  },
  cnfy: () => {
    const r = S._cnf;
    S._cnf = null;
    r?.(true);
  },
  cnfn: () => {
    const r = S._cnf;
    S._cnf = null;
    closeSheet();
    r?.(false);
  },
  pwok: () => {
    const p = $('#pw')?.value;
    const x = S.pwd;
    S.pwd = null;
    closeSheet();
    x?.resolve(p || '');
  },
  pwno: () => {
    const x = S.pwd;
    S.pwd = null;
    closeSheet();
    x?.reject(Error('Cancelado'));
  },
  exp: async () => {
    const b = await call('export');
    const u = URL.createObjectURL(new Blob([b], { type: 'application/vnd.sqlite3' }));
    Object.assign(document.createElement('a'), {
      href: u,
      download: `faturas-${hojeISO()}.sqlite3`
    }).click();
    setTimeout(() => URL.revokeObjectURL(u), 9000);
    toast('Backup .sqlite3 exportado');
  },
  imp_sqlite: async () => {
    const ok = await confirmUI(
      'Restaurar backup',
      '⚠️ ATENÇÃO: Esta ação substituirá TODOS os dados atuais (faturas, lançamentos, pessoas, rateios) pelo conteúdo do arquivo de backup. Esta ação é IRREVERSÍVEL.',
      'Confirmar restauração',
      1
    );
    if (!ok) return;
    closeSheet();
    const input = $('#fl_sqlite');
    if (!input) return toast('Erro: input de arquivo não encontrado');
    input.onchange = async () => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      if (!file.name.endsWith('.sqlite3')) return toast('Selecione um arquivo .sqlite3 válido');
      try {
        const buffer = await file.arrayBuffer();
        // O worker recebe parâmetros em um objeto; passar o ArrayBuffer
        // diretamente faz o spread descartá-lo e resulta em um banco vazio.
        const result = await call('restore', { buffer });
        if (result?.ok) {
          toast('Backup restaurado com sucesso! Recarregando...');
          // Recarrega completamente o estado
          S.fat = null;
          S.pessoa = null;
          S.imp = null;
          await go('inicio');
        } else {
          toast('Erro ao restaurar: ' + (result?.err || 'Erro desconhecido'));
        }
      } catch (e) {
        toast('Erro ao restaurar: ' + e.message);
      }
    };
    input.click();
  },
  vergrupo: async d => {
    if (S._groupLoading) return;
    S._groupLoading = true;
    openSheet('<h2>Carregando parcelas…</h2><p class="footnote">Buscando os detalhes do grupo.</p>');
    try {
      const grupo = JSON.parse(d.grupo);
      const result = await verGrupo(grupo);
      openSheet(result);
    } catch (error) {
      openSheet(`<h2>Não foi possível abrir o grupo</h2><p class="footnote">${esc(emsg(error))}</p><button type="button" class="btn" data-a="closesheet">Fechar</button>`);
    } finally {
      S._groupLoading = false;
    }
  },
  addrec: d => {
    const idx = +d.idx;
    const p = S.imp?.p;
    const rec = p?.recorrentesSugeridos?.[idx];
    if (!rec || !p) return;
    // Adiciona o item à lista de itens da importação
    p.itens.push({
      d: '', // data será preenchida depois se necessário
      s: rec.descricao,
      v: rec.valor.toFixed(2),
      n_parcelas: null,
      parcela_atual: null,
      grupo_parcela_id: null,
      recorrente: true,
      _rateioSugerido: rec.rateio // marca para aplicar rateio ao salvar
    });
    p.soma = p.itens.reduce((a, i) => a + (+i.v), 0).toFixed(2);
    // Remove da lista de sugeridos
    p.recorrentesSugeridos.splice(idx, 1);
    go();
  },
  togglerec: async d => {
    const grupo = JSON.parse(d.grupo);
    const { grupo_parcela_id, banco, descricao_base } = grupo;
    // Atualiza todos os lançamentos do grupo para recorrente=1
    if (grupo_parcela_id) {
      await q('UPDATE lancamentos SET recorrente = 1 WHERE grupo_parcela_id = ?', [grupo_parcela_id]);
    } else {
      // Para recorrentes identificados por descrição normalizada + banco
      // Busca os IDs em JS e atualiza
      const rows = (await q(`
        SELECT l.id
        FROM lancamentos l
        JOIN faturas f ON f.id = l.fatura_id
        JOIN bancos b ON b.id = f.banco_id
        WHERE b.nome = ? AND l.recorrente = 0
      `, [banco])).rows;
      const targetNorm = norm(descricao_base);
      const ids = rows.filter(r => norm(r.descricao) === targetNorm).map(r => r.id);
      if (ids.length) {
        await q(`UPDATE lancamentos SET recorrente = 1 WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      }
    }
    closeSheet();
    toast('Marcado como assinatura mensal');
    go();
  }
};

// ==========================================================================
// Ouvintes de Eventos Globais
// ==========================================================================
document.addEventListener('click', e => {
  const a = e.target.closest('[data-a]');
  if (!a || a.tagName === 'SELECT') return;
  if (a.dataset.a === 'rpago') return;
  dispatchAction(a.dataset.a, a.dataset, a);
});

document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'fl' && t.files?.[0]) dispatchAction('parse');
  if (t.dataset.a === 'rpago') dispatchAction('rpago', t.dataset, t);
  if (t.tagName === 'SELECT' && t.dataset.a) dispatchAction(t.dataset.a, t.dataset, t);
  if (t.closest?.('.rat-row')) rateioRest();
});

document.addEventListener('input', e => {
  if (e.target.classList.contains('rv')) rateioRest();
  if (e.target.dataset.a === 'fsearch') {
    S.fq = e.target.value;
    clearTimeout(S._fsearchTimer);
    const start = e.target.selectionStart;
    S._fsearchTimer = setTimeout(() => go().then(() => {
      const campo = document.querySelector('[data-a="fsearch"]');
      if (campo) {
        campo.focus();
        campo.setSelectionRange(start, start);
      }
    }), 140);
  }
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#sheetroot').hidden && !S.sheetLock) closeSheet();
  const a = e.target.closest?.('[data-a][role=button]');
  if (a && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    dispatchAction(a.dataset.a, a.dataset, a);
  }
});

window.addEventListener('online', () => S.tab && go());
window.addEventListener('offline', () => S.tab && go());

// Inicializa a visualização
go();
