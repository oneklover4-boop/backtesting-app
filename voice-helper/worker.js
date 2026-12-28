/* Tape Replay shared voice helper (Cloudflare Worker).
   Holds the OpenAI key as a secret so it never appears in the website.
   Anyone using the website gets it, no code needed. To stop strangers draining the credit:
   only the website may call it (/transcribe writes down a recording, /notes summarises backtest notes), and there are daily spending limits per person (by internet address) and in total.
   Secret (set by the GitHub workflow): OPENAI_API_KEY. Daily spending limits: PER_IP_CENTS and TOTAL_CENTS in wrangler.toml. */
const SITE = ['https://oneklover4-boop.github.io'];
const MAX_BYTES = 12 * 1024 * 1024;           // about 10 minutes of speech
const MODEL = 'gpt-4o-transcribe';

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return { 'Access-Control-Allow-Origin': SITE.includes(o) ? o : SITE[0], 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code, X-Write', 'Access-Control-Expose-Headers': 'X-Saved-At', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
}
const json = (req, status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/') return json(req, 200, { ok: true, ready: !!env.OPENAI_API_KEY });
    if (url.pathname.startsWith('/journal/')) return journal(req, env, url);
    if (req.method !== 'POST' || (url.pathname !== '/transcribe' && url.pathname !== '/notes')) return json(req, 404, { error: { message: 'not found' } });
    const origin = req.headers.get('Origin') || '';
    if (!SITE.includes(origin)) return json(req, 403, { error: { message: 'only the Tape Replay website can use the shared mic' } });
    if (!env.OPENAI_API_KEY) return json(req, 500, { error: { message: 'the shared mic has no OpenAI key yet' } });
    const day = new Date().toISOString().slice(0, 10), ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    const limiter = env.LIMITER.get(env.LIMITER.idFromName('daily'));
    const ask = (o) => limiter.fetch('https://limiter/', { method: 'POST', body: JSON.stringify({ day, ip, perIp: Math.round((+env.PER_IP_CENTS || 50) * 1e4), total: Math.round((+env.TOTAL_CENTS || 500) * 1e4), ...o }) }).then(x => x.json());
    if (url.pathname === '/notes') return notes(req, env, ask);
    const len = +(req.headers.get('Content-Length') || 0);
    if (len > MAX_BYTES) return json(req, 413, { error: { message: 'that recording is too long (10 minutes max)' } });
    let inForm; try { inForm = await req.formData(); } catch (e) { return json(req, 400, { error: { message: 'no recording received' } }); }
    const file = inForm.get('file');
    if (!file || typeof file === 'string') return json(req, 400, { error: { message: 'no recording received' } });
    if (file.size > MAX_BYTES) return json(req, 413, { error: { message: 'that recording is too long (10 minutes max)' } });
    const out = new FormData();
    out.append('file', file, file.name || 'note.webm');
    // gpt-4o-transcribe, or whisper-1 when the page sends a piece again because the first try skipped words (2026-12-03)
    const model = inForm.get('model') === 'whisper-1' ? 'whisper-1' : MODEL;
    out.append('model', model);
    out.append('language', 'en');
    const prompt = inForm.get('prompt'); if (typeof prompt === 'string') out.append('prompt', prompt.slice(0, 2000));
    if (model === MODEL) out.append('chunking_strategy', 'auto');   // without it gpt-4o-transcribe drops stretches of talk after pauses
    const lim = await ask({ op: 'check' });
    if (!lim.ok) return json(req, 429, { error: { message: lim.why === 'ip' ? 'you have used today\'s shared mic allowance. It resets at midnight.' : 'the shared mic has reached today\'s limit for everyone. It resets at midnight.' } });
    let r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY }, body: out });
    let body = await r.text();
    if (r.status === 400 && /chunking/i.test(body)) { out.delete('chunking_strategy'); r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY }, body: out }); body = await r.text(); }
    if (r.ok) await ask({ op: 'add', micros: costMicros(body, file.size) });
    if (r.status === 401) return json(req, 502, { error: { message: 'the shared mic\'s OpenAI key was not accepted' } });
    return new Response(body, { status: r.status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
  }
};

