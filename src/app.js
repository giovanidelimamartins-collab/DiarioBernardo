import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { App as CapApp } from '@capacitor/app';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  initializeFirestore, persistentLocalCache, memoryLocalCache, doc, collection,
  onSnapshot, setDoc, deleteDoc, runTransaction, updateDoc, deleteField
} from 'firebase/firestore';
import Chart from 'chart.js/auto';

/* ===================== estado ===================== */
const NATIVO = Capacitor.isNativePlatform();
const DIA = 86400000, H = 3600000, MIN = 60000;
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};
const CONFIG_PADRAO = {
  bebe: 'Bernardo', nascimento: '',
  marcas: ['Pampers', 'Huggies', 'Turma da Mônica', 'MamyPoko'],
  mlPadrao: 90,
  mamaAtivo: true, mamaModo: 'intervalo', mamaIntervalo: 3, mamaHorarios: '00:00, 03:00, 06:00, 09:00, 12:00, 15:00, 18:00, 21:00',
  fraldaAtivo: true, fraldaModo: 'intervalo', fraldaIntervalo: 3, fraldaHorarios: '07:00, 10:00, 13:00, 16:00, 19:00, 22:00',
  vitAtivo: true, vitNome: 'Vitamina D', vitDose: '2 gotas', vitHora: '09:00'
};
let device = LS.get('bb_device', null);
if (!device) { device = { id: rid(16), nome: '' }; LS.set('bb_device', device); }

