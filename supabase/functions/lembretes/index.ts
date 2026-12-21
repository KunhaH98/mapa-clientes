// Lembretes diários: corre todas as manhãs (pg_cron) e envia notificações push
// com renovações e extras a terminar. Também envia uma notificação de teste a pedido da app.
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret' };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

// ---- datas (iguais à app: EDATE do Excel), no fuso de Lisboa ----
const hojeLx = () => { const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon' }).format(new Date()).split('-').map(Number); return Date.UTC(y, m - 1, d); };
const parseD = (s?: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? { y: +m[1], m: +m[2] - 1, d: +m[3] } : null; };
const edate = (p: { y: number; m: number; d: number }, n: number) => { const mo = p.m + n, last = new Date(Date.UTC(p.y, mo + 1, 0)).getUTCDate(); return Date.UTC(p.y, mo, Math.min(p.d, last)); };
const dias = (t: number) => Math.round((t - hojeLx()) / 864e5);

// deno-lint-ignore no-explicit-any
function resumo(db: any, semanal: boolean) {
  const s = { contrato: 24, calcInicio: true, avisoMeses: 4, avisoExt: 30, ...(db.settings || {}) };
  if (!s.fimAuto) Object.assign(s, { contrato: 24, calcInicio: true });   // sem data de fim: início + 2 anos
  const meses = +(s.avisoMeses ?? 4);
  const hoje: string[] = [], aviso: string[] = [], ext: string[] = [];
  let podem = 0, breve = 0;
  for (const c of db.casas || []) {
    if (c.estado !== 'cliente' && !c.nome) continue;
    const nome = c.nome || c.morada || 'Cliente';
    const reg = parseD(c.registo), ini = parseD(c.inicio);
    let ren: number | null = null;
    const fim = parseD(c.fim);
    if (fim) ren = Date.UTC(fim.y, fim.m, fim.d);   // data de fim escrita à mão tem prioridade
    else if (reg && +c.contratoFalta > 0) ren = edate(reg, +c.contratoFalta);
    else if (!(+c.contratoFalta > 0) && s.calcInicio && ini) ren = edate(ini, +s.contrato);
    if (ren !== null) {
      const d = dias(ren);
      const r = new Date(ren), dAviso = dias(edate({ y: r.getUTCFullYear(), m: r.getUTCMonth(), d: r.getUTCDate() }, -meses));
      if (d <= 0) podem++; else if (dAviso <= 0) breve++;
      if (d === 0) hoje.push(nome);
      else if (dAviso === 0) aviso.push(`${nome} (faltam ${meses} meses)`);
      else if (d === 30 || d === 7 || d === 1) aviso.push(`${nome} (${d} ${d === 1 ? 'dia' : 'dias'})`);
    }
    if (c.extras === 'Sim' && reg && +c.extrasFalta > 0) {
      const d = dias(edate(reg, +c.extrasFalta));
      if (d === 0 || d === +s.avisoExt || d === 7) ext.push(d === 0 ? `${nome} (hoje)` : `${nome} (${d} dias)`);
    }
  }
  const linhas: string[] = [];
  if (hoje.length) linhas.push(`Contrato acaba hoje: ${hoje.join(', ')}`);
  if (aviso.length) linhas.push(`Fim de contrato a chegar: ${aviso.join(', ')}`);
  if (ext.length) linhas.push(`Extras a terminar: ${ext.join(', ')}`);
  if (semanal && (podem || breve)) linhas.push(`Esta semana: ${podem} contratos terminados, ${breve} acabam nos próximos ${meses} meses.`);
  return linhas;
}

async function enviar(userId: string, payload: object) {
  const { data: subs } = await sb.from('push_subs').select('endpoint, sub').eq('user_id', userId);
  let n = 0;
  for (const s of subs || []) {
    try { await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 86400 }); n++; }
    // deno-lint-ignore no-explicit-any
    catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from('push_subs').delete().eq('endpoint', s.endpoint); }
  }
  return n;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const { data: cfg } = await sb.from('app_config').select('k, v');
  const C = Object.fromEntries((cfg || []).map((r: { k: string; v: string }) => [r.k, r.v]));
  webpush.setVapidDetails('mailto:avisos@mapa-clientes.app', C.vapid_public, C.vapid_private);
  const body = await req.json().catch(() => ({}));

  if (body.teste) {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: u } = await sb.auth.getUser(token);
    if (!u?.user) return json({ erro: 'sem sessão' }, 401);
    const n = await enviar(u.user.id, { title: 'Mapa de clientes', body: 'As notificações estão a funcionar ✅', tag: 'teste' });
    return json({ enviadas: n });
  }

  if (req.headers.get('x-cron-secret') !== C.cron_secret) return json({ erro: 'proibido' }, 403);
  const semanal = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', weekday: 'short' }).format(new Date()) === 'Mon';
  const { data: rows } = await sb.from('dados').select('user_id, data');
  let total = 0;
  for (const r of rows || []) {
    const linhas = resumo(r.data || {}, semanal);
    if (!linhas.length) continue;
    total += await enviar(r.user_id, { title: 'Clientes: lembretes de hoje', body: linhas.join('\n'), tag: 'diario', url: './#clientes' });
  }
  return json({ ok: true, enviadas: total });
});