/* Backtest notes summary: reads everything the trader said about one trade and returns the short summary fields as JSON.
   Same instructions as NOTES_SYS in index.html. Counted in the same daily limits (a summary costs about a tenth of a cent). */
const NOTES_MODELS = ['gpt-4.1-mini', 'gpt-4o-mini'];
const NOTES_SYS = 'You fill in the top of a backtesting journal entry for an ICT-style futures trader (MNQ, MES, NQ, ES). You get everything the trader said about one trade (or a day with no trade), word for word, and the current answers. Return JSON with exactly these keys: "confirmation", "bias", "manipulation", "dol". Each answer is one to four words, the way a trader writes a journal: confirmation = what confirmed the entry (for example "SMT with ES, 1m CISD" or "5m iFVG"); bias = exactly "Bullish" or "Bearish", or "" if they did not say; manipulation = what price manipulated into or swept before the move (for example "Asia high" or "4H FVG"); dol = the draw on liquidity (for example "BSL above PDH" or "PWL"). Rules: only what they said, never invent; "" for anything they did not mention; no sentences, no reasons, no "I", no filler (the full words are kept separately); use shorthand: FVG, iFVG, BPR, SMT, CISD, MSS, BOS, OTE, BSL, SSL, PDH, PDL, PWH, PWL, EQH, EQL, NWOG, NDOG, 1m, 5m, 15m, 1H, 4H, Asia, London, NY AM, NY PM. Keep a current answer unless what they said changes it.';
const FIELDS = [['Confirmation', 'confirmation'], ['Bias', 'bias'], ['Manipulated into', 'manipulation'], ['DOL', 'dol']];
/* Journal template mode (mode: 'tpl'): every heading of the trader's template. Same as NOTES_TPL_SYS / TPL_KEYS in index.html */
const NOTES_TPL_SYS = 'You turn a futures trader\'s spoken trade notes into their trading journal. The trader (ICT style, trades MNQ, MES, NQ, ES) talks freely about one trade: they ramble, repeat themselves and go off topic. Usually they talk through what they are reacting off and why they are entering, and at the end they say how their psychology was, what they can improve, and a grade for the trade. Speech-to-text wrote it down word for word, with mistakes. Read ALL of it, then fill the journal. Return JSON with exactly these keys: "range", "mmxm", "htf_trend", "confirmation", "why", "psych", "improve", "learn", "confidence", "faded", "a_plus_dol", "po3", "amd", "true_manip", "pd_array", "ltf_lrl", "hr_lr", "smt", "cisd". The first three are their HTF narrative (higher-timeframe story). range (The range): ONLY one of "HRLR", "LRLR" or "HRHR", nothing else (HR = high resistance, LR = low resistance liquidity on each side of the range; "HR LR", "LR v HR", "LRVHR", "high resistance v low resistance" = HRLR; "high resistance v high resistance" = HRHR; "low resistance v low resistance" = LRLR). If they named it more than once, use the one for their main HTF story. Speech-to-text also writes HRLR as "HLL", "HRV", "H-O-L-O", "HRVLR"; HRHR as "HR v HR", "HRVH"; LRLR as "LR versus LR", "LRL v LRL". If they never named the range but answered the checklist "HR LR yes", range is "HRLR". Never write a sentence here. "" if they did not say. mmxm (The MMXM): ONLY the shape "HTF X, LTF X", where X is the word they used for each timeframe when they gave their MMXM (usually continuation, reversal or rebalance, sometimes buy model or sell model: "HTF buy model, LTF sell model"), always HTF first: "low time frame reversal, high time frame continuation" = "HTF continuation, LTF reversal"; "high time frame and low time frame continuation" = "HTF continuation, LTF continuation". If they correct themselves ("actually, no, ..."), use the correction. If they gave only one timeframe, write only that one (e.g. "HTF continuation"). Speech-to-text writes buy model as "bimodal" / "by model" and sell model as "cell model". A buy or sell model they only mention while describing the HTF background ("we are in a big buy model") is NOT their MMXM answer: when they later give the HTF/LTF answer, use that. "" if they did not give the HTF/LTF shape. htf_trend (Along or against HTF trend): exactly "Along" or "Against", nothing else. If they said it ("along / with the trend", "against the trend", "counter trend"; speech-to-text "a long" = along), use what they said, and if they corrected themselves use the correction. If they did not say it, work it out from everything they said: compare the trade they took (given at the top when known) with the higher-timeframe trend or bias they described (daily / 4H / weekly bullish or bearish, buy model = bullish, sell model = bearish): same direction = "Along", opposite = "Against". "" only if there is no trade or no HTF trend in what they said. Leave the HTF narrative out of why. confirmation: the entry confirmation as a timeframe plus the PD array, usually an iFVG, written exactly like "1m iFVG", "2m iFVG", "3m iFVG", "4m iFVG", "5m iFVG" ("one minute inverse FVG", "I F V G", "IFEG", "inversion fair value gap" all = iFVG). If they confirmed with something else, write it the same short way (e.g. "5m FVG", "1m CISD"). Only the confirmation, nothing else. why (Why for the trade): ONLY what they said after the keyword phrase "the why for this trade" (also "why for the trade", "why I took this trade", "reason for this trade", or speech-to-text versions like "Y for this trade"), up to where they move on to their psychology, what to improve, the grade, the confirmation on its own or the checklist. Anything said BEFORE that keyword (their bias, the day\'s plan, the talk-through) must NOT go in why: it stays only in the full transcript. If they never said the keyword, why is "". Do NOT summarise or shorten it: keep their own words and order, only remove filler (um, uh, like, you know, basically, so yeah), false starts and exact repeats, fix speech-to-text trading terms (FVG, iFVG, SMT, CISD, MSS, BSL, SSL, PDH, PDL, 1m, 15m, 4H, Asia, London, NY AM) and add punctuation. Always write trading terms in shorthand so the journal can be searched: "15 minute fair value gap" = "15m FVG", "one minute inverse FVG" = "1m iFVG", "previous day high" = "PDH", "previous day low" = "PDL", "buy side" = "BSL", "sell side" = "SSL", "order block" = "OB", "1 hour" = "1H". Leave out what belongs in psych, improve and confidence, and leave out the checklist answers (like "PO3 yes", "true manip yes", "HR LR no"). psych (Psychology): what they said about their psychology, mindset or emotions on this trade, in their own words, lightly cleaned the same way. Drop lead-ins like "psychology wise" or "what I can improve is". improve (What can I improve): what they said they did wrong or need to do better next time ("what can I improve", "I need to", "I should have", "next time I will"), in their own words, lightly cleaned. learn (What can I learn): the lessons and takeaways they said ("what do I learn from this", "what can I learn", "the lesson is", "I learned that"), in their own words, lightly cleaned. Never put the same sentence in both improve and learn: a sentence they introduced as a lesson or something learned goes in learn, a sentence about what they must do better goes in improve. "" for either if they said nothing of that kind. confidence: the grade they gave the trade, exactly one of A+, A, A-, B+, B, B-, C+, C, C-, D, F ("A plus" = A+, "B minus" = B-). Only a grade they said; otherwise "". faded (Faded trades): what they said about setups they saw but chose NOT to take (faded, sat out, passed on, "I\'m going to fade this"), copied WORD FOR WORD in their order: do NOT summarise, shorten, reorder or add labels, and never add colons or anything they did not say. Only remove filler (um, uh) and fix speech-to-text trading terms; several fades simply follow one another as they said them. Leave the trade they actually took out of faded, and leave fades out of why. If they faded nothing, faded is "". Yes/no checklist (a_plus_dol = A+ DOL, po3 = PO3, amd = AMD, true_manip = True manip, pd_array = PD array, ltf_lrl = LRL, hr_lr = HR LR, smt = SMT, cisd = CISD): exactly "Yes", "No" or "". Only when they said that name and then yes or no ("PO3/AMD yes" = both Yes), except smt = Yes if they said they had SMT and cisd = Yes if they said they had a CISD. Never judge them yourself. Speech-to-text mishears: "A plus DOL", "A plus dole" = A+ DOL; "true minute PS", "true man ups" = True manip; "PO three", "P03", "power of three" = PO3; "a m d" = AMD; "PD ray" = PD array; "L R L", "LTF LRL", "low resistance liquidity" = LRL; "H R L R", "HRLR" = HR LR; "C I S D", "CSD" = CISD; "S M T" = SMT. Never invent anything they did not say; "" when they said nothing for a key. Ignore any current answers given: fill everything fresh from what they said.';
const TPL_KEYS = [['The range', 'range'], ['The MMXM', 'mmxm'], ['Along or against HTF trend', 'htf_trend'], ['Confirmation', 'confirmation'], ['Why for the trade', 'why'], ['Psychology', 'psych'], ['What can I improve', 'improve'], ['What can I learn', 'learn'], ['Confidence', 'confidence'], ['Faded trades', 'faded'], ['A+ DOL', 'a_plus_dol'], ['PO3', 'po3'], ['AMD', 'amd'], ['True Manip', 'true_manip'], ['PD Array', 'pd_array'], ['LRL', 'ltf_lrl'], ['HR LR', 'hr_lr'], ['SMT', 'smt'], ['CISD', 'cisd']];
/* Yes/no headings that are the trader's own judgement: never filled unless the heading's name (or a misheard version) is in what they said */
const NAMED = [['true_manip', /(?:^|[^\w])(?:true|through|tru)\s*(?:manip|man|mani|manny|min|minute|menu|mana|mean|m\.?\s?a\.?\s?n)/i], ['a_plus_dol', /(?:^|[^\w])a\s?(?:\+|plus|-plus)\s?(?:dol|d\.?\s?o\.?\s?l|dole|doll|dull|doal)/i],
  ['amd', /(?:^|[^\w])(?:amd|a\.?\s?m\.?\s?d)(?:'s)?\b/i], ['po3', /(?:^|[^\w])(?:p\.?\s?[o0]\.?\s?(?:3|three)|power of (?:3|three)|pio three|pure three)\b/i], ['pd_array', /(?:^|[^\w])(?:pd|p\.?\s?d|pd's|pede|pt)\s?(?:arrays?|a ray|ray|arra)\b/i],
  ['hr_lr', /(?:^|[^\w])(?:h[\s.\-]?r\.?[\s,\/\-]*(?:(?:and|slash|or|to)[\s,\-]*)?l[\s.\-]?r\b|hrlr|high resistance)/i], ['ltf_lrl', /(?:^|[^\w])(?:lrl|l[\s.\-]?r[\s.\-]?l\b|low resistance liquidity)/i]];
