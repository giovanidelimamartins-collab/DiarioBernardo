import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { App as CapApp } from '@capacitor/app';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  initializeFirestore, persistentLocalCache, memoryLocalCache, doc, collection,
  onSnapshot, setDoc, runTransaction, updateDoc, deleteField,
  getDocs, query, where, serverTimestamp, Timestamp
} from 'firebase/firestore';
import Chart from 'chart.js/auto';

/* ===================== estado ===================== */
const VERSAO = '1.1';
const NATIVO = Capacitor.isNativePlatform();
const DIA = 86400000, H = 3600000, MIN = 60000;
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};
const CONFIG_PADRAO = {
  bebe: 'Bernardo', nascimento: '',
  marcas: ['Pampers', 'Huggies', 'Turma da Mônica', 'MamyPoko'],
  mlPadrao: 90,
  mamaAtivo: true, mamaModo: 'intervalo', mamaIntervalo: 3, mamaHorarios: '00:00, 03:00, 06:00, 09:00, 12:00, 15:00, 18:00, 21:00',
  fraldaAtivo: true, fraldaModo: 'intervalo', fraldaIntervalo: 3, fraldaHorarios: '07:00, 10:00, 13:00, 16:00, 19:00, 22:00',
  vitAtivo: true, vitNome: 'Vitamina D', vitDose: '2 gotas', vitHora: '09:00',
  // estoque
  formulaNome: 'Aptamil Profutura', mlPorScoop: 30, gScoop: 0, avisoDias: 3
};
const TAMANHOS = ['RN', 'P', 'M', 'G', 'XG', 'XXG'];
const TIPOS_ESTOQUE = ['lata', 'pacote', 'ajuste', 'descarte'];

let device = LS.get('bb_device', null);
if (!device) { device = { id: rid(16), nome: '' }; LS.set('bb_device', device); }

// registros guardados por id (inclui apagados, para sincronizar a exclusão)
let docsIniciais = LS.get('bb_docs', null) || {};
if (!Object.keys(docsIniciais).length) { for (const e of LS.get('bb_events', [])) if (e && e.id) docsIniciais[e.id] = e; }

const S = {
  docs: docsIniciais,
  events: [],
  config: { ...CONFIG_PADRAO, ...LS.get('bb_config', {}) },
  sync: LS.get('bb_sync', null),   // {cfg:{...}, fam:'...'}
  devices: {},
  online: false,
  tela: 'inicio',
  calMes: inicioMes(new Date()),
  calSel: chaveDia(Date.now()),
  grafDias: 7
};
rebuild();
let fbApp = null, db = null, unsubs = [];
let charts = [];

