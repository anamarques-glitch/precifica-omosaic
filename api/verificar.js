// Confere o estado (reformado ou não) de um anúncio: abre o link, pega as fotos e o texto,
// junta com os prints que o corretor colou e pede a classificação ao Claude.
const { autenticado } = require('./_auth');
const { perguntarJSON, imagensValidas, ErroClaude } = require('./_claude');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_FOTOS = 8;
const MAX_HTML = 4 * 1024 * 1024;
const MAX_FOTO = 3.5 * 1024 * 1024;
const MIN_FOTO = 12 * 1024;

function urlPermitida(u) {
  let url;
  try { url = new URL(u); } catch (e) { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const h = url.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return null;
  if (/^[\d.]+$/.test(h) || h.includes(':')) return null; // IP direto
  return url;
}

async function baixar(url, opts) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeout);
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'pt-BR,pt;q=0.9', accept: opts.accept, ...(opts.referer ? { referer: opts.referer } : {}) },
      redirect: 'follow',
      signal: ctl.signal,
    });
    if (!r.ok) return { status: r.status };
    const tipo = (r.headers.get('content-type') || '').toLowerCase();
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > opts.max) return { status: 413 };
    return { status: r.status, tipo, buf, final: r.url };
  } catch (e) {
    return { status: 0 };
  } finally {
    clearTimeout(t);
  }
}

function decodificar(s) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
}

function textoDaPagina(html) {
  const meta = [];
  const pega = re => { const m = html.match(re); if (m) meta.push(decodificar(m[1]).trim()); };
  pega(/<title[^>]*>([^<]{3,300})<\/title>/i);
  pega(/<meta[^>]+(?:property|name)=["']og:description["'][^>]+content=["']([^"']{10,2000})/i);
  pega(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{10,2000})/i);
  const corpo = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
  // trechos que falam do estado do imóvel
  const trechos = [];
  const re = /.{0,160}(reforma|reformad|original|conserva|acabament|porcelanato|planejad|taco|piso|retrofit|novo|nunca habitado).{0,160}/gi;
  let m;
  while ((m = re.exec(corpo)) && trechos.join(' ').length < 2500) trechos.push(m[0].trim());
  return [...meta, ...trechos].join('\n').slice(0, 4000);
}

function candidatasDeFotos(html, base) {
  const achadas = [];
  const add = u => {
    if (!u) return;
    u = decodificar(u.trim());
    if (u.startsWith('//')) u = 'https:' + u;
    let abs;
    try { abs = new URL(u, base).toString(); } catch (e) { return; }
    if (!/^https?:/i.test(abs)) return;
    if (/\.svg(\?|$)|logo|icon|sprite|avatar|favicon|placeholder|blank\.|pixel|marker|banner|selo|badge|whatsapp|facebook|instagram|google|maps?\./i.test(abs)) return;
    if (!achadas.includes(abs)) achadas.push(abs);
  };
  let m;
  const reMeta = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]+content=["']([^"']+)/gi;
  while ((m = reMeta.exec(html))) add(m[1]);
  const reImg = /<(?:img|source)[^>]+?(?:data-src|data-lazy-src|data-original|src)=["']([^"']+\.(?:jpe?g|webp|png)[^"']*)["']/gi;
  while ((m = reImg.exec(html))) add(m[1]);
  const reSet = /srcset=["']([^"']+)["']/gi;
  while ((m = reSet.exec(html))) {
    const partes = m[1].split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean);
    add(partes[partes.length - 1]);
  }
  // galerias que vêm em JSON dentro da página
  const reSolta = /https?:(?:\\?\/){2}[^"'\s<>()]+?\.(?:jpe?g|webp|png)(?:\?[^"'\s<>()]*)?/gi;
  while ((m = reSolta.exec(html)) && achadas.length < 60) add(m[0]);
  return achadas;
}

async function lerAnuncio(link) {
  const url = urlPermitida(link);
  if (!url) return { erro: 'Link inválido.' };
  const pag = await baixar(url.toString(), { timeout: 12000, max: MAX_HTML, accept: 'text/html,application/xhtml+xml' });
  if (!pag.buf) {
    return { erro: pag.status === 403 || pag.status === 401 ? 'O site bloqueou o acesso automático.' : pag.status === 0 ? 'O site não respondeu.' : `O site respondeu com erro ${pag.status}.` };
  }
  const html = pag.buf.toString('utf8');
  if (/cf-chl|challenge-platform|captcha|Just a moment/i.test(html) && html.length < 60000) {
    return { erro: 'O site pediu verificação de robô e bloqueou o acesso automático.' };
  }
  if (/type=["']password["']/i.test(html) && /login|entrar|senha/i.test(html) && html.length < 150000) {
    return { erro: 'O link pede login (como o Captei).', texto: '' };
  }
  const texto = textoDaPagina(html);
  const base = pag.final || url.toString();
  const cands = candidatasDeFotos(html, base).filter(u => urlPermitida(u)).slice(0, 16);
  const baixadas = await Promise.all(cands.map(u => baixar(u, { timeout: 8000, max: MAX_FOTO, accept: 'image/jpeg,image/png,image/webp,image/*', referer: base })));
  const fotos = [];
  const vistos = new Set();
  for (const b of baixadas) {
    if (fotos.length >= MAX_FOTOS) break;
    if (!b.buf || b.buf.length < MIN_FOTO) continue;
    const tipo = b.tipo.split(';')[0].trim();
    const ok = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(tipo) ? tipo : null;
    if (!ok) continue;
    const chave = b.buf.length + ':' + b.buf.subarray(0, 64).toString('base64');
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    fotos.push({ media_type: ok, data: b.buf.toString('base64') });
  }
  return { texto, fotos };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido.' });
  if (!autenticado(req)) return res.status(401).json({ erro: 'login' });

  const { prompt, imagens, url } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20000) {
    return res.status(400).json({ erro: 'Pedido inválido.' });
  }
  const prints = imagensValidas(imagens, MAX_FOTOS);
  if (!prints) return res.status(400).json({ erro: 'Formato de imagem não aceito. Use PNG ou JPG.' });

  let pagina = null;
  if (url) pagina = await lerAnuncio(url);

  const fotos = [...prints, ...((pagina && pagina.fotos) || [])].slice(0, MAX_FOTOS + 2);
  const texto = (pagina && pagina.texto) || '';
  if (!fotos.length && !texto) {
    return res.status(200).json({
      dados: { estado: null, confianca: 'baixa', linkBloqueado: true, motivo: `${(pagina && pagina.erro) || 'Não encontrei fotos no link.'} Abra o anúncio e cole prints das fotos internas.` },
    });
  }

  let pedido = prompt;
  pedido += `\n\nVocê recebeu ${fotos.length} foto(s)${prints.length ? `, sendo ${prints.length} print(s) enviados pelo corretor` : ''}${pagina && pagina.fotos ? ` e ${pagina.fotos.length} tirada(s) da página do anúncio` : ''}.`;
  if (texto) pedido += `\n\nTexto da página do anúncio (pode exagerar; as fotos valem mais):\n"""\n${texto}\n"""`;

  try {
    const dados = await perguntarJSON(pedido, fotos);
    dados.fotos = fotos.length;
    if (pagina && pagina.erro) dados.linkBloqueado = true;
    return res.status(200).json({ dados });
  } catch (e) {
    const status = e instanceof ErroClaude ? e.status : 502;
    return res.status(status).json({ erro: e.message || 'O Claude não conseguiu responder agora.' });
  }
};