const WHY_KW = /(?:^|[^\w])(?:(?:the\s+)?(?:why|y|reason|reasons)\s+(?:for|of|behind)\s+(?:this|the|my|that)\s+trade|why\s+i\s+took\s+(?:this|the)\s+trade)/i;   // "so the why for this trade": Why for the trade starts here
async function notes(req, env, ask) {
  let inp; try { inp = await req.json(); } catch (e) { return json(req, 400, { error: { message: 'nothing to summarise' } }); }
  const said = typeof inp.said === 'string' ? inp.said.trim().slice(0, 20000) : '', cur = inp.notes && typeof inp.notes === 'object' ? inp.notes : {};
  const tpl = inp.mode === 'tpl', F = tpl ? TPL_KEYS : FIELDS, SYS = tpl ? NOTES_TPL_SYS : NOTES_SYS;
  if (!said) return json(req, 400, { error: { message: 'nothing to summarise' } });
  const lim = await ask({ op: 'check' });
  if (!lim.ok) return json(req, 429, { error: { message: 'the shared notes helper has reached today\'s limit. It resets at midnight.' } });
  const user = 'Current notes:\n' + F.map(([l]) => `${l}: ${typeof cur[l] === 'string' ? cur[l].slice(0, 600) : ''}`).join('\n') + '\n\nEverything they said:\n' + said;
  let r, body;
  for (const model of (tpl ? ['gpt-4.1', ...NOTES_MODELS] : NOTES_MODELS)) {
    r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, temperature: 0, max_tokens: 2500, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: SYS }, { role: 'user', content: user }] }) });
    body = await r.text(); if (r.ok || (r.status !== 404 && r.status !== 400)) break;   // that model isn't available: try the next one
  }
  if (!r.ok) return json(req, 502, { error: { message: 'the notes helper said: error ' + r.status } });
  let d; try { d = JSON.parse(body); } catch (e) { return json(req, 502, { error: { message: 'the notes helper gave no answer' } }); }
  const u = d.usage || {}, big = /^gpt-4\.1(?!-)/.test(d.model || ''); await ask({ op: 'add', micros: Math.max(1, Math.ceil((u.prompt_tokens || 2000) * (big ? 2 : 0.4) + (u.completion_tokens || 300) * (big ? 8 : 1.6))) });   // gpt-4.1: $2 in, $8 out; gpt-4.1-mini: $0.40 in, $1.60 out per million tokens
  let o = {}; try { o = JSON.parse(d.choices[0].message.content) || {}; } catch (e) {}
  const out = {}; for (const [, k] of F) out[k] = typeof o[k] === 'string' ? o[k].slice(0, 6000) : '';
  if (tpl) for (const [k, re] of NAMED) if (out[k] && !re.test(said)) out[k] = '';   // these yes/no headings only count when their name was said
  if (tpl && out.why && !WHY_KW.test(said)) out.why = '';   // Why for the trade only after the keyword
  return json(req, 200, { notes: out });
}