/* ===================== utilidades ===================== */
function rid(n = 20) {
  const c = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return Array.from(a, x => c[x % c.length]).join('');
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function pad(n) { return String(n).padStart(2, '0'); }
function num(v) { const n = Number(String(v ?? '').replace(',', '.')); return isFinite(n) ? n : 0; }
function fmt(n, dec = 0) { return Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: dec, maximumFractionDigits: dec }); }
function hhmm(t) { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function chaveDia(t) { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function inicioDia(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function inicioMes(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function paraInputDT(t) { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + hhmm(t); }
function deInputDT(v) { const t = new Date(v).getTime(); return isNaN(t) ? Date.now() : t; }
function limpo(o) { const r = {}; for (const [k, v] of Object.entries(o)) if (v !== undefined) r[k] = v; return r; }
function haQuanto(t) {
  const m = Math.max(0, Math.round((Date.now() - t) / MIN));
  if (m < 1) return 'agora mesmo';
  if (m < 60) return `há ${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 24) return `há ${h}h${r ? ' ' + pad(r) + 'min' : ''}`;
  const d = Math.floor(h / 24); return `há ${d} dia${d > 1 ? 's' : ''}`;
}
function nomeDia(t) {
  const hoje = inicioDia(Date.now()), d = inicioDia(t);
  if (d === hoje) return 'Hoje';
  if (d === hoje - DIA) return 'Ontem';
  return new Date(t).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
}
function textoDias(d) {
  if (d === null || d === undefined) return 'sem média ainda';
  if (d < 1) return 'menos de 1 dia';
  return `≈ ${fmt(d, d < 10 ? 1 : 0)} dias`;
}
function horarios(txt) {
  return String(txt || '').split(/[,;\s]+/).map(s => s.trim()).filter(s => /^\d{1,2}:\d{2}$/.test(s))
    .map(s => { const [h, m] = s.split(':').map(Number); return { h, m }; }).filter(x => x.h < 24 && x.m < 60);
}
function idade() {
  if (!S.config.nascimento) return '';
  const n = new Date(S.config.nascimento + 'T00:00').getTime();
  if (isNaN(n)) return '';
  const dias = Math.floor((inicioDia(Date.now()) - n) / DIA);
  if (dias < 0) return '';
  if (dias < 60) { const s = Math.floor(dias / 7), r = dias % 7; return `${s} semana${s !== 1 ? 's' : ''}${r ? ` e ${r} dia${r > 1 ? 's' : ''}` : ''}`; }
  const hoje = new Date(); const nd = new Date(n);
  let meses = (hoje.getFullYear() - nd.getFullYear()) * 12 + hoje.getMonth() - nd.getMonth();
  if (hoje.getDate() < nd.getDate()) meses--;
  return `${meses} meses`;
}
function toast(msg) {
  const el = document.getElementById('toast'); el.textContent = msg; el.classList.add('on');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('on'), 2400);
}
const $ = s => document.querySelector(s);
function rebuild() { S.events = Object.values(S.docs).filter(e => e && !e.deleted && e.type); }
function ordenados() { return [...S.events].sort((a, b) => b.t - a.t); }
function ultimo(tipo) { return ordenados().find(e => e.type === tipo); }
function doDia(t) { const i = inicioDia(t), f = i + DIA; return S.events.filter(e => e.t >= i && e.t < f); }
function icone(e) {
  return { mama: '🍼', fralda: '🧷', vit: '💊', descarte: '🗑️', lata: '🥫', pacote: '📦', ajuste: '⚖️' }[e.type] || '•';
}
function modoMama(e) {
  if (e.modo) return e.modo;
  return Number(e.ml || 0) > 0 ? 'formula' : 'peito';   // registros antigos
}
/* ml de fórmula que um registro consome */
function mlFormula(e) {
  if (e.type === 'descarte') return num(e.ml);
  if (e.type !== 'mama') return 0;
  return modoMama(e) === 'peito' ? 0 : num(e.ml);
}
function descMama(e, curto) {
  const m = modoMama(e), ml = num(e.ml);
  if (m === 'peito') return 'Peito';
  if (m === 'misto') return curto ? `Peito + ${ml}` : `Peito + ${ml} ml de fórmula`;
  return curto ? `${ml} ml` : `${ml} ml de fórmula`;
}

/* ===================== estoque (calculado dos registros) ===================== */
// O estoque nunca é "descontado" e salvo: ele é recalculado a partir dos registros
// sincronizados. Assim os 2 celulares chegam sempre ao mesmo número, sem desconto em dobro,
// e editar/apagar um registro corrige o estoque automaticamente.
function calcEstoque() {
  const c = S.config, mps = num(c.mlPorScoop) || 30, agora = Date.now();
  const rank = e => (['lata', 'pacote', 'ajuste'].includes(e.type) ? 0 : 1);
  const ord = [...S.events].sort((a, b) => a.t - b.t || rank(a) - rank(b));
  const f = { ativo: false, g: 0, gScoop: 0, lata: null };
  const fr = {};
  const marca = m => fr[m] || (fr[m] = { qtd: 0, tamanho: '' });
  for (const e of ord) {
    if (e.type === 'lata') {
      f.ativo = true; f.g += num(e.pesoG); if (num(e.gScoop) > 0) f.gScoop = num(e.gScoop); f.lata = e;
    } else if (e.type === 'pacote') {
      const o = marca(e.marca || 'Sem marca'); o.qtd += num(e.qtd); if (e.tamanho) o.tamanho = e.tamanho;
    } else if (e.type === 'ajuste') {
      if (e.item === 'formula') { f.ativo = true; f.g = Math.max(0, num(e.valor)); if (num(e.gScoop) > 0) f.gScoop = num(e.gScoop); }
      else if (e.marca) { marca(e.marca).qtd = Math.max(0, Math.round(num(e.valor))); }
    } else if (e.type === 'mama' || e.type === 'descarte') {
      if (f.ativo) { const gs = f.gScoop || num(c.gScoop); f.g = Math.max(0, f.g - mlFormula(e) / mps * gs); }
    } else if (e.type === 'fralda') {
      if (e.marca && fr[e.marca]) fr[e.marca].qtd = Math.max(0, fr[e.marca].qtd - 1);
    }
  }
  const gs = f.gScoop || num(c.gScoop);
  // médias de consumo dos últimos 7 dias (usa todo o histórico, mesmo antes do cadastro do estoque)
  const ini = agora - 7 * DIA;
  const rec = S.events.filter(e => e.t >= ini && e.t <= agora);
  const periodo = lista => {
    if (!lista.length) return null;
    const p = Math.min(...lista.map(e => e.t));
    return Math.min(7, Math.max(1, (agora - p) / DIA));
  };
  const alim = rec.filter(e => e.type === 'mama' || e.type === 'descarte');
  const pA = periodo(alim);
  const mlDia = pA ? alim.reduce((s, e) => s + mlFormula(e), 0) / pA : null;
  const gDia = mlDia && gs ? mlDia / mps * gs : null;
  const scoopsDia = mlDia ? mlDia / mps : null;
  const trocas = rec.filter(e => e.type === 'fralda');
  const pF = periodo(trocas);
  const frDia = pF ? trocas.length / pF : null;
  const totalFr = Object.values(fr).reduce((s, o) => s + o.qtd, 0);
  const res = {
    f, fr, gs, mps, gDia, scoopsDia, frDia, totalFr,
    scoops: gs ? f.g / gs : null,
    diasF: f.ativo ? (gDia ? f.g / gDia : (f.g <= 0 ? 0 : null)) : null,
    frAtivo: Object.keys(fr).length > 0,
    diasFr: Object.keys(fr).length ? (frDia ? totalFr / frDia : (totalFr <= 0 ? 0 : null)) : null
  };
  const lim = num(c.avisoDias) || 3;
  res.baixoF = f.ativo && res.diasF !== null && res.diasF <= lim;
  res.baixoFr = res.frAtivo && res.diasFr !== null && res.diasFr <= lim;
  return res;
}

/* ===================== persistência / sync ===================== */
function salvarLocal() { LS.set('bb_docs', S.docs); LS.set('bb_config', S.config); }
function refEv(id) { return doc(db, 'familias', S.sync.fam, 'eventos', id); }

async function gravarEvento(ev) {
  const ant = S.docs[ev.id];
  ev = limpo({ ...ev, upd: Date.now(), por: (ant && ant.por) || ev.por || device.nome || '' });
  delete ev.deleted; delete ev.srv;
  S.docs[ev.id] = ev; rebuild(); salvarLocal(); tudoMudou();
  if (db) { try { await setDoc(refEv(ev.id), { ...ev, srv: serverTimestamp() }); } catch (e) { console.warn(e); } }
}
async function apagarEvento(id) {
  const ant = S.docs[id]; if (!ant) return;
  const t = limpo({ ...ant, deleted: true, upd: Date.now() }); delete t.srv;
  S.docs[id] = t; rebuild(); salvarLocal(); tudoMudou();
  if (db) { try { await setDoc(refEv(id), { ...t, srv: serverTimestamp() }); } catch (e) { console.warn(e); } }
}
async function gravarConfig() {
  salvarLocal(); tudoMudou();
  if (db) { try { await setDoc(doc(db, 'familias', S.sync.fam), { config: S.config }, { merge: true }); } catch (e) { console.warn(e); } }
}

/* junta um documento vindo do Firebase com o que está no celular (vence o mais recente) */
function mesclar(d) {
  const r = d.data(); if (!r || !r.id) return false;
  if (r.srv && typeof r.srv.toMillis === 'function') r.srv = r.srv.toMillis(); else delete r.srv;
  const l = S.docs[r.id];
  if (l && (l.upd || 0) > (r.upd || 0)) return false;
  if (l && l.upd === r.upd && !!l.deleted === !!r.deleted && l.srv === r.srv) return false;
  S.docs[r.id] = r; return true;
}

function lerConfigFirebase(txt) {
  const cfg = {};
  const re = /["']?(apiKey|authDomain|projectId|storageBucket|messagingSenderId|appId|databaseURL)["']?\s*:\s*["']([^"']+)["']/g;
  let m; while ((m = re.exec(txt))) cfg[m[1]] = m[2];
  if (!cfg.apiKey || !cfg.projectId || !cfg.appId) return null;
  return cfg;
}
function codigoConvite() {
  const j = JSON.stringify({ c: S.sync.cfg, f: S.sync.fam });
  return 'BERNARDO-' + btoa(unescape(encodeURIComponent(j)));
}
function lerConvite(txt) {
  try {
    const t = txt.trim().replace(/^BERNARDO-/, '').replace(/\s/g, '');
    const j = JSON.parse(decodeURIComponent(escape(atob(t))));
    if (j.c && j.f && j.c.apiKey) return { cfg: j.c, fam: j.f };
  } catch {}
  return null;
}
function chaveCursor() { return 'bb_cursor_' + S.sync.fam; }

async function pararSync() {
  unsubs.forEach(u => { try { u(); } catch {} }); unsubs = [];
  if (fbApp) { try { await deleteApp(fbApp); } catch {} }
  fbApp = null; db = null; S.online = false; S.devices = {};
}
function abrirFirebase(cfg) {
  fbApp = initializeApp(cfg, 'bb-' + Date.now());
  try { db = initializeFirestore(fbApp, { localCache: persistentLocalCache() }); }
  catch { db = initializeFirestore(fbApp, { localCache: memoryLocalCache() }); }
}

async function conectar(sync, criando) {
  await pararSync();
  abrirFirebase(sync.cfg);
  const famRef = doc(db, 'familias', sync.fam);
  // registra este aparelho (no máximo 2 celulares)
  await runTransaction(db, async tx => {
    const snap = await tx.get(famRef);
    const dados = snap.exists() ? snap.data() : {};
    if (!snap.exists() && !criando) throw new Error('NAO_EXISTE');
    const devs = { ...(dados.devices || {}) };
    if (!devs[device.id] && Object.keys(devs).length >= 2) throw new Error('LIMITE');
    devs[device.id] = { nome: device.nome || 'Celular', desde: (devs[device.id] && devs[device.id].desde) || Date.now() };
    const novo = { devices: devs };
    if (!dados.config) novo.config = S.config;
    tx.set(famRef, novo, { merge: true });
  });
  S.sync = sync; LS.set('bb_sync', sync);
  LS.del(chaveCursor()); LS.del('bb_full_' + sync.fam);
  await iniciarEscuta(true);
}

/* leitura completa (só na 1ª conexão ou na migração da v1.0) */
async function sincronizarTudo(enviarLocais) {
  const col = collection(db, 'familias', S.sync.fam, 'eventos');
  const snap = await getDocs(col);
  if (snap.metadata.fromCache) throw new Error('offline');
  const remotos = new Set(), semCarimbo = [];
  let cur = 0;
  snap.forEach(d => {
    remotos.add(d.id);
    if (!d.data().srv) semCarimbo.push(d.id);
    mesclar(d);
    const s = S.docs[d.id] && S.docs[d.id].srv; if (s > cur) cur = s;
  });
  // envia o que só existe neste celular (só ao ligar o celular pela 1ª vez)
  if (enviarLocais) for (const ev of Object.values(S.docs)) if (!remotos.has(ev.id)) {
    try { await setDoc(refEv(ev.id), { ...limpo(ev), srv: serverTimestamp() }); } catch {}
  }
  // carimba registros da v1.0 para entrarem na sincronização rápida
  for (const id of semCarimbo) { try { await setDoc(refEv(id), { srv: serverTimestamp() }, { merge: true }); } catch {} }
  LS.set(chaveCursor(), Math.max(cur, LS.get(chaveCursor(), 0) || 0));
  LS.set('bb_full_' + S.sync.fam, Date.now());
  rebuild(); salvarLocal(); tudoMudou();
}

async function iniciarEscuta(primeiraVez) {
  const famRef = doc(db, 'familias', S.sync.fam);
  unsubs.push(onSnapshot(famRef, snap => {
    const d = snap.data() || {};
    S.devices = d.devices || {};
    if (snap.exists() && !S.devices[device.id]) {
      toast('Este celular foi removido da sincronização');
      desconectar(); return;
    }
    if (d.config) { S.config = { ...CONFIG_PADRAO, ...d.config }; salvarLocal(); }
    S.online = true; tudoMudou();
  }, err => { console.warn(err); S.online = false; atualizarChip(); }));

  // sincronização rápida: só baixa o que mudou desde a última vez
  // leitura completa na 1ª vez e a cada 3 dias (confere se nada ficou para trás)
  let cur = LS.get(chaveCursor(), null);
  const ultimaCompleta = LS.get('bb_full_' + S.sync.fam, 0);
  if (cur === null || Date.now() - ultimaCompleta > 3 * DIA) {
    try { await sincronizarTudo(!!primeiraVez); cur = LS.get(chaveCursor(), 0); }
    catch (e) { console.warn(e); cur = cur || 0; }
  }
  if (!db) return;
  const pronto = LS.get(chaveCursor(), null) !== null;   // só avança o cursor depois da 1ª leitura completa
  const q = query(collection(db, 'familias', S.sync.fam, 'eventos'),
    where('srv', '>', Timestamp.fromMillis(Math.max(0, cur - 5 * MIN))));
  unsubs.push(onSnapshot(q, snap => {
    let mudou = false, c = LS.get(chaveCursor(), 0) || 0;
    snap.docChanges().forEach(ch => {
      if (ch.type === 'removed') return;
      if (mesclar(ch.doc)) mudou = true;
      const s = S.docs[ch.doc.id] && S.docs[ch.doc.id].srv; if (s > c) c = s;
    });
    if (pronto) LS.set(chaveCursor(), c);
    if (mudou) { rebuild(); salvarLocal(); tudoMudou(); }
  }, err => console.warn(err)));
}

async function desconectar() {
  if (S.sync) { LS.del(chaveCursor()); LS.del('bb_full_' + S.sync.fam); }
  await pararSync();
  S.sync = null; LS.del('bb_sync'); tudoMudou();
}
async function removerAparelho(id) {
  if (!db) return;
  await updateDoc(doc(db, 'familias', S.sync.fam), { ['devices.' + id]: deleteField() });
}

/* ===================== notificações ===================== */
let agendando = null;
function reagendar() { clearTimeout(agendando); agendando = setTimeout(agendarNotificacoes, 700); }
const NOTIF = { channelId: 'lembretes', smallIcon: 'ic_stat_bebe', iconColor: '#2e7d5b' };

async function prepararNotificacoes() {
  if (!NATIVO) return;
  try {
    await LocalNotifications.createChannel({
      id: 'lembretes', name: 'Lembretes do bebê', description: 'Mamadas, fraldas, vitamina e estoque',
      importance: 5, visibility: 1, vibration: true, lights: true, lightColor: '#2e7d5b'
    });
  } catch {}
  try {
    const p = await LocalNotifications.checkPermissions();
    if (p.display !== 'granted') await LocalNotifications.requestPermissions();
  } catch {}
}

async function agendarNotificacoes() {
  if (!NATIVO) return;
  try {
    const pend = await LocalNotifications.getPending();
    const lembretes = pend.notifications.filter(n => n.id < 9000);
    if (lembretes.length) await LocalNotifications.cancel({ notifications: lembretes.map(n => ({ id: n.id })) });
  } catch {}
  const c = S.config, agora = Date.now(), lista = [];
  let id = 1;
  const nome = c.bebe || 'bebê';
  const add = (at, title, body) => { if (at > agora + 5000 && id < 9000) lista.push({ id: id++, title, body, schedule: { at: new Date(at), allowWhileIdle: true }, ...NOTIF }); };
  const proximosFixos = (txt, dias) => {
    const out = [];
    for (let d = 0; d <= dias; d++) for (const { h, m } of horarios(txt)) {
      const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0);
      if (x.getTime() > agora) out.push(x.getTime());
    }
    return out.sort((a, b) => a - b);
  };
  if (c.mamaAtivo) {
    const u = ultimo('mama');
    const det = u ? `Última: ${descMama(u)} às ${hhmm(u.t)}` : 'Toque para registrar';
    if (c.mamaModo === 'intervalo') {
      if (u) {
        let at = u.t + Number(c.mamaIntervalo || 3) * H;
        if (at <= agora) at = agora + 10 * MIN;
        add(at, `🍼 Hora da mamada do ${nome}`, det);
        add(at + 30 * MIN, `🍼 Mamada do ${nome} atrasada`, det);
      }
    } else proximosFixos(c.mamaHorarios, 2).forEach(at => add(at, `🍼 Hora da mamada do ${nome}`, det));
  }
  if (c.fraldaAtivo) {
    const u = ultimo('fralda');
    const det = u ? `Última troca às ${hhmm(u.t)}${u.marca ? ' · ' + u.marca : ''}` : 'Toque para registrar';
    if (c.fraldaModo === 'intervalo') {
      if (u) {
        let at = u.t + Number(c.fraldaIntervalo || 3) * H;
        if (at <= agora) at = agora + 10 * MIN;
        add(at, `🧷 Hora de trocar a fralda do ${nome}`, det);
      }
    } else proximosFixos(c.fraldaHorarios, 2).forEach(at => add(at, `🧷 Hora de trocar a fralda do ${nome}`, det));
  }
  if (c.vitAtivo) {
    const deuHoje = doDia(agora).some(e => e.type === 'vit');
    const hm = horarios(c.vitHora)[0] || { h: 9, m: 0 };
    for (let d = 0; d < 7; d++) {
      if (d === 0 && deuHoje) continue;
      const x = new Date(); x.setDate(x.getDate() + d); x.setHours(hm.h, hm.m, 0, 0);
      add(x.getTime(), `💊 ${c.vitNome || 'Vitamina'} do ${nome}`, `Dose: ${c.vitDose || '-'}`);
    }
  }
  if (lista.length) { try { await LocalNotifications.schedule({ notifications: lista }); } catch (e) { console.warn(e); } }
}

/* aviso de estoque baixo: no máximo 1 vez por dia para cada item */
async function checarEstoque() {
  if (!NATIVO) return;
  const E = calcEstoque(), hoje = chaveDia(Date.now()), out = [];
  if (E.baixoF && LS.get('bb_aviso_formula', '') !== hoje) {
    LS.set('bb_aviso_formula', hoje);
    out.push({ id: 9101, title: '🥫 Fórmula acabando', body: `Restam ${fmt(Math.floor(E.scoops || 0))} scoops (${textoDias(E.diasF)}). Hora de comprar.` });
  }
  if (E.baixoFr && LS.get('bb_aviso_fralda', '') !== hoje) {
    LS.set('bb_aviso_fralda', hoje);
    out.push({ id: 9102, title: '🧷 Fraldas acabando', body: `Restam ${E.totalFr} fraldas (${textoDias(E.diasFr)}). Hora de comprar.` });
  }
  if (out.length) {
    try { await LocalNotifications.schedule({ notifications: out.map(n => ({ ...n, schedule: { at: new Date(Date.now() + 3000), allowWhileIdle: true }, ...NOTIF })) }); } catch (e) { console.warn(e); }
  }
}

/* ===================== render ===================== */
let checando = null;
function tudoMudou() { render(); reagendar(); clearTimeout(checando); checando = setTimeout(checarEstoque, 1500); }

function atualizarChip() {
  const ch = $('#chipSync');
  const n = Object.keys(S.devices).length;
  if (S.sync && S.online) ch.innerHTML = `<span class="bola on"></span><span>Sincronizado · ${n} cel.</span>`;
  else if (S.sync) ch.innerHTML = `<span class="bola"></span><span>Conectando…</span>`;
  else ch.innerHTML = `<span class="bola"></span><span>Só neste celular</span>`;
}

function render() {
  $('#hNome').textContent = S.config.bebe || 'Bebê';
  $('#hIdade').textContent = idade();
  atualizarChip();
  ({ inicio: rInicio, hist: rHist, cal: rCal, graf: rGraf, est: rEst, aj: rAj })[S.tela]();
}

function linhaEvento(e) {
  let tit = '', sub = '';
  if (e.type === 'mama') {
    const m = modoMama(e);
    tit = descMama(e);
    sub = m === 'peito' ? 'Mamada no peito' : m === 'misto' ? 'Mamada · peito + fórmula' : 'Mamada · fórmula';
  } else if (e.type === 'fralda') {
    tit = (e.xixi ? '<span class="tag t-xixi">Xixi</span>' : '') + (e.coco ? '<span class="tag t-coco">Cocô</span>' : '') + (!e.xixi && !e.coco ? 'Seca' : '');
    sub = 'Fralda' + (e.marca ? ' · ' + esc(e.marca) : '');
  } else if (e.type === 'vit') { tit = esc(e.nome || 'Vitamina'); sub = esc(e.dose || ''); }
  else if (e.type === 'descarte') { tit = `${num(e.ml)} ml descartados`; sub = 'Mamadeira preparada e descartada'; }
  else if (e.type === 'lata') { tit = `Lata ${esc(e.nome || 'de fórmula')} · ${fmt(num(e.pesoG))} g`; sub = `Estoque · ${fmt(num(e.gScoop), 1)} g por scoop`; }
  else if (e.type === 'pacote') { tit = `Pacote ${esc(e.marca)}${e.tamanho ? ' ' + esc(e.tamanho) : ''} · ${num(e.qtd)} un.`; sub = 'Estoque de fraldas'; }
  else if (e.type === 'ajuste') {
    if (e.item === 'formula') { tit = `Fórmula ajustada para ${fmt(num(e.valor))} g`; }
    else tit = `${esc(e.marca)} ajustada para ${num(e.valor)} un.`;
    sub = 'Ajuste manual do estoque';
  }
  if (e.obs) sub += ' · ' + esc(e.obs);
  if (e.por) sub += ` · <i>${esc(e.por)}</i>`;
  return `<div class="item" data-ev="${esc(e.id)}"><div class="ic">${icone(e)}</div>
    <div class="txt"><div class="tit">${tit}</div><div class="peq">${sub}</div></div>
    <div class="hora">${hhmm(e.t)}</div></div>`;
}

function proximoTexto(tipo) {
  const c = S.config;
  const ativo = tipo === 'mama' ? c.mamaAtivo : c.fraldaAtivo;
  if (!ativo) return 'lembrete desligado';
  const modo = tipo === 'mama' ? c.mamaModo : c.fraldaModo;
  if (modo === 'intervalo') {
    const u = ultimo(tipo); if (!u) return '';
    const at = u.t + Number(tipo === 'mama' ? c.mamaIntervalo : c.fraldaIntervalo) * H;
    return at < Date.now() ? `<b style="color:var(--perigo)">atrasada desde ${hhmm(at)}</b>` : `próxima às ${hhmm(at)}`;
  }
  const agora = new Date(); const hs = horarios(tipo === 'mama' ? c.mamaHorarios : c.fraldaHorarios);
  let melhor = null;
  for (let d = 0; d <= 1; d++) for (const { h, m } of hs) {
    const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0);
    if (x > agora && (!melhor || x < melhor)) melhor = x;
  }
  return melhor ? `próxima às ${hhmm(melhor)}` : '';
}

function resumoEstoque(E) {
  const lin = [];
  if (E.f.ativo) lin.push(`<div class="est-lin ${E.baixoF ? 'baixo' : ''}"><span>🥫 Fórmula</span><b>${E.scoops !== null ? fmt(Math.floor(E.scoops)) + ' scoops' : fmt(E.f.g) + ' g'}</b><span class="peq">${textoDias(E.diasF)}</span></div>`);
  if (E.frAtivo) lin.push(`<div class="est-lin ${E.baixoFr ? 'baixo' : ''}"><span>🧷 Fraldas</span><b>${E.totalFr} un.</b><span class="peq">${textoDias(E.diasFr)}</span></div>`);
  if (!lin.length) return `<div class="card" data-ir="est"><h2>📦 Estoque</h2><div class="peq">Cadastre a lata de fórmula e os pacotes de fralda para o app descontar sozinho. Toque aqui.</div></div>`;
  const alerta = (E.baixoF || E.baixoFr) ? `<div class="alerta">⚠️ Estoque baixo: ${[E.baixoF ? 'fórmula' : '', E.baixoFr ? 'fraldas' : ''].filter(Boolean).join(' e ')}. Hora de comprar!</div>` : '';
  return `<div class="card" data-ir="est"><h2>📦 Estoque</h2>${alerta}${lin.join('')}</div>`;
}

function rInicio() {
  const hoje = doDia(Date.now());
  const mamas = hoje.filter(e => e.type === 'mama'), fraldas = hoje.filter(e => e.type === 'fralda');
  const vit = hoje.find(e => e.type === 'vit');
  const um = ultimo('mama'), uf = ultimo('fralda');
  const totalMl = mamas.reduce((s, e) => s + mlFormula(e), 0);
  const peito = mamas.filter(e => modoMama(e) !== 'formula').length;
  const x = fraldas.filter(e => e.xixi).length, c = fraldas.filter(e => e.coco).length;
  const lista = hoje.sort((a, b) => b.t - a.t);
  const E = calcEstoque();
  $('#t-inicio').innerHTML = `
    <div class="acoes">
      <button class="acao a-mama" data-novo="mama"><span>🍼</span>Mamada</button>
      <button class="acao a-fralda" data-novo="fralda"><span>🧷</span>Fralda</button>
      <button class="acao a-vit" data-novo="vit"><span>💊</span>Vitamina</button>
    </div>
    ${(E.baixoF || E.baixoFr) ? resumoEstoque(E) : ''}
    <div class="grade2">
      <div class="card"><h2>🍼 Última mamada</h2>
        <div class="big">${um ? descMama(um, true) : '—'}</div>
        <div class="peq">${um ? haQuanto(um.t) + ' (' + hhmm(um.t) + ')' : 'nenhuma ainda'}</div>
        <div class="peq">${proximoTexto('mama')}</div></div>
      <div class="card"><h2>🧷 Última fralda</h2>
        <div class="big">${uf ? hhmm(uf.t) : '—'}</div>
        <div class="peq">${uf ? haQuanto(uf.t) : 'nenhuma ainda'}</div>
        <div class="peq">${proximoTexto('fralda')}</div></div>
    </div>
    <div class="card"><h2>📅 Hoje</h2>
      <div class="stats">
        <div><div class="big">${totalMl}</div><div class="peq">ml de fórmula</div></div>
        <div><div class="big">${mamas.length}</div><div class="peq">mamadas${peito ? ` (${peito} no peito)` : ''}</div></div>
        <div><div class="big">${fraldas.length}</div><div class="peq">fraldas</div></div>
      </div>
      <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">
        <span class="tag t-xixi">💧 Xixi: ${x}</span><span class="tag t-coco">💩 Cocô: ${c}</span>
        <span class="tag" style="background:${vit ? '#e3f4e4;color:#2e7d32' : '#fff3e0;color:#e65100'}">💊 ${esc(S.config.vitNome)}: ${vit ? 'dada às ' + hhmm(vit.t) : 'pendente'}</span>
      </div>
    </div>
    ${(E.baixoF || E.baixoFr) ? '' : resumoEstoque(E)}
    <div class="card"><h2>🕒 Linha do tempo de hoje</h2>
      ${lista.length ? lista.map(e => linhaEvento(e)).join('') : '<div class="vazio">Nada registrado hoje ainda.<br>Use os botões acima 👆</div>'}
    </div>`;
}

function rHist() {
  const ev = ordenados().filter(e => e.t > Date.now() - 60 * DIA);
  let html = '', dia = '';
  for (const e of ev) {
    const k = chaveDia(e.t);
    if (k !== dia) {
      if (dia) html += '</div>';
      dia = k;
      const d = doDia(e.t);
      const ml = d.filter(x => x.type === 'mama').reduce((s, x) => s + mlFormula(x), 0);
      const nm = d.filter(x => x.type === 'mama').length;
      const fr = d.filter(x => x.type === 'fralda').length;
      html += `<div class="dia-tit">${nomeDia(e.t)} · ${nm} mamada${nm !== 1 ? 's' : ''} (${ml} ml) · ${fr} fralda${fr !== 1 ? 's' : ''}</div><div class="card" style="padding:4px 12px">`;
    }
    html += linhaEvento(e);
  }
  if (dia) html += '</div>';
  $('#t-hist').innerHTML = html || '<div class="card vazio">Nenhum registro ainda.</div>';
}

function rCal() {
  const m = S.calMes, ano = m.getFullYear(), mes = m.getMonth();
  const ini = new Date(ano, mes, 1 - new Date(ano, mes, 1).getDay());
  const hojeK = chaveDia(Date.now());
  const idx = {};
  for (const e of S.events) {
    const k = chaveDia(e.t); const o = idx[k] || (idx[k] = { x: 0, c: 0, v: 0, ml: 0, f: 0, n: 0 });
    if (e.type === 'fralda') { o.f++; if (e.xixi) o.x++; if (e.coco) o.c++; }
    else if (e.type === 'vit') o.v++;
    else if (e.type === 'mama') { o.ml += mlFormula(e); o.n++; }
  }
  let cel = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map(s => `<div class="sem">${s}</div>`).join('');
  for (let i = 0; i < 42; i++) {
    const d = new Date(ini.getFullYear(), ini.getMonth(), ini.getDate() + i);
    const k = chaveDia(d.getTime()), o = idx[k];
    const cls = ['d', d.getMonth() !== mes ? 'fora' : '', k === hojeK ? 'hoje' : '', k === S.calSel ? 'sel' : ''].join(' ');
    cel += `<div class="${cls}" data-dia="${k}"><span class="n">${d.getDate()}</span><div class="marcas">
      ${o && o.x ? `<span class="m m-x">${o.x}</span>` : ''}${o && o.c ? `<span class="m m-c">${o.c}</span>` : ''}${o && o.v ? '<span class="m m-v">✓</span>' : ''}</div></div>`;
    if (i === 34 && d.getMonth() !== mes) break;
  }
  const [a, mm, dd] = S.calSel.split('-').map(Number);
  const tSel = new Date(a, mm - 1, dd).getTime();
  const evs = doDia(tSel).sort((x, y) => x.t - y.t), o = idx[S.calSel];
  $('#t-cal').innerHTML = `
    <div class="card">
      <div class="cal-top"><button class="btn-ic" data-mes="-1">‹</button>
        <b>${m.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })}</b>
        <button class="btn-ic" data-mes="1">›</button></div>
      <div class="cal">${cel}</div>
      <div class="legenda"><span><i style="background:var(--xixi)"></i>Xixi (qtd)</span><span><i style="background:var(--coco)"></i>Cocô (qtd)</span><span><i style="background:var(--vit)"></i>Vitamina</span></div>
    </div>
    <div class="dia-tit">${nomeDia(tSel)}${o ? ` · ${o.n} mamada${o.n !== 1 ? 's' : ''} (${o.ml} ml) · 💧${o.x} 💩${o.c}` : ''}</div>
    <div class="card" style="padding:4px 12px">${evs.length ? evs.map(e => linhaEvento(e)).join('') : '<div class="vazio">Sem registros neste dia.</div>'}</div>`;
}

function rGraf() {
  charts.forEach(c => c.destroy()); charts = [];
  const n = S.grafDias, hoje = inicioDia(Date.now());
  const dias = Array.from({ length: n }, (_, i) => hoje - (n - 1 - i) * DIA);
  const rot = dias.map(t => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }));
  const porDia = dias.map(t => doDia(t));
  const mamasD = porDia.map(d => d.filter(e => e.type === 'mama'));
  const ml = mamasD.map(d => d.reduce((s, e) => s + mlFormula(e), 0));
  const nPeito = mamasD.map(d => d.filter(e => modoMama(e) === 'peito').length);
  const nForm = mamasD.map(d => d.filter(e => modoMama(e) !== 'peito').length);
  const nm = mamasD.map(d => d.length);
  const xi = porDia.map(d => d.filter(e => e.type === 'fralda' && e.xixi).length);
  const co = porDia.map(d => d.filter(e => e.type === 'fralda' && e.coco).length);
  const media = ml.map((v, i) => nForm[i] ? Math.round(v / nForm[i]) : null);
  const comDado = porDia.filter(d => d.some(e => e.type === 'mama' || e.type === 'fralda')).length || 1;
  const soma = a => a.reduce((s, v) => s + v, 0);
  $('#t-graf').innerHTML = `
    <div class="seg" style="margin-bottom:12px">${[7, 14, 30].map(d => `<button data-gd="${d}" class="${d === n ? 'on' : ''}">${d} dias</button>`).join('')}</div>
    <div class="card"><h2>📈 Médias por dia</h2><div class="stats">
      <div><div class="big">${Math.round(soma(ml) / comDado)}</div><div class="peq">ml de fórmula/dia</div></div>
      <div><div class="big">${fmt(soma(nm) / comDado, 1)}</div><div class="peq">mamadas/dia</div></div>
      <div><div class="big">${fmt(soma(porDia.map(d => d.filter(e => e.type === 'fralda').length)) / comDado, 1)}</div><div class="peq">fraldas/dia</div></div>
    </div></div>
    <div class="card"><h2>🍼 Fórmula por dia (ml)</h2><div class="chart-box"><canvas id="g1"></canvas></div></div>
    <div class="card"><h2>🔢 Mamadas por dia: peito x fórmula</h2><div class="chart-box"><canvas id="g2"></canvas></div></div>
    <div class="card"><h2>🧷 Fraldas: xixi e cocô</h2><div class="chart-box"><canvas id="g3"></canvas></div></div>`;
  Chart.defaults.font.family = 'system-ui, Roboto, sans-serif';
  Chart.defaults.color = '#5f7268';
  const grade = { color: '#e8f1eb' };
  const base = { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { grid: { display: false } }, y: { beginAtZero: true, grid: grade } } };
  charts.push(new Chart($('#g1'), { type: 'bar', data: { labels: rot, datasets: [{ data: ml, backgroundColor: '#2e7d5b', borderRadius: 6 }] }, options: base }));
  charts.push(new Chart($('#g2'), {
    type: 'bar', data: {
      labels: rot, datasets: [
        { label: 'Só peito', data: nPeito, backgroundColor: '#f3b9a5', borderRadius: 4, stack: 'm', yAxisID: 'y' },
        { label: 'Com fórmula', data: nForm, backgroundColor: '#a5d6b7', borderRadius: 4, stack: 'm', yAxisID: 'y' },
        { label: 'ml por mamadeira', data: media, type: 'line', borderColor: '#1f5c42', backgroundColor: '#1f5c42', tension: .3, spanGaps: true, yAxisID: 'y1' }]
    },
    options: { ...base, plugins: { legend: { display: true, position: 'bottom' } }, scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, grid: grade }, y1: { beginAtZero: true, position: 'right', grid: { display: false } } } }
  }));
  charts.push(new Chart($('#g3'), {
    type: 'bar', data: { labels: rot, datasets: [{ label: 'Xixi', data: xi, backgroundColor: '#e8b923', borderRadius: 4 }, { label: 'Cocô', data: co, backgroundColor: '#8d6e63', borderRadius: 4 }] },
    options: { ...base, plugins: { legend: { display: true, position: 'bottom' } }, scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, grid: grade } } }
  }));
}

function rEst() {
  const E = calcEstoque(), c = S.config, f = E.f;
  let fHtml;
  if (!f.ativo) {
    fHtml = `<div class="vazio" style="padding:8px 0">Cadastre a lata que está em uso. O app passa a descontar a partir daí (as mamadas antigas não mexem no estoque).</div>
      <div class="grade2"><button class="btn" data-novo="lata">+ Cadastrar lata</button><button class="btn sec" data-novo="ajuste-formula">Informar o que tem</button></div>`;
  } else {
    const pct = f.lata && num(f.lata.pesoG) ? Math.min(100, f.g / num(f.lata.pesoG) * 100) : 0;
    fHtml = `${E.baixoF ? '<div class="alerta">⚠️ Fórmula acabando. Hora de comprar!</div>' : ''}
      <div class="est-big"><div class="big">${E.scoops !== null ? fmt(Math.floor(E.scoops)) : '—'}</div><div class="peq">scoops restantes</div></div>
      <div class="stats" style="margin:8px 0">
        <div><div class="big2">${fmt(f.g)} g</div><div class="peq">na lata</div></div>
        <div><div class="big2">${textoDias(E.diasF).replace('≈ ', '')}</div><div class="peq">duração</div></div>
        <div><div class="big2">${E.scoopsDia !== null ? fmt(E.scoopsDia, 1) : '—'}</div><div class="peq">scoops/dia</div></div>
      </div>
      ${f.lata ? `<div class="barra"><i style="width:${pct.toFixed(0)}%"></i></div><div class="peq">${esc(f.lata.nome || c.formulaNome)} · lata de ${fmt(num(f.lata.pesoG))} g · ${fmt(E.gs, 1)} g por scoop · 1 scoop a cada ${E.mps} ml</div>` : `<div class="peq">${fmt(E.gs, 1)} g por scoop · 1 scoop a cada ${E.mps} ml</div>`}
      <div class="grade2" style="margin-top:4px"><button class="btn" data-novo="lata">+ Nova lata</button><button class="btn sec" data-novo="ajuste-formula">Ajustar</button></div>`;
  }
  fHtml += `<button class="btn sec" data-novo="descarte">🗑️ Mamadeira preparada e descartada</button>`;

  let frHtml;
  if (!E.frAtivo) {
    frHtml = `<div class="vazio" style="padding:8px 0">Cadastre os pacotes que vocês têm em casa. Cada troca desconta 1 fralda da marca usada.</div>
      <button class="btn" data-novo="pacote">+ Cadastrar pacote</button>`;
  } else {
    const linhas = Object.entries(E.fr).sort((a, b) => b[1].qtd - a[1].qtd).map(([m, o]) =>
      `<div class="item"><div class="ic">🧷</div><div class="txt"><div class="tit">${esc(m)}${o.tamanho ? ' · ' + esc(o.tamanho) : ''}</div>
       <div class="peq">${E.frDia && o.qtd ? textoDias(o.qtd / E.frDia) + ' se usar só essa' : o.qtd ? '' : 'acabou'}</div></div>
       <div class="hora">${o.qtd} un.</div></div>`).join('');
    frHtml = `${E.baixoFr ? '<div class="alerta">⚠️ Fraldas acabando. Hora de comprar!</div>' : ''}
      <div class="stats" style="margin-bottom:6px">
        <div><div class="big">${E.totalFr}</div><div class="peq">fraldas</div></div>
        <div><div class="big2">${textoDias(E.diasFr).replace('≈ ', '')}</div><div class="peq">duração</div></div>
        <div><div class="big2">${E.frDia !== null ? fmt(E.frDia, 1) : '—'}</div><div class="peq">trocas/dia</div></div>
      </div>${linhas}
      <div class="grade2"><button class="btn" data-novo="pacote">+ Pacote</button><button class="btn sec" data-novo="ajuste-fralda">Ajustar</button></div>`;
  }
  const movs = ordenados().filter(e => TIPOS_ESTOQUE.includes(e.type) && e.t > Date.now() - 60 * DIA);
  $('#t-est').innerHTML = `
    <div class="card"><h2>🥫 Fórmula</h2>${fHtml}</div>
    <div class="card"><h2>🧷 Fraldas</h2>${frHtml}</div>
    <div class="card"><h2>⚙️ Configuração do estoque</h2>
      <label>Avisar quando faltar quantos dias?</label><input type="number" inputmode="numeric" data-cfg="avisoDias" value="${esc(c.avisoDias)}">
      <label>Quantos ml cada scoop prepara?</label><input type="number" inputmode="numeric" data-cfg="mlPorScoop" value="${esc(c.mlPorScoop)}">
      <div class="peq" style="margin-top:6px">A duração é calculada pela média dos últimos 7 dias. Editar ou apagar um registro corrige o estoque nos 2 celulares.</div>
    </div>
    <div class="card"><h2>🧾 Movimentos do estoque</h2>
      ${movs.length ? movs.map(e => linhaEvento(e)).join('') : '<div class="vazio">Nenhuma lata, pacote ou ajuste ainda.</div>'}
    </div>`;
}

function rAj() {
  const c = S.config;
  const devs = Object.entries(S.devices);
  const seg = (campo, val) => `<div class="seg" data-seg="${campo}">
    <button data-v="intervalo" class="${val === 'intervalo' ? 'on' : ''}">A cada X horas</button>
    <button data-v="fixo" class="${val === 'fixo' ? 'on' : ''}">Horários fixos</button></div>`;
  let sync = '';
  if (!S.sync) {
    sync = `<div class="peq">Liga o app do seu celular com o da sua esposa. Tudo que um registrar aparece no outro. Limite: 2 celulares.</div>
      <label>Nome deste celular</label><input id="devNome" placeholder="Ex.: Celular do Giovani" value="${esc(device.nome)}">
      <button class="btn" data-ac="criarSync">📱 Sou o 1º celular (configurar)</button>
      <button class="btn sec" data-ac="entrarSync">🔗 Sou o 2º celular (tenho o código)</button>`;
  } else {
    sync = `<div class="ok">${S.online ? '🟢 Sincronização ativa' : '🟡 Conectando… (funciona offline e envia depois)'}</div>
      <label>Celulares ligados (${devs.length}/2)</label>
      ${devs.map(([id, d]) => `<div class="item"><div class="ic">📱</div><div class="txt"><div class="tit">${esc(d.nome)}${id === device.id ? ' (este)' : ''}</div></div>
        ${id !== device.id ? `<button class="btn inline perigo" data-rmdev="${esc(id)}">Remover</button>` : ''}</div>`).join('')}
      ${devs.length < 2 ? `<label>Código para o 2º celular</label><code class="cod">${esc(codigoConvite())}</code>
        <button class="btn" data-ac="copiarConvite">📋 Copiar código e mandar no WhatsApp</button>` : ''}
      <button class="btn perigo" data-ac="sairSync">Desligar sincronização deste celular</button>`;
  }
  $('#t-aj').innerHTML = `
    <div class="card"><h2>👶 Bebê</h2>
      <label>Nome</label><input data-cfg="bebe" value="${esc(c.bebe)}">
      <label>Data de nascimento</label><input type="date" data-cfg="nascimento" value="${esc(c.nascimento)}">
      <label>Quantidade padrão da mamadeira (ml)</label><input type="number" inputmode="numeric" data-cfg="mlPadrao" value="${esc(c.mlPadrao)}">
    </div>
    <div class="card"><h2>🍼 Programação das mamadas</h2>
      <div class="sw"><span>Lembrete de mamada</span><input type="checkbox" data-cfgb="mamaAtivo" ${c.mamaAtivo ? 'checked' : ''}></div>
      ${seg('mamaModo', c.mamaModo)}
      ${c.mamaModo === 'intervalo'
      ? `<label>Avisar quantas horas depois da última mamada?</label><input type="number" step="0.5" inputmode="decimal" data-cfg="mamaIntervalo" value="${esc(c.mamaIntervalo)}">`
      : `<label>Horários (separados por vírgula)</label><input data-cfg="mamaHorarios" value="${esc(c.mamaHorarios)}">`}
    </div>
    <div class="card"><h2>🧷 Programação da troca de fralda</h2>
      <div class="sw"><span>Lembrete de fralda</span><input type="checkbox" data-cfgb="fraldaAtivo" ${c.fraldaAtivo ? 'checked' : ''}></div>
      ${seg('fraldaModo', c.fraldaModo)}
      ${c.fraldaModo === 'intervalo'
      ? `<label>Avisar quantas horas depois da última troca?</label><input type="number" step="0.5" inputmode="decimal" data-cfg="fraldaIntervalo" value="${esc(c.fraldaIntervalo)}">`
      : `<label>Horários (separados por vírgula)</label><input data-cfg="fraldaHorarios" value="${esc(c.fraldaHorarios)}">`}
      <label>Marcas de fralda</label>
      <div class="lista-marcas">${c.marcas.map((m, i) => `<div class="item"><div class="txt">${esc(m)}</div><button class="btn inline perigo" data-rmmarca="${i}">✕</button></div>`).join('')}</div>
      <div style="display:flex;gap:8px;margin-top:8px"><input id="novaMarca" placeholder="Nova marca"><button class="btn inline" data-ac="addMarca">+</button></div>
    </div>
    <div class="card"><h2>💊 Vitamina</h2>
      <div class="sw"><span>Lembrete diário</span><input type="checkbox" data-cfgb="vitAtivo" ${c.vitAtivo ? 'checked' : ''}></div>
      <label>Nome</label><input data-cfg="vitNome" value="${esc(c.vitNome)}">
      <label>Dose</label><input data-cfg="vitDose" value="${esc(c.vitDose)}">
      <label>Horário</label><input type="time" data-cfg="vitHora" value="${esc(c.vitHora)}">
    </div>
    <div class="card"><h2>🔔 Notificações</h2>
      <div id="notifStatus" class="peq">${NATIVO ? 'Verificando…' : 'As notificações funcionam no app instalado (APK).'}</div>
      ${NATIVO ? '<button class="btn sec" data-ac="testeNotif">Testar notificação (chega em 5 s)</button>' : ''}
    </div>
    <div class="card"><h2>🔄 Sincronizar com o outro celular</h2>${sync}</div>
    <div class="card"><h2>💾 Cópia de segurança</h2>
      <button class="btn sec" data-ac="exportar">Copiar backup (texto)</button>
      <button class="btn sec" data-ac="importar">Restaurar backup</button>
    </div>
    <div class="peq" style="text-align:center;margin:10px 0 20px">Diário do Bernardo · v${VERSAO}</div>`;
  if (NATIVO) statusNotif();
}

async function statusNotif() {
  const el = $('#notifStatus'); if (!el) return;
  let txt = '';
  try {
    const p = await LocalNotifications.checkPermissions();
    txt += p.display === 'granted' ? '✅ Notificações permitidas.' : '⚠️ Notificações bloqueadas. <button class="btn inline" data-ac="pedirNotif">Permitir</button>';
  } catch {}
  try {
    const ex = await LocalNotifications.checkExactNotificationSetting();
    if (ex.exact_alarm !== 'granted') txt += '<div class="aviso" style="margin-top:8px">Para os avisos chegarem na hora certa, libere "Alarmes e lembretes". <button class="btn inline" data-ac="alarmeExato">Liberar</button></div>';
    else txt += '<br>✅ Alarmes na hora exata liberados.';
  } catch {}
  try { const pend = await LocalNotifications.getPending(); txt += `<br>${pend.notifications.length} lembrete(s) agendado(s).`; } catch {}
  el.innerHTML = txt;
}

/* ===================== formulários (sheet) ===================== */
function abrirSheet(html) {
  $('#sheetBody').innerHTML = html;
  $('#veu').classList.add('on'); $('#sheet').classList.add('on');
  $('#sheet').scrollTop = 0;
}
function fecharSheet() { $('#veu').classList.remove('on'); $('#sheet').classList.remove('on'); }

function caixaMl(ml) {
  return `<div class="ml-box"><button class="btn-ic" data-ml="-10">−</button><input id="fMl" type="number" inputmode="numeric" value="${esc(ml)}"><button class="btn-ic" data-ml="10">+</button></div>
    <div class="presets">${[30, 60, 90, 120, 150, 180].map(v => `<button class="pill ${Number(ml) === v ? 'on' : ''}" data-mlset="${v}">${v}</button>`).join('')}</div>
    <div class="peq" id="scoopInfo" style="margin-top:6px"></div>`;
}
function pillsMarca(sel, E) {
  return S.config.marcas.map(m => {
    const q = E.fr[m] ? ` (${E.fr[m].qtd})` : '';
    return `<button class="pill ${m === sel ? 'on' : ''}" data-marca="${esc(m)}">${esc(m)}${q}</button>`;
  }).join('');
}

function formEvento(tipo, ev, extra = {}) {
  const e = ev || { id: rid(), type: tipo, t: Date.now(), ...extra };
  const ed = !!ev;
  const E = calcEstoque();
  let campos = '';
  if (tipo === 'mama') {
    const um = ultimo('mama');
    const modo = ed ? modoMama(e) : (um && um.modo) || 'formula';
    const ml = ed && num(e.ml) ? e.ml : (um && modoMama(um) !== 'peito' && num(um.ml)) || S.config.mlPadrao;
    campos = `<label>Como foi?</label>
      <div class="seg" id="fModo">
        <button data-modo="peito" class="${modo === 'peito' ? 'on' : ''}">🤱 Só peito</button>
        <button data-modo="formula" class="${modo === 'formula' ? 'on' : ''}">🍼 Só fórmula</button>
        <button data-modo="misto" class="${modo === 'misto' ? 'on' : ''}">Peito + fórmula</button>
      </div>
      <div id="boxMl" style="${modo === 'peito' ? 'display:none' : ''}"><label>Quantos ml de fórmula?</label>${caixaMl(ml)}</div>
      ${ed ? '' : '<button class="link" data-ir2="descarte">🗑️ Preparou e não usou? Registrar mamadeira descartada</button>'}`;
  } else if (tipo === 'descarte') {
    const um = ultimo('mama');
    const ml = ed ? e.ml : (um && modoMama(um) !== 'peito' && num(um.ml)) || S.config.mlPadrao;
    campos = `<div class="peq">Desconta a fórmula do estoque, mas não conta como mamada.</div>
      <label>Quantos ml foram preparados e jogados fora?</label>${caixaMl(ml)}`;
  } else if (tipo === 'fralda') {
    const um = ultimo('fralda');
    let marca = e.marca;
    if (!ed) {
      marca = (um && um.marca && (!E.fr[um.marca] || E.fr[um.marca].qtd > 0) ? um.marca : '') ||
        (Object.entries(E.fr).sort((a, b) => b[1].qtd - a[1].qtd)[0] || [])[0] || S.config.marcas[0] || '';
    }
    campos = `<label>Como estava?</label>
      <div class="toggle-row"><button class="tg xixi ${(e.xixi ?? true) ? 'on' : ''}" data-tg="xixi">💧 Xixi</button><button class="tg coco ${e.coco ? 'on' : ''}" data-tg="coco">💩 Cocô</button></div>
      <label>Marca da fralda${E.frAtivo ? ' (restam)' : ''}</label>
      <div class="presets" id="fMarcas">${pillsMarca(marca, E)}</div>
      <input id="fMarcaOutra" placeholder="Outra marca (opcional)" style="margin-top:8px" value="${marca && !S.config.marcas.includes(marca) ? esc(marca) : ''}">`;
  } else if (tipo === 'vit') {
    campos = `<label>Vitamina</label><input id="fNome" value="${esc(e.nome ?? S.config.vitNome)}">
      <label>Dose</label><input id="fDose" value="${esc(e.dose ?? S.config.vitDose)}">`;
  } else if (tipo === 'lata') {
    const ul = ultimo('lata');
    const peso = ed ? e.pesoG : (ul && ul.pesoG) || 800;
    const gs = ed ? e.gScoop : (ul && ul.gScoop) || S.config.gScoop || '';
    campos = `<div class="peq">Some uma lata ao estoque. Cadastre quando abrir (ou comprar) a lata.</div>
      <label>Fórmula</label><input id="fNome" value="${esc(e.nome ?? S.config.formulaNome)}">
      <label>Peso da lata (g)</label><input id="fPeso" type="number" inputmode="numeric" value="${esc(peso)}">
      <label>Gramas por scoop (veja no rótulo)</label><input id="fGScoop" type="text" inputmode="decimal" placeholder="Ex.: 4,6" value="${gs ? esc(String(gs).replace('.', ',')) : ''}">
      <div class="peq" id="lataInfo" style="margin-top:6px"></div>`;
  } else if (tipo === 'pacote') {
    const up = ultimo('pacote');
    const marca = ed ? e.marca : (up && up.marca) || S.config.marcas[0] || '';
    const tam = ed ? e.tamanho : (up && up.tamanho) || 'P';
    campos = `<label>Marca</label><div class="presets" id="fMarcas">${S.config.marcas.map(m => `<button class="pill ${m === marca ? 'on' : ''}" data-marca="${esc(m)}">${esc(m)}</button>`).join('')}</div>
      <input id="fMarcaOutra" placeholder="Outra marca" style="margin-top:8px" value="${marca && !S.config.marcas.includes(marca) ? esc(marca) : ''}">
      <label>Tamanho</label><div class="presets" id="fTam">${TAMANHOS.map(t => `<button class="pill ${t === tam ? 'on' : ''}" data-tam="${t}">${t}</button>`).join('')}</div>
      <label>Quantidade de fraldas no pacote</label><input id="fQtd" type="number" inputmode="numeric" value="${esc(ed ? e.qtd : (up && up.qtd) || '')}">`;
  } else if (tipo === 'ajuste') {
    if (e.item === 'formula') {
      const gs = num(e.gScoop) || E.gs;
      const atual = ed ? num(e.valor) : Math.round(E.f.g);
      campos = `<div class="peq">Informe quanto tem de verdade agora. Daqui para frente o app desconta a partir desse valor.</div>
        ${gs ? `<label>Scoops que sobraram</label><input id="fScoops" type="text" inputmode="decimal" value="${gs ? fmt(atual / gs, 0) : ''}">` : ''}
        <label>${gs ? 'ou em gramas' : 'Gramas que sobraram'}</label><input id="fGramas" type="text" inputmode="decimal" value="${atual}">
        ${gs ? '' : '<label>Gramas por scoop (veja no rótulo)</label><input id="fGScoop" type="text" inputmode="decimal" placeholder="Ex.: 4,6">'}`;
    } else {
      const marcas = [...new Set([...S.config.marcas, ...Object.keys(E.fr)])];
      const sel = e.marca || (Object.keys(E.fr)[0]) || marcas[0] || '';
      campos = `<div class="peq">Conte as fraldas e informe quantas tem de verdade agora.</div>
        <label>Marca</label><div class="presets" id="fMarcas">${marcas.map(m => `<button class="pill ${m === sel ? 'on' : ''}" data-marca="${esc(m)}">${esc(m)}${E.fr[m] ? ` (${E.fr[m].qtd})` : ''}</button>`).join('')}</div>
        <label>Quantas fraldas dessa marca tem agora?</label><input id="fQtd" type="number" inputmode="numeric" value="${ed ? esc(e.valor) : ''}">`;
    }
  }
  const titulo = {
    mama: '🍼 Mamada', fralda: '🧷 Troca de fralda', vit: '💊 Vitamina', descarte: '🗑️ Mamadeira descartada',
    lata: '🥫 Lata de fórmula', pacote: '📦 Pacote de fraldas', ajuste: e.item === 'formula' ? '⚖️ Ajustar fórmula' : '⚖️ Ajustar fraldas'
  }[tipo];
  abrirSheet(`<h3>${ed ? 'Editar · ' : ''}${titulo}</h3>${campos}
    <label>Data e hora</label><input id="fT" type="datetime-local" value="${paraInputDT(e.t)}">
    <label>Observação (opcional)</label><input id="fObs" value="${esc(e.obs || '')}">
    <button class="btn" id="fSalvar">Salvar</button>
    ${ed ? '<button class="btn perigo" id="fApagar">Apagar registro</button>' : ''}
    <button class="btn sec" id="fCancelar">Cancelar</button>`);
  const sb = $('#sheetBody');
  const atualizarInfo = () => {
    const si = $('#scoopInfo'), mlEl = $('#fMl');
    if (si && mlEl) {
      const v = num(mlEl.value), mps = num(S.config.mlPorScoop) || 30;
      si.textContent = v ? `= ${fmt(v / mps, v % mps ? 1 : 0)} scoop${v / mps === 1 ? '' : 's'}${E.gs ? ` (${fmt(v / mps * E.gs, 1)} g)` : ''}` : '';
      sb.querySelectorAll('[data-mlset]').forEach(x => x.classList.toggle('on', Number(x.dataset.mlset) === v));
    }
    const li = $('#lataInfo');
    if (li) { const p = num($('#fPeso').value), g = num($('#fGScoop').value); li.textContent = p && g ? `≈ ${fmt(Math.floor(p / g))} scoops nesta lata` : ''; }
  };
  atualizarInfo();
  sb.oninput = ev2 => {
    if (ev2.target.id === 'fScoops' && $('#fGramas')) { const gs = num(e.gScoop) || E.gs; $('#fGramas').value = Math.round(num(ev2.target.value) * gs); }
    if (ev2.target.id === 'fGramas' && $('#fScoops')) { const gs = num(e.gScoop) || E.gs; $('#fScoops').value = gs ? fmt(num(ev2.target.value) / gs, 0) : ''; }
    atualizarInfo();
  };
  sb.onclick = ev2 => {
    const b = ev2.target.closest('button'); if (!b) return;
    if (b.dataset.ml) { const i = $('#fMl'); i.value = Math.max(0, Number(i.value || 0) + Number(b.dataset.ml)); atualizarInfo(); }
    if (b.dataset.mlset) { $('#fMl').value = b.dataset.mlset; atualizarInfo(); }
    if (b.dataset.modo) {
      sb.querySelectorAll('[data-modo]').forEach(x => x.classList.toggle('on', x === b));
      $('#boxMl').style.display = b.dataset.modo === 'peito' ? 'none' : '';
    }
    if (b.dataset.ir2 === 'descarte') return formEvento('descarte');
    if (b.dataset.tg) b.classList.toggle('on');
    if (b.dataset.tam) { sb.querySelectorAll('[data-tam]').forEach(x => x.classList.toggle('on', x === b)); }
    if (b.dataset.marca !== undefined) {
      sb.querySelectorAll('[data-marca]').forEach(x => x.classList.remove('on')); b.classList.add('on');
      if ($('#fMarcaOutra')) $('#fMarcaOutra').value = '';
    }
    if (b.id === 'fCancelar') fecharSheet();
    if (b.id === 'fApagar') { if (confirm('Apagar este registro?')) { apagarEvento(e.id); fecharSheet(); toast('Registro apagado'); } }
    if (b.id === 'fSalvar') salvar();
  };
  function marcaEscolhida() {
    const outra = $('#fMarcaOutra') ? $('#fMarcaOutra').value.trim() : '';
    const m = outra || ((sb.querySelector('[data-marca].on') || {}).dataset || {}).marca || '';
    if (outra && !S.config.marcas.includes(outra)) { S.config.marcas.push(outra); gravarConfig(); }
    return m;
  }
  function salvar() {
    // se a data/hora não foi mexida, mantém o horário exato (com segundos) para a ordem dos registros ficar certa
    const tIn = $('#fT').value;
    const novo = { id: e.id, type: tipo, t: tIn === paraInputDT(e.t) ? e.t : deInputDT(tIn), obs: $('#fObs').value.trim() };
    if (tipo === 'mama') {
      novo.modo = (sb.querySelector('[data-modo].on') || {}).dataset.modo || 'formula';
      novo.ml = novo.modo === 'peito' ? 0 : Number($('#fMl').value || 0);
      if (novo.modo !== 'peito' && !novo.ml) return toast('Informe os ml de fórmula');
    }
    if (tipo === 'descarte') { novo.ml = Number($('#fMl').value || 0); if (!novo.ml) return toast('Informe os ml'); }
    if (tipo === 'fralda') {
      novo.xixi = sb.querySelector('[data-tg=xixi]').classList.contains('on');
      novo.coco = sb.querySelector('[data-tg=coco]').classList.contains('on');
      novo.marca = marcaEscolhida();
    }
    if (tipo === 'vit') { novo.nome = $('#fNome').value.trim(); novo.dose = $('#fDose').value.trim(); }
    if (tipo === 'lata') {
      novo.nome = $('#fNome').value.trim() || S.config.formulaNome;
      novo.pesoG = num($('#fPeso').value); novo.gScoop = num($('#fGScoop').value);
      if (!novo.pesoG) return toast('Informe o peso da lata');
      if (!novo.gScoop) return toast('Informe os gramas por scoop (está no rótulo)');
      if (S.config.gScoop !== novo.gScoop || S.config.formulaNome !== novo.nome) { S.config.gScoop = novo.gScoop; S.config.formulaNome = novo.nome; gravarConfig(); }
    }
    if (tipo === 'pacote') {
      novo.marca = marcaEscolhida(); novo.tamanho = ((sb.querySelector('[data-tam].on') || {}).dataset || {}).tam || '';
      novo.qtd = Math.round(num($('#fQtd').value));
      if (!novo.marca) return toast('Escolha a marca');
      if (!novo.qtd) return toast('Informe a quantidade');
    }
    if (tipo === 'ajuste') {
      novo.item = e.item;
      if (e.item === 'formula') {
        novo.valor = Math.round(num($('#fGramas').value));
        const g = $('#fGScoop') ? num($('#fGScoop').value) : 0;
        if (g) { novo.gScoop = g; S.config.gScoop = g; gravarConfig(); }
        else if (num(e.gScoop)) novo.gScoop = num(e.gScoop);
        if (!(num(e.gScoop) || E.gs || g)) return toast('Informe os gramas por scoop');
        if ($('#fGramas').value.trim() === '') return toast('Informe quanto sobrou');
      } else {
        novo.marca = marcaEscolhida();
        if (!novo.marca) return toast('Escolha a marca');
        if ($('#fQtd').value.trim() === '') return toast('Informe a quantidade');
        novo.valor = Math.round(num($('#fQtd').value));
      }
    }
    gravarEvento(novo); fecharSheet(); toast(ed ? 'Atualizado ✓' : 'Registrado ✓');
  }
}

function formCriarSync() {
  abrirSheet(`<h3>Configurar sincronização</h3>
    <div class="peq">Cole aqui a configuração do Firebase (o bloco <b>firebaseConfig</b> que aparece no console do Firebase). O passo a passo está no arquivo LEIA-ME.</div>
    <label>Configuração do Firebase</label><textarea id="fbCfg" rows="8" placeholder='apiKey: "AIza...",&#10;projectId: "...",&#10;appId: "..."'></textarea>
    <button class="btn" id="fbOk">Conectar</button><button class="btn sec" id="fbCancel">Cancelar</button>`);
  $('#sheetBody').onclick = null; $('#sheetBody').oninput = null;
  $('#fbCancel').onclick = fecharSheet;
  $('#fbOk').onclick = async () => {
    const cfg = lerConfigFirebase($('#fbCfg').value);
    if (!cfg) return toast('Não reconheci a configuração (precisa de apiKey, projectId e appId)');
    $('#fbOk').disabled = true; $('#fbOk').textContent = 'Conectando…';
    try { await conectar({ cfg, fam: rid(24) }, true); fecharSheet(); toast('Pronto! Agora envie o código para o 2º celular'); render(); }
    catch (e) { console.warn(e); await pararSync(); toast(msgErro(e)); $('#fbOk').disabled = false; $('#fbOk').textContent = 'Conectar'; }
  };
}
function formEntrarSync() {
  abrirSheet(`<h3>Entrar com o código</h3>
    <div class="peq">Cole o código que começa com <b>BERNARDO-</b> (enviado do outro celular).</div>
    <label>Código</label><textarea id="cvCod" rows="5"></textarea>
    <button class="btn" id="cvOk">Entrar</button><button class="btn sec" id="cvCancel">Cancelar</button>`);
  $('#sheetBody').onclick = null; $('#sheetBody').oninput = null;
  $('#cvCancel').onclick = fecharSheet;
  $('#cvOk').onclick = async () => {
    const s = lerConvite($('#cvCod').value);
    if (!s) return toast('Código inválido. Ele começa com BERNARDO-');
    $('#cvOk').disabled = true; $('#cvOk').textContent = 'Entrando…';
    try { await conectar(s, false); fecharSheet(); toast('Celulares ligados ✓'); render(); }
    catch (e) { console.warn(e); await pararSync(); toast(msgErro(e)); $('#cvOk').disabled = false; $('#cvOk').textContent = 'Entrar'; }
  };
}
function formImportar() {
  abrirSheet(`<h3>Restaurar backup</h3>
    <div class="peq">Cole o texto do backup e toque em Restaurar. Registros repetidos não duplicam.</div>
    <label>Texto do backup</label><textarea id="bkTxt" rows="6"></textarea>
    <button class="btn" id="bkOk">Restaurar</button><button class="btn sec" id="bkCancel">Cancelar</button>`);
  $('#sheetBody').onclick = null; $('#sheetBody').oninput = null;
  $('#bkCancel').onclick = fecharSheet;
  $('#bkOk').onclick = async () => {
    try {
      const j = JSON.parse($('#bkTxt').value); if (!Array.isArray(j.events)) throw 0;
      if (j.config) { S.config = { ...CONFIG_PADRAO, ...S.config, ...j.config }; await gravarConfig(); }
      for (const ev of j.events) if (ev && ev.id && ev.type) await gravarEvento(ev);
      fecharSheet(); toast(`${j.events.length} registros restaurados`);
    } catch { toast('Backup inválido'); }
  };
}
function msgErro(e) {
  const m = String((e && e.message) || e);
  if (m.includes('LIMITE')) return 'Já existem 2 celulares ligados. Remova um no outro aparelho.';
  if (m.includes('NAO_EXISTE')) return 'Código não encontrado.';
  if (m.includes('permission')) return 'Sem permissão: confira as regras do Firestore (LEIA-ME).';
  if (m.includes('offline') || m.includes('unavailable')) return 'Sem internet. Tente de novo conectado.';
  return 'Erro: ' + m.slice(0, 80);
}

/* ===================== eventos de tela ===================== */
function irPara(t) {
  S.tela = t;
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('ativo', x.dataset.t === t));
  document.querySelectorAll('.tela').forEach(x => x.classList.toggle('ativa', x.id === 't-' + t));
  window.scrollTo(0, 0); render();
}
document.querySelector('nav').onclick = e => { const b = e.target.closest('button'); if (b) irPara(b.dataset.t); };
$('#veu').onclick = fecharSheet;

document.querySelector('main').addEventListener('click', async e => {
  const t = e.target;
  const novo = t.closest('[data-novo]');
  if (novo) {
    const v = novo.dataset.novo;
    if (v === 'ajuste-formula') return formEvento('ajuste', null, { item: 'formula' });
    if (v === 'ajuste-fralda') return formEvento('ajuste', null, { item: 'fralda' });
    return formEvento(v);
  }
  const it = t.closest('[data-ev]');
  if (it) { const ev = S.events.find(x => x.id === it.dataset.ev); if (ev) formEvento(ev.type, { ...ev }); return; }
  const ir = t.closest('[data-ir]'); if (ir) return irPara(ir.dataset.ir);
  const mes = t.closest('[data-mes]');
  if (mes) { S.calMes = new Date(S.calMes.getFullYear(), S.calMes.getMonth() + Number(mes.dataset.mes), 1); return render(); }
  const dia = t.closest('[data-dia]'); if (dia) { S.calSel = dia.dataset.dia; return render(); }
  const gd = t.closest('[data-gd]'); if (gd) { S.grafDias = Number(gd.dataset.gd); return render(); }
  const sg = t.closest('[data-seg] button');
  if (sg) { S.config[sg.parentElement.dataset.seg] = sg.dataset.v; return gravarConfig(); }
  const rm = t.closest('[data-rmmarca]');
  if (rm) { S.config.marcas.splice(Number(rm.dataset.rmmarca), 1); return gravarConfig(); }
  const rd = t.closest('[data-rmdev]');
  if (rd) { if (confirm('Remover este celular da sincronização?')) { try { await removerAparelho(rd.dataset.rmdev); toast('Removido'); } catch (er) { toast(msgErro(er)); } } return; }
  const ac = (t.closest('[data-ac]') || {}).dataset?.ac; if (!ac) return;
  if (ac === 'addMarca') { const v = $('#novaMarca').value.trim(); if (v && !S.config.marcas.includes(v)) { S.config.marcas.push(v); gravarConfig(); } }
  if (ac === 'criarSync' || ac === 'entrarSync') {
    const nome = $('#devNome').value.trim();
    if (!nome) return toast('Dê um nome a este celular');
    device.nome = nome; LS.set('bb_device', device);
    ac === 'criarSync' ? formCriarSync() : formEntrarSync();
  }
  if (ac === 'copiarConvite') { await copiar(codigoConvite()); toast('Código copiado! Cole no WhatsApp da sua esposa'); }
  if (ac === 'sairSync') { if (confirm('Desligar a sincronização neste celular? Os registros continuam salvos aqui.')) { try { await removerAparelho(device.id); } catch {} await desconectar(); } }
  if (ac === 'testeNotif') {
    await LocalNotifications.schedule({ notifications: [{ id: 9999, title: `🍼 Teste — ${S.config.bebe}`, body: 'As notificações estão funcionando!', schedule: { at: new Date(Date.now() + 5000), allowWhileIdle: true }, ...NOTIF }] });
    toast('Aguarde 5 segundos…');
  }
  if (ac === 'pedirNotif') { await LocalNotifications.requestPermissions(); statusNotif(); reagendar(); }
  if (ac === 'alarmeExato') { try { await LocalNotifications.changeExactNotificationSetting(); } catch {} }
  if (ac === 'exportar') {
    const evs = S.events.map(x => { const y = { ...x }; delete y.srv; return y; });
    await copiar(JSON.stringify({ events: evs, config: S.config })); toast('Backup copiado — cole num lugar seguro');
  }
  if (ac === 'importar') formImportar();
});
document.querySelector('main').addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.cfg) {
    let v = t.value;
    if (t.type === 'number') v = num(v);
    S.config[t.dataset.cfg] = v; gravarConfig();
  }
  if (t.dataset.cfgb) { S.config[t.dataset.cfgb] = t.checked; gravarConfig(); }
});

async function copiar(txt) {
  try { await navigator.clipboard.writeText(txt); return; } catch {}
  const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); } catch {} ta.remove();
}

/* ===================== início ===================== */
async function iniciar() {
  salvarLocal();               // migra o formato antigo (bb_events) para o novo
  render();
  await prepararNotificacoes();
  if (S.sync) {
    try { abrirFirebase(S.sync.cfg); iniciarEscuta(); } catch (e) { console.warn(e); }
  }
  reagendar(); setTimeout(checarEstoque, 2500);
  CapApp.addListener('appStateChange', st => { if (st.isActive) { render(); reagendar(); checarEstoque(); } }).catch?.(() => {});
  LocalNotifications.addListener('localNotificationActionPerformed', a => {
    const id = a && a.notification && a.notification.id;
    irPara(id === 9101 || id === 9102 ? 'est' : 'inicio');
  }).catch?.(() => {});
  setInterval(() => { if (S.tela === 'inicio') render(); }, 60000);
}
document.addEventListener('backbutton', () => fecharSheet());
iniciar();