const S = {
  events: LS.get('bb_events', []),
  config: { ...CONFIG_PADRAO, ...LS.get('bb_config', {}) },
  sync: LS.get('bb_sync', null),   // {cfg:{...}, fam:'...'}
  devices: {},
  online: false,
  tela: 'inicio',
  calMes: inicioMes(new Date()),
  calSel: chaveDia(Date.now()),
  grafDias: 7
};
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
function hhmm(t) { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function chaveDia(t) { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function inicioDia(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function inicioMes(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function paraInputDT(t) { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + hhmm(t); }
function deInputDT(v) { const t = new Date(v).getTime(); return isNaN(t) ? Date.now() : t; }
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
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('on'), 2200);
}
const $ = s => document.querySelector(s);
function ordenados() { return [...S.events].sort((a, b) => b.t - a.t); }
function ultimo(tipo) { return ordenados().find(e => e.type === tipo); }
function doDia(t) { const i = inicioDia(t), f = i + DIA; return S.events.filter(e => e.t >= i && e.t < f); }
function icone(e) { return e.type === 'mama' ? '🍼' : e.type === 'fralda' ? '🧷' : '💊'; }

/* ===================== persistência / sync ===================== */
function salvarLocal() { LS.set('bb_events', S.events); LS.set('bb_config', S.config); }

async function gravarEvento(ev) {
  ev.upd = Date.now(); ev.por = device.nome || '';
  const i = S.events.findIndex(e => e.id === ev.id);
  if (i >= 0) S.events[i] = ev; else S.events.push(ev);
  salvarLocal(); tudoMudou();
  if (db) { try { await setDoc(doc(db, 'familias', S.sync.fam, 'eventos', ev.id), ev); } catch (e) { console.warn(e); } }
}
async function apagarEvento(id) {
  S.events = S.events.filter(e => e.id !== id);
  salvarLocal(); tudoMudou();
  if (db) { try { await deleteDoc(doc(db, 'familias', S.sync.fam, 'eventos', id)); } catch (e) { console.warn(e); } }
}
async function gravarConfig() {
  salvarLocal(); tudoMudou();
  if (db) { try { await setDoc(doc(db, 'familias', S.sync.fam), { config: S.config }, { merge: true }); } catch (e) { console.warn(e); } }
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

async function pararSync() {
  unsubs.forEach(u => { try { u(); } catch {} }); unsubs = [];
  if (fbApp) { try { await deleteApp(fbApp); } catch {} }
  fbApp = null; db = null; S.online = false; S.devices = {};
}

async function conectar(sync, criando) {
  await pararSync();
  fbApp = initializeApp(sync.cfg, 'bb-' + Date.now());
  try { db = initializeFirestore(fbApp, { localCache: persistentLocalCache() }); }
  catch { db = initializeFirestore(fbApp, { localCache: memoryLocalCache() }); }
  const famRef = doc(db, 'familias', sync.fam);
  // registra este aparelho (no máximo 2 celulares)
  await runTransaction(db, async tx => {
    const snap = await tx.get(famRef);
    const dados = snap.exists() ? snap.data() : {};
    if (!snap.exists() && !criando) throw new Error('NAO_EXISTE');
    const devs = { ...(dados.devices || {}) };
    if (!devs[device.id] && Object.keys(devs).length >= 2) throw new Error('LIMITE');
    devs[device.id] = { nome: device.nome || 'Celular', desde: devs[device.id]?.desde || Date.now() };
    const novo = { devices: devs };
    if (!dados.config) novo.config = S.config;
    tx.set(famRef, novo, { merge: true });
  });
  S.sync = sync; LS.set('bb_sync', sync);
  // envia o que já existia só neste celular
  const remotos = new Set();
  const snapEv = await new Promise(res => { const u = onSnapshot(collection(db, 'familias', sync.fam, 'eventos'), s => { u(); res(s); }, () => res(null)); });
  if (snapEv) snapEv.forEach(d => remotos.add(d.id));
  for (const ev of S.events) if (!remotos.has(ev.id)) { try { await setDoc(doc(db, 'familias', sync.fam, 'eventos', ev.id), ev); } catch {} }
  iniciarEscuta();
}

function iniciarEscuta() {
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
  unsubs.push(onSnapshot(collection(db, 'familias', S.sync.fam, 'eventos'), snap => {
    const arr = []; snap.forEach(d => arr.push(d.data()));
    S.events = arr; salvarLocal(); tudoMudou();
  }, err => console.warn(err)));
}

async function desconectar() {
  await pararSync();
  S.sync = null; localStorage.removeItem('bb_sync'); tudoMudou();
}

async function removerAparelho(id) {
  if (!db) return;
  await updateDoc(doc(db, 'familias', S.sync.fam), { ['devices.' + id]: deleteField() });
}

/* ===================== notificações ===================== */
let agendando = null;
function reagendar() { clearTimeout(agendando); agendando = setTimeout(agendarNotificacoes, 700); }

async function prepararNotificacoes() {
  if (!NATIVO) return;
  try {
    await LocalNotifications.createChannel({
      id: 'lembretes', name: 'Lembretes do bebê', description: 'Mamadas, fraldas e vitamina',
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
    if (pend.notifications.length) await LocalNotifications.cancel({ notifications: pend.notifications.map(n => ({ id: n.id })) });
  } catch {}
  const c = S.config, agora = Date.now(), lista = [];
  let id = 1;
  const nome = c.bebe || 'bebê';
  const add = (at, title, body) => { if (at > agora + 5000) lista.push({ id: id++, title, body, schedule: { at: new Date(at), allowWhileIdle: true }, channelId: 'lembretes', smallIcon: 'ic_stat_bebe', iconColor: '#2e7d5b' }); };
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
    const det = u ? `Última: ${u.ml} ml às ${hhmm(u.t)}` : 'Toque para registrar';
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

/* ===================== render ===================== */
function tudoMudou() { render(); reagendar(); }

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
  ({ inicio: rInicio, hist: rHist, cal: rCal, graf: rGraf, aj: rAj })[S.tela]();
}

function linhaEvento(e, mostrarDia) {
  let tit = '', sub = '';
  if (e.type === 'mama') { tit = `${e.ml} ml`; sub = 'Mamada'; }
  else if (e.type === 'fralda') {
    tit = (e.xixi ? '<span class="tag t-xixi">Xixi</span>' : '') + (e.coco ? '<span class="tag t-coco">Cocô</span>' : '') + (!e.xixi && !e.coco ? 'Seca' : '');
    sub = 'Fralda' + (e.marca ? ' · ' + esc(e.marca) : '');
  } else { tit = esc(e.nome || 'Vitamina'); sub = esc(e.dose || ''); }
  if (e.obs) sub += ' · ' + esc(e.obs);
  if (e.por) sub += ` · <i>${esc(e.por)}</i>`;
  return `<div class="item" data-ev="${esc(e.id)}"><div class="ic">${icone(e)}</div>
    <div class="txt"><div class="tit">${tit}</div><div class="peq">${sub}</div></div>
    <div class="hora">${mostrarDia ? new Date(e.t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' : ''}${hhmm(e.t)}</div></div>`;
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

function rInicio() {
  const hoje = doDia(Date.now());
  const mamas = hoje.filter(e => e.type === 'mama'), fraldas = hoje.filter(e => e.type === 'fralda');
  const vit = hoje.find(e => e.type === 'vit');
  const um = ultimo('mama'), uf = ultimo('fralda');
  const totalMl = mamas.reduce((s, e) => s + Number(e.ml || 0), 0);
  const x = fraldas.filter(e => e.xixi).length, c = fraldas.filter(e => e.coco).length;
  const lista = hoje.sort((a, b) => b.t - a.t);
  $('#t-inicio').innerHTML = `
    <div class="acoes">
      <button class="acao a-mama" data-novo="mama"><span>🍼</span>Mamada</button>
      <button class="acao a-fralda" data-novo="fralda"><span>🧷</span>Fralda</button>
      <button class="acao a-vit" data-novo="vit"><span>💊</span>Vitamina</button>
    </div>
    <div class="grade2">
      <div class="card"><h2>🍼 Última mamada</h2>
        <div class="big">${um ? um.ml + ' ml' : '—'}</div>
        <div class="peq">${um ? haQuanto(um.t) + ' (' + hhmm(um.t) + ')' : 'nenhuma ainda'}</div>
        <div class="peq">${proximoTexto('mama')}</div></div>
      <div class="card"><h2>🧷 Última fralda</h2>
        <div class="big">${uf ? hhmm(uf.t) : '—'}</div>
        <div class="peq">${uf ? haQuanto(uf.t) : 'nenhuma ainda'}</div>
        <div class="peq">${proximoTexto('fralda')}</div></div>
    </div>
    <div class="card"><h2>📅 Hoje</h2>
      <div class="stats">
        <div><div class="big">${totalMl}</div><div class="peq">ml de leite</div></div>
        <div><div class="big">${mamas.length}</div><div class="peq">mamadas</div></div>
        <div><div class="big">${fraldas.length}</div><div class="peq">fraldas</div></div>
      </div>
      <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">
        <span class="tag t-xixi">💧 Xixi: ${x}</span><span class="tag t-coco">💩 Cocô: ${c}</span>
        <span class="tag" style="background:${vit ? '#e3f4e4;color:#2e7d32' : '#fff3e0;color:#e65100'}">💊 ${esc(S.config.vitNome)}: ${vit ? 'dada às ' + hhmm(vit.t) : 'pendente'}</span>
      </div>
    </div>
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
      const d = doDia(e.t), ml = d.filter(x => x.type === 'mama').reduce((s, x) => s + Number(x.ml || 0), 0);
      const fr = d.filter(x => x.type === 'fralda').length;
      html += `<div class="dia-tit">${nomeDia(e.t)} · ${ml} ml · ${fr} fralda${fr !== 1 ? 's' : ''}</div><div class="card" style="padding:4px 12px">`;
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
  // índice por dia
  const idx = {};
  for (const e of S.events) {
    const k = chaveDia(e.t); const o = idx[k] || (idx[k] = { x: 0, c: 0, v: 0, ml: 0, f: 0, n: 0 });
    if (e.type === 'fralda') { o.f++; if (e.xixi) o.x++; if (e.coco) o.c++; }
    else if (e.type === 'vit') o.v++;
    else { o.ml += Number(e.ml || 0); o.n++; }
  }
  let cel = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map(s => `<div class="sem">${s}</div>`).join('');
  for (let i = 0; i < 42; i++) {
    const d = new Date(ini.getFullYear(), ini.getMonth(), ini.getDate() + i);
    const k = chaveDia(d.getTime()), o = idx[k];
    const cls = ['d', d.getMonth() !== mes ? 'fora' : '', k === hojeK ? 'hoje' : '', k === S.calSel ? 'sel' : ''].join(' ');
    cel += `<div class="${cls}" data-dia="${k}"><span class="n">${d.getDate()}</span><div class="marcas">
      ${o?.x ? `<span class="m m-x">${o.x}</span>` : ''}${o?.c ? `<span class="m m-c">${o.c}</span>` : ''}${o?.v ? '<span class="m m-v">✓</span>' : ''}</div></div>`;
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
    <div class="dia-tit">${nomeDia(tSel)}${o ? ` · ${o.ml} ml em ${o.n} mamada${o.n !== 1 ? 's' : ''} · 💧${o.x} 💩${o.c}` : ''}</div>
    <div class="card" style="padding:4px 12px">${evs.length ? evs.map(e => linhaEvento(e)).join('') : '<div class="vazio">Sem registros neste dia.</div>'}</div>`;
}

function rGraf() {
  charts.forEach(c => c.destroy()); charts = [];
  const n = S.grafDias, hoje = inicioDia(Date.now());
  const dias = Array.from({ length: n }, (_, i) => hoje - (n - 1 - i) * DIA);
  const rot = dias.map(t => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }));
  const porDia = dias.map(t => doDia(t));
  const ml = porDia.map(d => d.filter(e => e.type === 'mama').reduce((s, e) => s + Number(e.ml || 0), 0));
  const nm = porDia.map(d => d.filter(e => e.type === 'mama').length);
  const xi = porDia.map(d => d.filter(e => e.type === 'fralda' && e.xixi).length);
  const co = porDia.map(d => d.filter(e => e.type === 'fralda' && e.coco).length);
  const media = ml.map((v, i) => nm[i] ? Math.round(v / nm[i]) : null);
  const comDado = ml.filter((v, i) => v || porDia[i].length).length || 1;
  const soma = a => a.reduce((s, v) => s + v, 0);
  $('#t-graf').innerHTML = `
    <div class="seg" style="margin-bottom:12px">${[7, 14, 30].map(d => `<button data-gd="${d}" class="${d === n ? 'on' : ''}">${d} dias</button>`).join('')}</div>
    <div class="card"><h2>📈 Médias por dia</h2><div class="stats">
      <div><div class="big">${Math.round(soma(ml) / comDado)}</div><div class="peq">ml/dia</div></div>
      <div><div class="big">${(soma(nm) / comDado).toFixed(1)}</div><div class="peq">mamadas/dia</div></div>
      <div><div class="big">${(soma(porDia.map(d => d.filter(e => e.type === 'fralda').length)) / comDado).toFixed(1)}</div><div class="peq">fraldas/dia</div></div>
    </div></div>
    <div class="card"><h2>🍼 Leite por dia (ml)</h2><div class="chart-box"><canvas id="g1"></canvas></div></div>
    <div class="card"><h2>🔢 Mamadas por dia e média por mamada</h2><div class="chart-box"><canvas id="g2"></canvas></div></div>
    <div class="card"><h2>🧷 Fraldas: xixi e cocô</h2><div class="chart-box"><canvas id="g3"></canvas></div></div>`;
  Chart.defaults.font.family = 'system-ui, Roboto, sans-serif';
  Chart.defaults.color = '#5f7268';
  const base = { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { grid: { display: false } }, y: { beginAtZero: true, grid: { color: '#e8f1eb' } } } };
  charts.push(new Chart($('#g1'), { type: 'bar', data: { labels: rot, datasets: [{ data: ml, backgroundColor: '#2e7d5b', borderRadius: 6 }] }, options: base }));
  charts.push(new Chart($('#g2'), {
    type: 'bar', data: {
      labels: rot, datasets: [
        { label: 'Mamadas', data: nm, backgroundColor: '#a5d6b7', borderRadius: 6, yAxisID: 'y' },
        { label: 'ml por mamada', data: media, type: 'line', borderColor: '#1f5c42', backgroundColor: '#1f5c42', tension: .3, spanGaps: true, yAxisID: 'y1' }]
    },
    options: { ...base, plugins: { legend: { display: true, position: 'bottom' } }, scales: { x: base.scales.x, y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: '#e8f1eb' } }, y1: { beginAtZero: true, position: 'right', grid: { display: false } } } }
  }));
  charts.push(new Chart($('#g3'), {
    type: 'bar', data: { labels: rot, datasets: [{ label: 'Xixi', data: xi, backgroundColor: '#e8b923', borderRadius: 4 }, { label: 'Cocô', data: co, backgroundColor: '#8d6e63', borderRadius: 4 }] },
    options: { ...base, plugins: { legend: { display: true, position: 'bottom' } }, scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, grid: { color: '#e8f1eb' } } } }
  }));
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
      <label>Quantidade padrão da mamada (ml)</label><input type="number" inputmode="numeric" data-cfg="mlPadrao" value="${esc(c.mlPadrao)}">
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
    <div class="peq" style="text-align:center;margin:10px 0 20px">Diário do Bernardo · v1.0</div>`;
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
}
function fecharSheet() { $('#veu').classList.remove('on'); $('#sheet').classList.remove('on'); }

function formEvento(tipo, ev) {
  const e = ev || { id: rid(), type: tipo, t: Date.now() };
  const ed = !!ev;
  let campos = '';
  if (tipo === 'mama') {
    const ml = e.ml ?? S.config.mlPadrao;
    campos = `<label>Quantidade (ml)</label>
      <div class="ml-box"><button class="btn-ic" data-ml="-10">−</button><input id="fMl" type="number" inputmode="numeric" value="${esc(ml)}"><button class="btn-ic" data-ml="10">+</button></div>
      <div class="presets">${[30, 60, 90, 120, 150, 180].map(v => `<button class="pill ${Number(ml) === v ? 'on' : ''}" data-mlset="${v}">${v}</button>`).join('')}</div>`;
  } else if (tipo === 'fralda') {
    const marca = e.marca ?? (ultimo('fralda')?.marca || S.config.marcas[0] || '');
    campos = `<label>Como estava?</label>
      <div class="toggle-row"><button class="tg xixi ${e.xixi ?? true ? 'on' : ''}" data-tg="xixi">💧 Xixi</button><button class="tg coco ${e.coco ? 'on' : ''}" data-tg="coco">💩 Cocô</button></div>
      <label>Marca da fralda</label>
      <div class="presets" id="fMarcas">${S.config.marcas.map(m => `<button class="pill ${m === marca ? 'on' : ''}" data-marca="${esc(m)}">${esc(m)}</button>`).join('')}</div>
      <input id="fMarcaOutra" placeholder="Outra marca (opcional)" style="margin-top:8px" value="${S.config.marcas.includes(marca) ? '' : esc(marca)}">`;
  } else {
    campos = `<label>Vitamina</label><input id="fNome" value="${esc(e.nome ?? S.config.vitNome)}">
      <label>Dose</label><input id="fDose" value="${esc(e.dose ?? S.config.vitDose)}">`;
  }
  const titulo = { mama: '🍼 Mamada', fralda: '🧷 Troca de fralda', vit: '💊 Vitamina' }[tipo];
  abrirSheet(`<h3>${ed ? 'Editar ' : ''}${titulo}</h3>${campos}
    <label>Data e hora</label><input id="fT" type="datetime-local" value="${paraInputDT(e.t)}">
    <label>Observação (opcional)</label><input id="fObs" value="${esc(e.obs || '')}">
    <button class="btn" id="fSalvar">Salvar</button>
    ${ed ? '<button class="btn perigo" id="fApagar">Apagar registro</button>' : ''}
    <button class="btn sec" id="fCancelar">Cancelar</button>`);
  const sb = $('#sheetBody');
  sb.onclick = ev2 => {
    const b = ev2.target.closest('button'); if (!b) return;
    if (b.dataset.ml) { const i = $('#fMl'); i.value = Math.max(0, Number(i.value || 0) + Number(b.dataset.ml)); marcarPreset(); }
    if (b.dataset.mlset) { $('#fMl').value = b.dataset.mlset; marcarPreset(); }
    if (b.dataset.tg) b.classList.toggle('on');
    if (b.dataset.marca !== undefined) { sb.querySelectorAll('[data-marca]').forEach(x => x.classList.remove('on')); b.classList.add('on'); $('#fMarcaOutra').value = ''; }
    if (b.id === 'fCancelar') fecharSheet();
    if (b.id === 'fApagar') { if (confirm('Apagar este registro?')) { apagarEvento(e.id); fecharSheet(); toast('Registro apagado'); } }
    if (b.id === 'fSalvar') {
      const novo = { id: e.id, type: tipo, t: deInputDT($('#fT').value), obs: $('#fObs').value.trim() };
      if (tipo === 'mama') { novo.ml = Number($('#fMl').value || 0); if (!novo.ml) return toast('Informe os ml'); }
      if (tipo === 'fralda') {
        novo.xixi = sb.querySelector('[data-tg=xixi]').classList.contains('on');
        novo.coco = sb.querySelector('[data-tg=coco]').classList.contains('on');
        const outra = $('#fMarcaOutra').value.trim();
        novo.marca = outra || (sb.querySelector('[data-marca].on')?.dataset.marca || '');
        if (outra && !S.config.marcas.includes(outra)) { S.config.marcas.push(outra); gravarConfig(); }
      }
      if (tipo === 'vit') { novo.nome = $('#fNome').value.trim(); novo.dose = $('#fDose').value.trim(); }
      gravarEvento(novo); fecharSheet(); toast(ed ? 'Atualizado ✓' : 'Registrado ✓');
    }
  };
  function marcarPreset() { const v = Number($('#fMl').value); sb.querySelectorAll('[data-mlset]').forEach(x => x.classList.toggle('on', Number(x.dataset.mlset) === v)); }
}

function formCriarSync() {
  abrirSheet(`<h3>Configurar sincronização</h3>
    <div class="peq">Cole aqui a configuração do Firebase (o bloco <b>firebaseConfig</b> que aparece no console do Firebase). O passo a passo está no arquivo LEIA-ME.</div>
    <label>Configuração do Firebase</label><textarea id="fbCfg" rows="8" placeholder='apiKey: "AIza...",&#10;projectId: "...",&#10;appId: "..."'></textarea>
    <button class="btn" id="fbOk">Conectar</button><button class="btn sec" id="fbCancel">Cancelar</button>`);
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
  $('#cvCancel').onclick = fecharSheet;
  $('#cvOk').onclick = async () => {
    const s = lerConvite($('#cvCod').value);
    if (!s) return toast('Código inválido');
    $('#cvOk').disabled = true; $('#cvOk').textContent = 'Entrando…';
    try { await conectar(s, false); fecharSheet(); toast('Celulares ligados ✓'); render(); }
    catch (e) { console.warn(e); await pararSync(); toast(msgErro(e)); $('#cvOk').disabled = false; $('#cvOk').textContent = 'Entrar'; }
  };
}
function msgErro(e) {
  const m = String(e?.message || e);
  if (m.includes('LIMITE')) return 'Já existem 2 celulares ligados. Remova um no outro aparelho.';
  if (m.includes('NAO_EXISTE')) return 'Código não encontrado.';
  if (m.includes('permission')) return 'Sem permissão: confira as regras do Firestore (LEIA-ME).';
  if (m.includes('offline') || m.includes('unavailable')) return 'Sem internet. Tente de novo conectado.';
  return 'Erro: ' + m.slice(0, 80);
}

/* ===================== eventos de tela ===================== */
document.querySelector('nav').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  S.tela = b.dataset.t;
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('ativo', x === b));
  document.querySelectorAll('.tela').forEach(x => x.classList.toggle('ativa', x.id === 't-' + S.tela));
  window.scrollTo(0, 0); render();
};
$('#veu').onclick = fecharSheet;

document.querySelector('main').addEventListener('click', async e => {
  const t = e.target;
  const novo = t.closest('[data-novo]'); if (novo) return formEvento(novo.dataset.novo);
  const it = t.closest('[data-ev]');
  if (it) { const ev = S.events.find(x => x.id === it.dataset.ev); if (ev) formEvento(ev.type, { ...ev }); return; }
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
  const ac = t.closest('[data-ac]')?.dataset.ac; if (!ac) return;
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
    await LocalNotifications.schedule({ notifications: [{ id: 9999, title: `🍼 Teste — ${S.config.bebe}`, body: 'As notificações estão funcionando!', schedule: { at: new Date(Date.now() + 5000), allowWhileIdle: true }, channelId: 'lembretes', smallIcon: 'ic_stat_bebe', iconColor: '#2e7d5b' }] });
    toast('Aguarde 5 segundos…');
  }
  if (ac === 'pedirNotif') { await LocalNotifications.requestPermissions(); statusNotif(); reagendar(); }
  if (ac === 'alarmeExato') { try { await LocalNotifications.changeExactNotificationSetting(); } catch {} }
  if (ac === 'exportar') { await copiar(JSON.stringify({ events: S.events, config: S.config })); toast('Backup copiado — cole num lugar seguro'); }
  if (ac === 'importar') {
    const txt = prompt('Cole aqui o texto do backup:'); if (!txt) return;
    try {
      const j = JSON.parse(txt); if (!Array.isArray(j.events)) throw 0;
      S.config = { ...CONFIG_PADRAO, ...j.config }; await gravarConfig();
      for (const ev of j.events) await gravarEvento(ev);
      toast(`${j.events.length} registros restaurados`);
    } catch { toast('Backup inválido'); }
  }
});
document.querySelector('main').addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.cfg) {
    let v = t.value;
    if (t.type === 'number') v = Number(v) || 0;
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
  render();
  await prepararNotificacoes();
  if (S.sync) {
    try { fbApp = null; const s = S.sync; await reconectar(s); } catch (e) { console.warn(e); }
  }
  reagendar();
  CapApp.addListener('appStateChange', st => { if (st.isActive) { render(); reagendar(); } }).catch?.(() => {});
  LocalNotifications.addListener('localNotificationActionPerformed', () => { S.tela = 'inicio'; render(); }).catch?.(() => {});
  setInterval(() => { if (S.tela === 'inicio') render(); }, 60000);
}
async function reconectar(s) {
  fbApp = initializeApp(s.cfg, 'bb-' + Date.now());
  try { db = initializeFirestore(fbApp, { localCache: persistentLocalCache() }); }
  catch { db = initializeFirestore(fbApp, { localCache: memoryLocalCache() }); }
  iniciarEscuta();
}
document.addEventListener('backbutton', () => fecharSheet());
iniciar();