/* What a recording cost, in millionths of a dollar, from OpenAI's own token count
   (gpt-4o-transcribe: audio in $6, text in $2.50, text out $10 per million tokens).
   If OpenAI doesn't say, guess from the file size (about 1 KB per 0.1 s of speech, $0.006 a minute), so it never counts as free. */
function costMicros(body, bytes) {
  const guess = Math.ceil(bytes / 1000 * 10);   // ~ $0.0001 per second at ~8 KB/s -> 10 micros per KB
  try { const u = JSON.parse(body).usage; if (u && u.type === 'tokens') { const d = u.input_token_details || {}, audio = d.audio_tokens ?? u.input_tokens ?? 0, text = d.text_tokens ?? 0;
      return Math.max(1, Math.ceil(audio * 6 + text * 2.5 + (u.output_tokens || 0) * 10)); }
    if (u && u.type === 'duration') return Math.ceil(u.seconds * 100); } catch (e) {}
  return Math.max(100, guess);
}

/* Daily counters, kept in one small Durable Object so every request sees the same numbers */
export class Limiter {
  constructor(state) { this.st = state.storage; }
  async fetch(req) {
    const { op, day, ip, perIp, total, micros } = await req.json();
    if ((await this.st.get('day')) !== day) { await this.st.deleteAll(); await this.st.put('day', day); }
    const all = (await this.st.get('all')) || 0, mine = (await this.st.get('ip:' + ip)) || 0;
    if (op === 'add') { const m = Math.max(0, +micros || 0); await this.st.put('all', all + m); await this.st.put('ip:' + ip, mine + m); return Response.json({ ok: true, all: all + m, mine: mine + m }); }
    if (all >= total) return Response.json({ ok: false, why: 'total' });
    if (mine >= perIp) return Response.json({ ok: false, why: 'ip' });
    return Response.json({ ok: true, all, mine });
  }
}

/* Journal auto-save: each device that has a journal key saves an ENCRYPTED copy of its journal here after every change.
   The app encrypts with the key (AES-GCM, PBKDF2) before sending, so this helper only ever holds unreadable bytes.
   Slot id and write token both come from the key (SHA-256), so only someone with the key can find or overwrite a slot.
   PUT /journal/<id> (website only, header X-Write: token, body = encrypted bytes) · GET /journal/<id> = the encrypted bytes. */
const J_MAX = 8 * 1024 * 1024, J_SLOTS = 200, J_CHUNK = 1024 * 1024;
async function journal(req, env, url) {
  const id = url.pathname.slice(9);
  if (!/^[0-9a-f]{32}$/.test(id)) return json(req, 404, { error: { message: 'not found' } });
  const box = env.JOURNAL.get(env.JOURNAL.idFromName('all'));
  if (req.method === 'GET') { const r = await box.fetch('https://journal/get?id=' + id); const h = new Headers(r.headers); for (const [k, v] of Object.entries(cors(req))) h.set(k, v); return new Response(r.body, { status: r.status, headers: h }); }
  if (req.method !== 'PUT' && req.method !== 'DELETE') return json(req, 405, { error: { message: 'use PUT, GET or DELETE' } });
  if (!SITE.includes(req.headers.get('Origin') || '')) return json(req, 403, { error: { message: 'only the Tape Replay website can save a journal' } });
  const tok = req.headers.get('X-Write') || '';
  if (!/^[0-9a-f]{64}$/.test(tok)) return json(req, 401, { error: { message: 'no journal key' } });
  if (req.method === 'DELETE') { const r = await box.fetch('https://journal/del?id=' + id, { method: 'POST', headers: { 'X-Write': tok } }); return json(req, r.status, await r.json()); }
  if (+(req.headers.get('Content-Length') || 0) > J_MAX) return json(req, 413, { error: { message: 'journal too big' } });
  const body = await req.arrayBuffer();
  if (!body.byteLength || body.byteLength > J_MAX) return json(req, 413, { error: { message: 'journal empty or too big' } });
  const r = await box.fetch('https://journal/put?id=' + id, { method: 'PUT', headers: { 'X-Write': tok }, body });
  return json(req, r.status, await r.json());
}
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
export class Journal {
  constructor(state) { this.st = state.storage; }
  async fetch(req) {
    const u = new URL(req.url), id = u.searchParams.get('id'), meta = await this.st.get('m:' + id);
    if (u.pathname === '/get') {
      if (!meta) return Response.json({ error: { message: 'nothing saved yet' } }, { status: 404 });
      const parts = await this.st.get(Array.from({ length: meta.n }, (_, i) => 'c:' + id + ':' + i)), out = new Uint8Array(meta.len); let o = 0;
      for (let i = 0; i < meta.n; i++) { const c = parts.get('c:' + id + ':' + i); out.set(c, o); o += c.byteLength; }
      return new Response(out, { headers: { 'Content-Type': 'application/octet-stream', 'X-Saved-At': new Date(meta.at).toISOString(), 'Cache-Control': 'no-store' } });
    }
    const w = await sha('tape-journal-write|' + req.headers.get('X-Write'));
    if (meta && meta.w !== w) return Response.json({ error: { message: 'wrong journal key' } }, { status: 401 });
    if (u.pathname === '/del') { if (!meta) return Response.json({ ok: true });
      await this.st.delete(['m:' + id, ...Array.from({ length: meta.n }, (_, i) => 'c:' + id + ':' + i)]); await this.st.put('slots', Math.max(0, ((await this.st.get('slots')) || 1) - 1)); return Response.json({ ok: true }); }
    if (!meta && ((await this.st.get('slots')) || 0) >= J_SLOTS) return Response.json({ error: { message: 'no room for new journals' } }, { status: 507 });
    const b = new Uint8Array(await req.arrayBuffer()), n = Math.ceil(b.byteLength / J_CHUNK), put = {};
    for (let i = 0; i < n; i++) put['c:' + id + ':' + i] = b.slice(i * J_CHUNK, (i + 1) * J_CHUNK);
    const at = Date.now(); put['m:' + id] = { w, n, len: b.byteLength, at };
    if (!meta) put.slots = ((await this.st.get('slots')) || 0) + 1;
    await this.st.put(put);
    if (meta && meta.n > n) await this.st.delete(Array.from({ length: meta.n - n }, (_, i) => 'c:' + id + ':' + (n + i)));
    return Response.json({ ok: true, at: new Date(at).toISOString(), bytes: b.byteLength });
  }
}
