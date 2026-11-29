// ── LINE MONITOR WORKER v4 ──
// Game lines via Odds API (multi-book consensus) + ESPN fallback
// Prop lines via Linemate + Odds API player props
// Sharp money detection via ActionNetwork (free)
// Alerts via ntfy.sh

const PUSHOVER_TOKEN = 'azd2cgww8646hw6kwxz2msqm4stjgv';
const PUSHOVER_USER  = 'uotfgztq2p4kpdeafi6pon442cziqc';
const PUSHOVER_URL   = 'https://api.pushover.net/1/messages.json';
const PROXY          = 'https://sports-proxy.dion-miller11.workers.dev';

const DEFAULT_THRESHOLDS = {
  spread:     1.5,
  total:      2.0,
  ml:         20,
  prop:       0.5,
  rlm_public: 60,
  steam:      2.0,
};

const DEFAULT_SPORT_TOGGLES = {
  nfl: true, ncaaf: true, nba: true, wnba: true,
  mlb: true, nhl: true, mma: false, epl: false, ucl: false, mls: false,
};

const DEFAULT_ALERT_PRIORITIES = {
  rlm: 'high', steam: 'high', prop: 'default', move: 'default',
};

// Loaded from KV at runtime
let THRESHOLDS = { ...DEFAULT_THRESHOLDS };
let SPORT_TOGGLES = { ...DEFAULT_SPORT_TOGGLES };
let ALERT_PRIORITIES = { ...DEFAULT_ALERT_PRIORITIES };

async function loadSettings(env) {
  try {
    const raw = await env.LINE_MONITOR_KV.get('config:settings');
    if (!raw) return;
    const s = JSON.parse(raw);
    if (s.thresholds) THRESHOLDS = { ...DEFAULT_THRESHOLDS, ...s.thresholds };
    if (s.sportToggles) SPORT_TOGGLES = { ...DEFAULT_SPORT_TOGGLES, ...s.sportToggles };
    if (s.alertPriorities) ALERT_PRIORITIES = { ...DEFAULT_ALERT_PRIORITIES, ...s.alertPriorities };
  } catch(e) { console.error('loadSettings failed:', e.message); }
}

// ESPN sport configs
const GAME_SPORTS = [
  { key: 'nfl',   label: 'NFL',    espn: 'football/nfl',             an: 'nfl'   },
  { key: 'ncaaf', label: 'NCAAFB', espn: 'football/college-football', an: 'ncaaf' },
  { key: 'nba',   label: 'NBA',    espn: 'basketball/nba',            an: 'nba'   },
  { key: 'ncaab', label: 'NCAAB',  espn: 'basketball/mens-college-basketball', an: null },
  { key: 'wnba',  label: 'WNBA',   espn: 'basketball/wnba',           an: null    },
  { key: 'mlb',   label: 'MLB',    espn: 'baseball/mlb',              an: 'mlb'   },
  { key: 'nhl',   label: 'NHL',    espn: 'hockey/nhl',                an: 'nhl'   },
  { key: 'mma',   label: 'MMA',    espn: 'mma/ufc',                   an: null    },
  { key: 'epl',   label: 'EPL',    espn: 'soccer/eng.1',              an: null    },
  { key: 'ucl',   label: 'UCL',    espn: 'soccer/uefa.champions',     an: null    },
  { key: 'mls',   label: 'MLS',    espn: 'soccer/usa.1',              an: null    },
];

// Prop sports via Linemate
const LM_EXTRA = '&outcomes=OVER,YES,COVER&sortBySignals=RECENT_FORM';
const PROP_SPORTS = [
  { key: 'nfl',  label: 'NFL',  lmUrl: 'https://api.linemate.io/api/nfl/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200'+LM_EXTRA  },
  { key: 'nba',  label: 'NBA',  lmUrl: 'https://api.linemate.io/api/nba/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200'+LM_EXTRA  },
  { key: 'wnba', label: 'WNBA', lmUrl: 'https://api.linemate.io/api/wnba/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200'+LM_EXTRA },
  { key: 'mlb',  label: 'MLB',  lmUrl: 'https://api.linemate.io/api/mlb/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200'+LM_EXTRA  },
  { key: 'nhl',  label: 'NHL',  lmUrl: 'https://api.linemate.io/api/nhl/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200'+LM_EXTRA  },
  { key: 'ncaab', label: 'NCAAB', lmUrl: 'https://api.linemate.io/api/ncaab/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200'+LM_EXTRA },
];

// ── FETCH WITH TIMEOUT ──
async function fetchWithTimeout(url, opts = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch(e) {
    clearTimeout(timer);
    throw e;
  }
}

// ── SEND NTFY (with email fallback via Resend) ──
async function sendAlert(alert) {
  const message = typeof alert.body === 'string' && alert.body.length > 1024
    ? alert.body.slice(0, 1024) + '\n…(truncated)'
    : alert.body;

  // Map priority: 'high' → 1, default → 0
  const priority = alert.priority === 'high' ? 1 : 0;

  try {
    const res = await fetchWithTimeout(PUSHOVER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token:   PUSHOVER_TOKEN,
        user:    PUSHOVER_USER,
        title:   alert.title,
        message,
        priority,
      }),
    }, 15000);
    if (!res.ok) {
      const txt = await res.text();
      console.error('Pushover error:', res.status, txt);
    }
  } catch(e) { console.error('Pushover failed:', e.message); }
}

// ── FETCH ESPN SCOREBOARD ──
async function fetchESPNGames(sport) {
  try {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${sport.espn}/scoreboard`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 5000);
    if (!res.ok) throw new Error(`ESPN ${res.status}`);
    const data = await res.json();
    const games = [];
    for (const evt of (data.events || [])) {
      const comp = evt.competitions?.[0];
      if (!comp) continue;
      const home = comp.competitors?.find(c => c.homeAway === 'home');
      const away = comp.competitors?.find(c => c.homeAway === 'away');
      if (!home || !away) continue;
      const odds = comp.odds?.[0];
      games.push({
        id: evt.id, sport: sport.key,
        home: home.team?.abbreviation || home.team?.displayName || 'HOME',
        away: away.team?.abbreviation || away.team?.displayName || 'AWAY',
        homeFull: home.team?.displayName || '',
        awayFull: away.team?.displayName || '',
        commence: evt.date,
        spread: odds?.spread != null ? parseFloat(odds.spread) : null,
        total:  odds?.overUnder != null ? parseFloat(odds.overUnder) : null,
        ml_home: odds?.homeTeamOdds?.moneyLine != null ? parseInt(odds.homeTeamOdds.moneyLine) : null,
        ml_away: odds?.awayTeamOdds?.moneyLine != null ? parseInt(odds.awayTeamOdds.moneyLine) : null,
        ts: Date.now(),
      });
    }
    return games;
  } catch(e) { console.error(`ESPN error ${sport.key}:`, e.message); return []; }
}

// ── ODDS API — MULTI-BOOK CONSENSUS LINES ──
// Maps our internal sport keys to The Odds API sport keys
const ODDS_API_SPORT_KEYS = {
  nfl:   'americanfootball_nfl',
  ncaaf: 'americanfootball_ncaaf',
  nba:   'basketball_nba',
  ncaab: 'basketball_ncaab',
  nhl:   'icehockey_nhl',
  mlb:   'baseball_mlb',
  wnba:  'basketball_wnba',
};

// Sharp books to average for consensus line (Pinnacle + DraftKings + FanDuel + BetMGM)
const SHARP_BOOKS = ['pinnacle', 'draftkings', 'fanduel', 'betmgm', 'caesars', 'pointsbet'];

async function fetchOddsAPILines(sportKey, apiKey) {
  try {
    const oddsKey = ODDS_API_SPORT_KEYS[sportKey];
    if (!oddsKey || !apiKey) return {};
    const url = `https://api.the-odds-api.com/v4/sports/${oddsKey}/odds?apiKey=${apiKey}&regions=us&markets=spreads,totals,h2h&oddsFormat=american&dateFormat=iso`;
    const res = await fetchWithTimeout(url, {}, 8000);
    if (!res.ok) {
      console.error(`OddsAPI ${sportKey} ${res.status}`);
      return {};
    }
    const games = await res.json();
    const lineMap = {}; // keyed by "AWAY@HOME" normalized

    for (const game of (games || [])) {
      // Build team abbreviation key — use last word of team name as fallback
      const homeAbbr = (game.home_team || '').split(' ').pop().toUpperCase().slice(0, 4);
      const awayAbbr = (game.away_team || '').split(' ').pop().toUpperCase().slice(0, 4);
      const matchKey = `${awayAbbr}@${homeAbbr}`;

      // Collect spreads, totals, ML across all books (prefer sharp books)
      const spreads = [], totals = [], mlHome = [], mlAway = [];

      for (const book of (game.bookmakers || [])) {
        const bookKey = book.key || '';
        const weight = SHARP_BOOKS.includes(bookKey) ? 2 : 1; // weight sharp books 2x
        for (const market of (book.markets || [])) {
          if (market.key === 'spreads') {
            const homeOut = market.outcomes?.find(o => o.name === game.home_team);
            const awayOut = market.outcomes?.find(o => o.name === game.away_team);
            if (homeOut?.point != null) for (let i = 0; i < weight; i++) spreads.push(homeOut.point);
          }
          if (market.key === 'totals') {
            const overOut = market.outcomes?.find(o => o.name === 'Over');
            if (overOut?.point != null) for (let i = 0; i < weight; i++) totals.push(overOut.point);
          }
          if (market.key === 'h2h') {
            const homeOut = market.outcomes?.find(o => o.name === game.home_team);
            const awayOut = market.outcomes?.find(o => o.name === game.away_team);
            if (homeOut?.price != null) for (let i = 0; i < weight; i++) mlHome.push(homeOut.price);
            if (awayOut?.price != null) for (let i = 0; i < weight; i++) mlAway.push(awayOut.price);
          }
        }
      }

      const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
      const consensusSpread = avg(spreads); // home spread (negative = home fav)
      const consensusTotal  = avg(totals);
      const consensusMLHome = avg(mlHome);
      const consensusMLAway = avg(mlAway);

      lineMap[matchKey] = {
        spread:   consensusSpread != null ? parseFloat(consensusSpread.toFixed(1)) : null,
        total:    consensusTotal  != null ? parseFloat(consensusTotal.toFixed(1))  : null,
        ml_home:  consensusMLHome != null ? Math.round(consensusMLHome)            : null,
        ml_away:  consensusMLAway != null ? Math.round(consensusMLAway)            : null,
        bookCount: game.bookmakers?.length || 0,
        commence: game.commence_time,
        homeTeam: game.home_team,
        awayTeam: game.away_team,
      };
    }
    console.log(`OddsAPI ${sportKey}: ${Object.keys(lineMap).length} games`);
    return lineMap;
  } catch(e) {
    console.error(`OddsAPI fetch error ${sportKey}:`, e.message);
    return {};
  }
}

// ── FETCH ACTION NETWORK PUBLIC BETTING % ──
async function fetchActionNetworkSplits(anKey, dateStr) {
  try {
    const url = `https://api.actionnetwork.com/web/v1/scoreboard/${anKey}?period=game&bookIds=15,30,69,76,123&date=${dateStr}`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.actionnetwork.com/' } }, 5000);
    if (!res.ok) return {};
    const data = await res.json();
    const splits = {};
    for (const game of (data.games || [])) {
      const teams = game.teams || [];
      const awayTeam = teams.find(t => t.id === game.away_team_id);
      const homeTeam = teams.find(t => t.id === game.home_team_id);
      if (!awayTeam || !homeTeam) continue;
      const key = `${awayTeam.abbr}@${homeTeam.abbr}`.toLowerCase();
      const consensus = game.bookmakers?.[0]?.lines?.[0];
      splits[key] = {
        spread_away_pct:  consensus?.spread?.away?.bets_pct  || null,
        spread_home_pct:  consensus?.spread?.home?.bets_pct  || null,
        spread_away_money: consensus?.spread?.away?.money_pct || null,
        spread_home_money: consensus?.spread?.home?.money_pct || null,
        total_over_pct:   consensus?.total?.over?.bets_pct   || null,
        total_under_pct:  consensus?.total?.under?.bets_pct  || null,
        ml_away_pct:      consensus?.ml?.away?.bets_pct      || null,
        ml_home_pct:      consensus?.ml?.home?.bets_pct      || null,
      };
    }
    return splits;
  } catch(e) { console.error('ActionNetwork error:', e.message); return {}; }
}

// ── DETECT GAME LINE MOVEMENT ──
function detectGameMovement(prev, curr, sportLabel, splits) {
  const alerts = [];
  const game = `${curr.away} @ ${curr.home}`;
  const splitKey = `${curr.away}@${curr.home}`.toLowerCase();
  const split = splits?.[splitKey] || {};

  // Spread movement
  if (prev.spread != null && curr.spread != null) {
    const diff = curr.spread - prev.spread;
    const absDiff = Math.abs(diff);
    if (absDiff >= THRESHOLDS.spread) {
      const homePublic = split.spread_home_pct;
      const awayPublic = split.spread_away_pct;
      let rlmNote = '';
      if (homePublic && awayPublic) {
        const majorityOnHome = homePublic >= THRESHOLDS.rlm_public;
        const majorityOnAway = awayPublic >= THRESHOLDS.rlm_public;
        const lineMovedAwayFavorable = diff > 0;
        if ((majorityOnHome && lineMovedAwayFavorable) || (majorityOnAway && !lineMovedAwayFavorable)) {
          rlmNote = `\n🚨 REVERSE LINE MOVEMENT — ${majorityOnHome ? homePublic : awayPublic}% public on ${majorityOnHome ? curr.home : curr.away} but line moved opposite`;
        }
      }
      const isSteam = absDiff >= THRESHOLDS.steam;
      alerts.push({
        title: `${isSteam ? '🚨 STEAM' : '📊'} ${sportLabel} SPREAD — ${game}`,
        body: `${prev.spread > 0 ? '+' : ''}${prev.spread} → ${curr.spread > 0 ? '+' : ''}${curr.spread} (${diff > 0 ? '+' : ''}${diff.toFixed(1)})${homePublic ? `\n📊 Public: ${curr.away} ${awayPublic}% / ${curr.home} ${homePublic}%` : ''}${rlmNote}`,
        tags: isSteam ? 'rotating_light,chart_with_upwards_trend' : 'chart_with_upwards_trend',
        priority: (isSteam || rlmNote) ? 'high' : 'default',
        type: rlmNote ? 'rlm' : isSteam ? 'steam' : 'move',
      });
    }
  }

  // Total movement
  if (prev.total != null && curr.total != null) {
    const diff = curr.total - prev.total;
    const absDiff = Math.abs(diff);
    if (absDiff >= THRESHOLDS.total) {
      const overPublic = split.total_over_pct;
      const underPublic = split.total_under_pct;
      let rlmNote = '';
      if (overPublic && underPublic) {
        const majorityOver = overPublic >= THRESHOLDS.rlm_public;
        const majorityUnder = underPublic >= THRESHOLDS.rlm_public;
        if ((majorityOver && diff < 0) || (majorityUnder && diff > 0)) {
          rlmNote = `\n🚨 SHARP TOTAL — ${majorityOver ? overPublic : underPublic}% on ${majorityOver ? 'OVER' : 'UNDER'} but total moved ${diff > 0 ? 'UP' : 'DOWN'}`;
        }
      }
      alerts.push({
        title: `${rlmNote ? '🚨 SHARP' : '📈'} ${sportLabel} TOTAL — ${game}`,
        body: `O/U: ${prev.total} → ${curr.total} (${diff > 0 ? '+' : ''}${diff.toFixed(1)})${overPublic ? `\n📊 Public: O ${overPublic}% / U ${underPublic}%` : ''}${rlmNote}`,
        tags: rlmNote ? 'rotating_light' : 'chart_with_upwards_trend',
        priority: rlmNote ? 'high' : 'default',
        type: rlmNote ? 'rlm' : 'move',
      });
    }
  }

  // ML movement
  if (prev.ml_home != null && curr.ml_home != null) {
    const diff = Math.abs(curr.ml_home - prev.ml_home);
    if (diff >= THRESHOLDS.ml) {
      const mlAwayPublic = split.ml_away_pct;
      const mlHomePublic = split.ml_home_pct;
      alerts.push({
        title: `💰 ${sportLabel} ML MOVE — ${game}`,
        body: `${curr.home} ML: ${prev.ml_home > 0 ? '+' : ''}${prev.ml_home} → ${curr.ml_home > 0 ? '+' : ''}${curr.ml_home}${mlHomePublic ? `\n📊 Public: ${curr.away} ${mlAwayPublic}% / ${curr.home} ${mlHomePublic}%` : ''}`,
        tags: 'moneybag',
        priority: diff >= 50 ? 'high' : 'default',
        type: 'move',
      });
    }
  }

  return alerts;
}

// ── MONITOR GAME LINES ──
async function monitorGameLines(env) {
  const alerts = [];
  const sportsMeta = {};
  const todayStr = new Date().toISOString().split('T')[0];

  for (const sport of GAME_SPORTS.filter(s => SPORT_TOGGLES[s.key] !== false)) {
    const games = await fetchESPNGames(sport);
    if (!games.length) continue;
    const now = new Date();
    const upcoming = games.filter(g => {
      const gt = new Date(g.commence);
      const hoursUntil = (gt - now) / 3600000;
      return hoursUntil > -3 && hoursUntil < 168;
    });
    if (!upcoming.length) continue;

    let splits = {};
    if (sport.an) {
      splits = await fetchActionNetworkSplits(sport.an, todayStr);
    }

    sportsMeta[sport.key] = { label: sport.label, gameCount: upcoming.length, hasSplits: Object.keys(splits).length > 0, ts: Date.now() };

    for (const curr of upcoming) {
      const prevRaw = await env.LINE_MONITOR_KV.get(`game:${curr.id}`);

      const openerRaw = await env.LINE_MONITOR_KV.get(`opener:${curr.id}`);
      if (!openerRaw && curr.spread != null) {
        await env.LINE_MONITOR_KV.put(`opener:${curr.id}`, JSON.stringify({ spread: curr.spread, total: curr.total, ml_home: curr.ml_home, ts: Date.now() }), { expirationTtl: 604800 });
      }

      // CLV closing line snapshot: save when game is 60-90 min away (overwrite each cycle until kickoff)
      if (curr.spread != null) {
        const gt = new Date(curr.commence);
        const minsUntil = (gt - new Date()) / 60000;
        if (minsUntil >= 0 && minsUntil <= 90) {
          await env.LINE_MONITOR_KV.put(`clclose:${curr.id}`, JSON.stringify({ spread: curr.spread, total: curr.total, ml_home: curr.ml_home, ts: Date.now() }), { expirationTtl: 86400 });
        }
      }

      if (prevRaw) {
        const prev = JSON.parse(prevRaw);
        const gameAlerts = detectGameMovement(prev, curr, sport.label, splits);
        alerts.push(...gameAlerts);
      }
      const splitKey = `${curr.away}@${curr.home}`.toLowerCase();
      const gameSplit = splits[splitKey] || null;
      await env.LINE_MONITOR_KV.put(`game:${curr.id}`, JSON.stringify({...curr, publicPct: gameSplit}), { expirationTtl: 86400 });
    }
  }

  return { alerts, sportsMeta };
}

// ── FETCH LINEMATE PROPS ──
async function fetchLinemateProps(sport, token) {
  const res = await fetchWithTimeout(sport.lmUrl, { headers: {
    'Origin': 'https://linemate.io',
    'Referer': 'https://linemate.io/',
    'linemate-client-country': 'US',
    'linemate-client-locale': 'en',
    'linemate-client-platform': 'web',
  } }, 8000);
  if (res.status === 401) throw new Error('TOKEN_EXPIRED');
  if (!res.ok) return [];
  return res.json();
}

function snapshotProp(item, sportKey) {
  const playerName = item.player?.fullName || 'Unknown';
  const team = item.team?.code || '—';
  const marketName = item.market?.name || '';
  const books = item.market?.books || {};
  let bestLine = null;
  for (const bk of Object.keys(books)) {
    const line = books[bk]?.over?.current?.value;
    if (line != null && bestLine === null) bestLine = line;
  }
  if (!bestLine) return null;
  return { id: `${sportKey}:${playerName}:${marketName}`, player: playerName, team, sport: sportKey, market: marketName, line: bestLine, ts: Date.now() };
}

function detectPropMovement(prev, curr, sportLabel) {
  const diff = Math.abs(curr.line - prev.line);
  if (diff < THRESHOLDS.prop) return null;
  const dir = curr.line > prev.line ? '📈 LINE UP' : '📉 LINE DOWN';
  return {
    title: `${sportLabel} PROP MOVE — ${curr.player}`,
    body: `${curr.market.replace(/_/g, ' ')}: ${prev.line} → ${curr.line}\n${dir} (${curr.team})`,
    tags: 'sports_medal',
    priority: diff >= 1.0 ? 'high' : 'default',
    type: 'prop',
  };
}

// ── MONITOR PROPS ──
async function monitorProps(env) {
  const alerts = [];
  const propsMeta = {};
  // Use auto-refresh Firebase token; fall back to manually stored token
  let token = await getLmAccessToken(env);
  if (!token) token = await env.LINE_MONITOR_KV.get('config:lm_token');
  if (!token) return { alerts, propsMeta, tokenMissing: true };

  for (const sport of PROP_SPORTS) {
    let items;
    try { items = await fetchLinemateProps(sport, token); }
    catch(e) {
      if (e.message === 'TOKEN_EXPIRED') {
        await env.LINE_MONITOR_KV.delete('config:lm_token');
        await sendAlert({ title: '🔑 Linemate Token Expired', body: 'Open Line Monitor dashboard and paste a fresh token to resume prop monitoring.', tags: 'key,warning', priority: 'high' });
        return { alerts, propsMeta, tokenExpired: true };
      }
      continue;
    }
    let propCount = 0;
    for (const item of items) {
      const curr = snapshotProp(item, sport.key);
      if (!curr) continue;
      propCount++;
      const prevRaw = await env.LINE_MONITOR_KV.get(`prop:${curr.id}`);
      if (prevRaw) {
        const prev = JSON.parse(prevRaw);
        const alert = detectPropMovement(prev, curr, sport.label);
        if (alert) alerts.push(alert);
      }
      await env.LINE_MONITOR_KV.put(`prop:${curr.id}`, JSON.stringify(curr), { expirationTtl: 86400 });
    }
    propsMeta[sport.key] = { label: sport.label, propCount, ts: Date.now() };
  }
  return { alerts, propsMeta };
}

// ── MONTE CARLO SIM (worker-side, mirrors game-lines.html) ──
const MC_N = 10000;
const SCORE_STATS = {
  NFL:    { off: 'pointsPerGame',   def: 'opponentPointsPerGame' },
  NCAAFB: { off: 'pointsPerGame',   def: 'opponentPointsPerGame' },
  NBA:    { off: 'avgPoints',       def: 'avgPointsAllowed' },
  WNBA:   { off: 'avgPoints',       def: 'avgPointsAllowed' },
  MLB:    { off: 'avgRuns',         def: 'avgRunsAllowed' },
  NHL:    { off: 'avgGoals',        def: 'avgGoalsAllowed' },
};

function boxMuller() {
  const u1 = Math.random(), u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function simGame(avgPtsA, avgPtsH, avgAllowedA, avgAllowedH, total, spread, sport = '') {
  const expA = (avgPtsA + avgAllowedH) / 2;
  const expH = (avgPtsH + avgAllowedA) / 2;
  // Home court/field advantage adjustment
  const hca = sport === 'NBA' ? 3.0 : sport === 'NFL' ? 2.5 : sport === 'NCAAFB' ? 3.5 : sport === 'MLB' ? 0.15 : sport === 'NHL' ? 0.15 : 0;
  const expH_adj = expH + hca;
  const isHockey = sport === 'NHL';
  // Hockey: very high variance, low scoring — needs wider distribution
  // varFactor 0.42 reflects ~1.2 goal SD on a 2.9 goal average (real NHL data)
  // NBA varFactor 0.28 (was 0.22) — wider spread reduces false 60-69% confidence reads
  const varFactor = isHockey ? 0.42 : sport === 'NBA' ? 0.28 : 0.22;
  const minSd = isHockey ? 1.1 : 3;
  const sdA = Math.max(expA * varFactor, minSd);
  const sdH = Math.max(expH_adj * varFactor, minSd);
  let overCount = 0, awaySpreadCount = 0, awayWinCount = 0;
  for (let i = 0; i < MC_N; i++) {
    const sA = Math.max(0, expA + sdA * boxMuller());
    const sH = Math.max(0, expH_adj + sdH * boxMuller());
    if (sA + sH > total) overCount++;
    if (sA > sH) awayWinCount++;
    // NHL puck line is always -1.5, treat spread as fixed -1.5 for home team
    const effectiveSpread = isHockey ? -1.5 : spread;
    if (effectiveSpread !== null && (sA - sH) + effectiveSpread > 0) awaySpreadCount++;
  }
  return {
    overPct:      Math.round(overCount / MC_N * 100),
    underPct:     Math.round((MC_N - overCount) / MC_N * 100),
    awaySpreadPct: spread !== null ? Math.round(awaySpreadCount / MC_N * 100) : null,
    homeSpreadPct: spread !== null ? Math.round((MC_N - awaySpreadCount) / MC_N * 100) : null,
    awayWinPct:   Math.round(awayWinCount / MC_N * 100),
    homeWinPct:   100 - Math.round(awayWinCount / MC_N * 100),
  };
}

async function fetchTeamStats(sportPath, teamId) {
  try {
    const res = await fetchWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/${sportPath}/teams/${teamId}`, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 5000);
    if (!res.ok) return null;
    const data = await res.json();
    const stats = {};
    for (const item of (data.team?.record?.items || [])) {
      for (const s of (item.stats || [])) {
        const v = parseFloat(s.value);
        if (!isNaN(v) && v > 0 && s.name) stats[s.name] = v;
      }
    }
    return Object.keys(stats).length ? stats : null;
  } catch(e) { return null; }
}

async function fetchTeamIds(sportPath, gameId) {
  try {
    const res = await fetchWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/${sportPath}/summary?event=${gameId}`, {}, 5000);
    if (!res.ok) return null;
    const data = await res.json();
    const comp = data.header?.competitions?.[0];
    if (!comp) return null;
    const home = comp.competitors?.find(c => c.homeAway === 'home');
    const away = comp.competitors?.find(c => c.homeAway === 'away');
    return { homeId: home?.id, awayId: away?.id };
  } catch(e) { return null; }
}

// ── AUTO SIM: fetch today's games, run sim, save predictions to KV ──
async function runAutoSim(env) {
  const today = new Date().toISOString().split('T')[0];
  const activeSports = [
    { key: 'nfl',   label: 'NFL',    espnPath: 'football/nfl' },
    { key: 'ncaaf', label: 'NCAAFB', espnPath: 'football/college-football' },
    { key: 'nba',   label: 'NBA',    espnPath: 'basketball/nba' },
    { key: 'nhl',   label: 'NHL',    espnPath: 'hockey/nhl' },
    { key: 'mlb',   label: 'MLB',    espnPath: 'baseball/mlb' },
  ];

  // Fetch Odds API key from KV — if present, use multi-book consensus lines
  const oddsApiKey = await env.LINE_MONITOR_KV.get('odds_api_key');

  const allPredictions = [];
  const log = [];

  for (const sport of activeSports) {
    // Fetch today's games from ESPN (schedule + team IDs)
    const games = await fetchESPNGames({ key: sport.key, label: sport.label, espn: sport.espnPath.replace('/', '/'), an: null });
    if (!games.length) continue;

    // Overlay Odds API consensus lines if key available (replaces ESPN single-book lines)
    let oddsLines = {};
    if (oddsApiKey) {
      oddsLines = await fetchOddsAPILines(sport.key, oddsApiKey);
    }

    const sportLabel = sport.label;
    const statNames = SCORE_STATS[sportLabel];
    if (!statNames) continue;

    for (const g of games) {
      try {
        const sportDefault = sportLabel === 'NHL' ? 3.0 : sportLabel === 'MLB' ? 4.5 : sportLabel === 'NBA' ? 112 : 22;
        const defaultTotal = sportLabel === 'NHL' ? 5.5 : sportLabel === 'MLB' ? 8.5 : 44;

        // Try to match game to Odds API consensus lines
        // Build match key from ESPN team abbrs (same format as lineMap key)
        const matchKey = `${g.away}@${g.home}`;
        const oddsGame = oddsLines[matchKey] || null;

        // Use Odds API lines if available, fall back to ESPN
        if (oddsGame) {
          if (oddsGame.spread  != null) g.spread  = oddsGame.spread;
          if (oddsGame.total   != null) g.total   = oddsGame.total;
          if (oddsGame.ml_home != null) g.ml_home = oddsGame.ml_home;
          if (oddsGame.ml_away != null) g.ml_away = oddsGame.ml_away;
          g.lineSource = `OddsAPI(${oddsGame.bookCount}books)`;
        } else {
          g.lineSource = 'ESPN';
        }

        // Get team stats via ESPN
        const ids = await fetchTeamIds(sport.espnPath, g.id);
        if (!ids?.homeId || !ids?.awayId) continue;
        const [awayStats, homeStats] = await Promise.all([
          fetchTeamStats(sport.espnPath, ids.awayId),
          fetchTeamStats(sport.espnPath, ids.homeId),
        ]);
        const awayOff = awayStats?.[statNames.off] || sportDefault;
        const awayDef = awayStats?.[statNames.def] || sportDefault;
        const homeOff = homeStats?.[statNames.off] || sportDefault;
        const homeDef = homeStats?.[statNames.def] || sportDefault;

        const sim = simGame(awayOff, homeOff, awayDef, homeDef, g.total || defaultTotal, g.spread, sportLabel);

        // Compute homeSpread (always home-perspective: negative = home fav)
        let homeFav = null;
        if (g.ml_home != null && g.ml_away != null && Math.abs(g.ml_home) <= 800 && Math.abs(g.ml_away) <= 800) {
          homeFav = g.ml_home < g.ml_away;
        } else {
          homeFav = g.spread != null && g.spread < 0;
        }
        const homeSpread = g.spread != null ? (homeFav ? -Math.abs(g.spread) : Math.abs(g.spread)) : null;

        // Spread prediction
        if (g.spread != null && sim.awaySpreadPct != null) {
          const conf = Math.max(sim.awaySpreadPct, sim.homeSpreadPct);
          allPredictions.push({
            gameId: g.id, sport: sportLabel,
            away: g.away, home: g.home,
            betType: 'spread',
            spread: g.spread, homeSpread,
            ml_home: g.ml_home, ml_away: g.ml_away,
            simAwayPct: sim.awaySpreadPct, simHomePct: sim.homeSpreadPct,
            confidence: conf,
            commence: g.commence,
            lineSource: g.lineSource || 'ESPN',
          });
        }
        // Total prediction
        if (g.total != null) {
          const conf = Math.max(sim.overPct, sim.underPct);
          allPredictions.push({
            gameId: g.id, sport: sportLabel,
            away: g.away, home: g.home,
            betType: 'total', line: g.total,
            simOverPct: sim.overPct, simUnderPct: sim.underPct,
            confidence: conf,
            commence: g.commence,
            lineSource: g.lineSource || 'ESPN',
          });
        }
        log.push(`${g.away}@${g.home}: spread=${sim.awaySpreadPct}% away, total O${sim.overPct}%`);
      } catch(e) { continue; }
    }
  }

  if (!allPredictions.length) return { saved: 0, log };

  // Save to KV (same format as /sim/save)
  const kvKey = `sim:${today}`;
  const existRaw = await env.LINE_MONITOR_KV.get(kvKey);
  const existing = existRaw ? JSON.parse(existRaw) : { date: today, predictions: [] };
  const seen = new Set(existing.predictions.map(p => p.gameId + ':' + p.betType));
  let added = 0;
  for (const p of allPredictions) {
    const k = p.gameId + ':' + p.betType;
    if (!seen.has(k)) {
      existing.predictions.push({ ...p, savedAt: Date.now(), result: null });
      seen.add(k);
      added++;
    }
  }
  existing.updatedAt = Date.now();
  await env.LINE_MONITOR_KV.put(kvKey, JSON.stringify(existing), { expirationTtl: 1209600 });

  // Build ntfy morning picks digest (63-69% bucket — raised from 60 to cut marginal plays)
  const picks6069 = allPredictions.filter(p => p.confidence >= 63 && p.confidence <= 69);
  const picks70plus = allPredictions.filter(p => p.confidence >= 70);

  if (picks6069.length || picks70plus.length) {
    const SPORT_EMOJI = { NFL: '🏈', NBA: '🏀', NHL: '🏒', NCAAFB: '🏈', WNBA: '🏀', MLB: '⚾' };
    const formatPick = p => {
      const side = p.betType === 'spread'
        ? (p.simAwayPct > 50 ? `${p.away} ATS` : `${p.home} ATS`)
        : (p.simOverPct > 50 ? `OVER ${p.line}` : `UNDER ${p.line}`);
      return `${p.away}@${p.home} → ${side} ${p.confidence}%`;
    };

    const totalPlays = picks6069.length + picks70plus.length;

    // Send one alert per bucket per sport to stay under 1024-char Pushover limit
    const sendBucket = async (preds, bucketLabel, bucketEmoji) => {
      if (!preds.length) return;
      const bySport = {};
      for (const p of preds) {
        if (!bySport[p.sport]) bySport[p.sport] = [];
        bySport[p.sport].push(p);
      }
      for (const [sport, plays] of Object.entries(bySport)) {
        const em = SPORT_EMOJI[sport] || '🎯';
        const lines = plays.map(formatPick);
        await sendAlert({
          title: `${bucketEmoji} ${today} ${sport} ${bucketLabel} (${plays.length})`,
          body: lines.join('\n'),
          priority: 'default',
        });
      }
    };

    // Send summary header first
    await sendAlert({
      title: `🎲 Today's Sim Picks — ${totalPlays} plays`,
      body: [
        picks70plus.length ? `🔥 70%+ CONF: ${picks70plus.length} plays` : '',
        picks6069.length  ? `🎯 60-69% CONF: ${picks6069.length} plays` : '',
      ].filter(Boolean).join('\n'),
      priority: 'default',
    });

    // Then one message per sport per bucket
    await sendBucket(picks70plus, '70%+ CONF', '🔥');
    await sendBucket(picks6069,  '60-69% CONF', '🎯');
  }

  return { saved: added, total: existing.predictions.length, log };
}

// ── AUTO PROPS: fetch today's NBA props, compute hit rate + edge, send top plays ──
// ── Per-sport prop configs ──
const SPORT_PROP_CONFIG = {
  NBA: {
    oddsKey: 'basketball_nba',
    markets: 'player_points,player_rebounds,player_assists,player_threes,player_blocks,player_steals,player_points_rebounds_assists,player_points_rebounds,player_points_assists',
    marketMap: {
      player_points:'points', player_rebounds:'rebounds', player_assists:'assists',
      player_threes:'threes', player_blocks:'blocks', player_steals:'steals',
      player_points_rebounds_assists:'pra', player_points_rebounds:'pr', player_points_assists:'pa',
    },
  },
  NHL: {
    oddsKey: 'icehockey_nhl',
    markets: 'player_points,player_goals,player_assists,player_shots_on_goal,player_blocked_shots',
    marketMap: {
      player_points:'points', player_goals:'goals', player_assists:'assists',
      player_shots_on_goal:'shotsOnGoal', player_blocked_shots:'blockedShots',
    },
  },
  MLB: {
    oddsKey: 'baseball_mlb',
    markets: 'batter_hits,batter_total_bases,batter_home_runs,batter_rbis,batter_runs_scored,pitcher_strikeouts,pitcher_outs,pitcher_hits_allowed',
    marketMap: {
      batter_hits:'hits', batter_total_bases:'totalBases', batter_home_runs:'homeRuns',
      batter_rbis:'rbi', batter_runs_scored:'runs',
      pitcher_strikeouts:'strikeOuts', pitcher_outs:'outs', pitcher_hits_allowed:'hits',
    },
  },
  NCAAFB: {
    oddsKey: 'americanfootball_ncaaf',
    markets: 'player_pass_yds,player_rush_yds,player_reception_yds,player_receptions,player_pass_tds,player_rush_reception_yds',
    marketMap: {
      player_pass_yds:'passYds', player_rush_yds:'rushYds', player_reception_yds:'recYds',
      player_receptions:'receptions', player_pass_tds:'passTds', player_rush_reception_yds:'rushRecYds',
    },
  },
};

// Legacy NBA-only references kept for compat
const PROP_MARKET_MAP = SPORT_PROP_CONFIG.NBA.marketMap;
const PROP_STAT_COL = {
  points: 'PTS', rebounds: 'REB', assists: 'AST', threes: 'FG3M',
  blocks: 'BLK', steals: 'STL',
};

// ── NBA via balldontlie (player ID lookup, free) + pbpstats (game log, free+no auth) ──
// balldontlie /players?search=<name> → NBA player ID (same ID system as pbpstats)
// pbpstats get-game-logs/nba?EntityId=<id> → per-game box score stats
// Player ID cached in KV per player name.

const _nbaStatCache = {}; // name → games[], within one invocation
const _nbaIdCache = {};   // name → playerId, within one invocation

async function fetchNBAPlayerId(playerName, env) {
  const key = playerName.toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (_nbaIdCache[key]) return _nbaIdCache[key];

  // Check KV cache (30-day TTL — player IDs don't change)
  const kvKey = `cache:nba_pid:${key.replace(/ /g, '_')}`;
  try {
    const cached = await env.LINE_MONITOR_KV.get(kvKey);
    if (cached) { _nbaIdCache[key] = cached; return cached; }
  } catch(e) {}

  // Fetch from balldontlie (free tier supports /players search)
  const bdlKey = await env.LINE_MONITOR_KV.get('config:bdl_key');
  if (!bdlKey) return null;
  try {
    const lastName = key.split(' ').pop();
    const url = `https://api.balldontlie.io/v1/players?search=${encodeURIComponent(lastName)}&per_page=10`;
    const res = await fetchWithTimeout(url, { headers: { Authorization: bdlKey } }, 8000);
    if (!res.ok) return null;
    const data = await res.json();
    const players = data?.data || [];
    // Find best name match
    let match = players.find(p => {
      const full = `${p.first_name} ${p.last_name}`.toLowerCase().replace(/[^a-z ]/g, '').trim();
      return full === key;
    });
    if (!match) match = players.find(p => p.last_name?.toLowerCase() === lastName);
    if (!match && players.length === 1) match = players[0];
    if (!match) return null;
    const id = String(match.id);
    _nbaIdCache[key] = id;
    await env.LINE_MONITOR_KV.put(kvKey, id, { expirationTtl: 86400 * 30 });
    return id;
  } catch(e) { return null; }
}

async function fetchNBAPlayerGameLog(playerName, env) {
  const key = playerName.toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (_nbaStatCache[key]) return _nbaStatCache[key];

  const playerId = await fetchNBAPlayerId(playerName, env);
  if (!playerId) return null;

  try {
    const season = '2026-27';
    const url = `https://api.pbpstats.com/get-game-logs/nba?Season=${encodeURIComponent(season)}&SeasonType=Regular%20Season&EntityId=${playerId}&EntityType=Player`;
    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) return null;
    const data = await res.json();
    const rows = data?.multi_row_table_data || [];
    if (!rows.length) return null;
    const games = rows.map(r => ({
      pts: r.Pts || r.pts || 0,
      reb: r.Reb || r.reb || 0,
      ast: r.Ast || r.ast || 0,
      fg3m: r.Fg3m || r.ThreePm || r.fg3m || 0,
      blk: r.Blk || r.blk || 0,
      stl: r.Stl || r.stl || 0,
    }));
    if (games.length) _nbaStatCache[key] = games;
    return games.length ? games : null;
  } catch(e) { return null; }
}

async function fetchNBARosterMap(env) { return {}; }
function lookupNBAPlayerId(rosterMap, playerName) { return playerName; }

function getNBAStatVals(games, propKey) {
  const statMap = {
    points: g => g.pts || 0,
    rebounds: g => g.reb || 0,
    assists: g => g.ast || 0,
    threes: g => g.fg3m || 0,
    blocks: g => g.blk || 0,
    steals: g => g.stl || 0,
    pra: g => (g.pts || 0) + (g.reb || 0) + (g.ast || 0),
    pr: g => (g.pts || 0) + (g.reb || 0),
    pa: g => (g.pts || 0) + (g.ast || 0),
  };
  const fn = statMap[propKey];
  if (!fn || !games) return null;
  return games.map(fn);
}

function calcHitRate(vals, line, direction, nGames = 20) {
  if (!vals || vals.length < 5) return null;
  const use = vals.slice(0, nGames);
  const hits = use.filter(v => direction === 'OVER' ? v > line : v < line).length;
  const games = use.length;
  const rate = Math.round(hits / games * 100);
  const avg = use.reduce((a, b) => a + b, 0) / games;
  const edge = direction === 'OVER' ? avg - line : line - avg;
  let streak = 0;
  for (const v of use) {
    if (direction === 'OVER' ? v > line : v < line) streak++;
    else break;
  }
  return { rate, hits, games, avg: Math.round(avg * 10) / 10, edge: Math.round(edge * 10) / 10, streak };
}

// ── NHL stat fetcher via api.nhle.com ──
async function fetchNHLPlayerLog(playerName) {
  try {
    // Search NHL roster for player ID
    const rosterUrl = 'https://api.nhle.com/stats/rest/en/skater/summary?isAggregate=false&isGame=false&sort=%5B%7B%22property%22%3A%22points%22%2C%22direction%22%3A%22DESC%22%7D%5D&start=0&limit=1000&cayenneExp=seasonId%3D20262027%20and%20gameTypeId%3D2';
    const res = await fetchWithTimeout(rosterUrl, {}, 10000);
    if (!res.ok) return null;
    const data = await res.json();
    const nameLower = playerName.toLowerCase();
    const player = (data.data || []).find(p => (p.skaterFullName || '').toLowerCase() === nameLower);
    if (!player) return null;
    // Fetch game log
    const logUrl = `https://api.nhle.com/stats/rest/en/skater/summary?isAggregate=false&isGame=true&sort=%5B%7B%22property%22%3A%22gameDate%22%2C%22direction%22%3A%22DESC%22%7D%5D&start=0&limit=20&cayenneExp=seasonId%3D20262027%20and%20gameTypeId%3D2%20and%20playerId%3D${player.playerId}`;
    const logRes = await fetchWithTimeout(logUrl, {}, 8000);
    if (!logRes.ok) return null;
    const logData = await logRes.json();
    return { rows: logData.data || [], playerId: player.playerId };
  } catch(e) { return null; }
}

function getNHLStatVals(rows, propKey) {
  const colMap = {
    points: r => (r.goals || 0) + (r.assists || 0),
    goals: r => r.goals || 0,
    assists: r => r.assists || 0,
    shotsOnGoal: r => r.shots || 0,
    blockedShots: r => r.blockedShots || 0,
  };
  const fn = colMap[propKey];
  if (!fn) return null;
  return rows.map(fn);
}

// ── MLB stat fetcher via statsapi.mlb.com ──
async function fetchMLBPlayerLog(playerName) {
  try {
    // Search for player by name
    const searchUrl = `https://statsapi.mlb.com/api/v1/people/search?names=${encodeURIComponent(playerName)}&sportIds=1`;
    const res = await fetchWithTimeout(searchUrl, {}, 8000);
    if (!res.ok) return null;
    const data = await res.json();
    const people = data.people || [];
    if (!people.length) return null;
    const playerId = people[0].id;
    const isPitcher = (people[0].primaryPosition?.code || '') === '1';
    const group = isPitcher ? 'pitching' : 'hitting';
    const logUrl = `https://statsapi.mlb.com/api/v1/people/${playerId}/stats?stats=gameLog&group=${group}&season=2026&gameType=R`;
    const logRes = await fetchWithTimeout(logUrl, {}, 8000);
    if (!logRes.ok) return null;
    const logData = await logRes.json();
    const splits = logData.stats?.[0]?.splits || [];
    return { splits, isPitcher };
  } catch(e) { return null; }
}

function getMLBStatVals(splits, propKey) {
  const colMap = {
    hits: s => parseInt(s.stat?.hits || 0),
    totalBases: s => parseInt(s.stat?.totalBases || 0),
    homeRuns: s => parseInt(s.stat?.homeRuns || 0),
    rbi: s => parseInt(s.stat?.rbi || 0),
    runs: s => parseInt(s.stat?.runs || 0),
    strikeOuts: s => parseInt(s.stat?.strikeOuts || 0),
    outs: s => (parseInt(s.stat?.inningsPitched || 0) * 3),
    // pitcher hits allowed uses same key but different split
  };
  const fn = colMap[propKey];
  if (!fn) return null;
  return splits.map(fn);
}

// ── NCAAFB stat fetcher via collegefootballdata.com ──
// /games/players?year=2026&week=<w>&seasonType=regular&category=<cat> → box scores by week
// We fetch the last 8 weeks of games for the player's team, collect their lines.
const _cfbdStatCache = {}; // name → games[], within one invocation

async function fetchCFBDPlayerGameLog(playerName, env) {
  const key = playerName.toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (_cfbdStatCache[key]) return _cfbdStatCache[key];

  const cfbdKey = await env.LINE_MONITOR_KV.get('config:cfbd_key');
  if (!cfbdKey) return null;

  const headers = { Authorization: `Bearer ${cfbdKey}` };
  const year = 2026;

  try {
    // Fetch season stats to find team + confirm player exists
    const searchUrl = `https://api.collegefootballdata.com/stats/player/season?year=${year}&seasonType=regular`;
    const searchRes = await fetchWithTimeout(searchUrl, { headers }, 10000);
    if (!searchRes.ok) return null;
    const allStats = await searchRes.json();

    // Find this player (case-insensitive)
    const playerStats = allStats.filter(s => s.player && s.player.toLowerCase() === key);
    if (!playerStats.length) return null;
    const team = playerStats[0].team;

    // Fetch per-game stats for all categories for this team
    const categories = ['passing', 'rushing', 'receiving'];
    const gamesByWeek = {};

    for (const cat of categories) {
      // Fetch weeks 1-15
      for (let week = 1; week <= 15; week++) {
        const url = `https://api.collegefootballdata.com/games/players?year=${year}&week=${week}&seasonType=regular&team=${encodeURIComponent(team)}&category=${cat}`;
        try {
          const res = await fetchWithTimeout(url, { headers }, 8000);
          if (!res.ok) continue;
          const games = await res.json();
          for (const game of games) {
            const wk = game.week || week;
            if (!gamesByWeek[wk]) gamesByWeek[wk] = {};
            for (const teamData of (game.teams || [])) {
              for (const p of (teamData.categories || [])) {
                for (const type of (p.types || [])) {
                  for (const athlete of (type.athletes || [])) {
                    if (athlete.name && athlete.name.toLowerCase() === key) {
                      if (!gamesByWeek[wk][type.name]) gamesByWeek[wk][type.name] = {};
                      gamesByWeek[wk][type.name] = parseFloat(athlete.stat) || 0;
                    }
                  }
                }
              }
            }
          }
        } catch(e) { continue; }
        await new Promise(r => setTimeout(r, 80));
      }
    }

    const games = Object.values(gamesByWeek).map(g => ({
      passYds: g['YDS'] || g['passYds'] || 0,   // passing yards
      rushYds: g['YDS'] || g['rushYds'] || 0,    // rushing yards (same col, different category)
      recYds:  g['YDS'] || g['recYds'] || 0,     // receiving yards
      receptions: g['REC'] || g['receptions'] || 0,
      passTds: g['TD'] || g['passTds'] || 0,
      rushRecYds: (g['rushYds'] || 0) + (g['recYds'] || 0),
    }));

    if (games.length) _cfbdStatCache[key] = games;
    return games.length ? games : null;
  } catch(e) { return null; }
}

async function fetchCFBDPlayerGameLogV2(playerName, env) {
  // Better approach: use /games/players filtered by team, parse athlete stats directly
  const key = playerName.toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (_cfbdStatCache[key]) return _cfbdStatCache[key];

  const cfbdKey = await env.LINE_MONITOR_KV.get('config:cfbd_key');
  if (!cfbdKey) return null;

  const headers = { Authorization: `Bearer ${cfbdKey}` };
  const year = 2026;

  try {
    // Use player search to find team
    const pUrl = `https://api.collegefootballdata.com/player/search?searchTerm=${encodeURIComponent(playerName)}&year=${year}`;
    const pRes = await fetchWithTimeout(pUrl, { headers }, 8000);
    if (!pRes.ok) return null;
    const players = await pRes.json();
    if (!players.length) return null;

    const nameLower = key;
    const match = players.find(p => p.name && p.name.toLowerCase() === nameLower) || players[0];
    const team = match.team;
    const playerId = match.id;

    // Fetch per-game stats by category
    const statsByWeek = {};
    const categories = ['passing', 'rushing', 'receiving'];

    for (const cat of categories) {
      for (let week = 1; week <= 15; week++) {
        try {
          const url = `https://api.collegefootballdata.com/games/players?year=${year}&week=${week}&seasonType=regular&team=${encodeURIComponent(team)}&category=${cat}`;
          const res = await fetchWithTimeout(url, { headers }, 8000);
          if (!res.ok) continue;
          const data = await res.json();

          for (const game of data) {
            const wk = String(game.week || week);
            if (!statsByWeek[wk]) statsByWeek[wk] = { week: wk };
            for (const teamData of (game.teams || [])) {
              for (const catData of (teamData.categories || [])) {
                for (const typeData of (catData.types || [])) {
                  for (const athlete of (typeData.athletes || [])) {
                    if (athlete.name && athlete.name.toLowerCase() === nameLower) {
                      const statName = `${cat}_${typeData.name}`;
                      statsByWeek[wk][statName] = parseFloat(athlete.stat) || 0;
                    }
                  }
                }
              }
            }
          }
        } catch(e) { continue; }
        await new Promise(r => setTimeout(r, 60));
      }
    }

    const games = Object.values(statsByWeek).map(g => ({
      passYds:    g['passing_YDS'] || 0,
      rushYds:    g['rushing_YDS'] || 0,
      recYds:     g['receiving_YDS'] || 0,
      receptions: g['receiving_REC'] || 0,
      passTds:    g['passing_TD'] || 0,
      rushRecYds: (g['rushing_YDS'] || 0) + (g['receiving_YDS'] || 0),
    }));

    if (games.length) _cfbdStatCache[key] = games;
    return games.length ? games : null;
  } catch(e) { return null; }
}

function getCFBDStatVals(games, propKey) {
  const colMap = {
    passYds:    g => g.passYds || 0,
    rushYds:    g => g.rushYds || 0,
    recYds:     g => g.recYds || 0,
    receptions: g => g.receptions || 0,
    passTds:    g => g.passTds || 0,
    rushRecYds: g => g.rushRecYds || 0,
  };
  const fn = colMap[propKey];
  if (!fn) return null;
  return games.map(fn);
}

// ── GET LINEMATE ACCESS TOKEN (auto-refresh via Firebase) ──
async function getLmAccessToken(env) {
  const refreshToken = await env.LINE_MONITOR_KV.get('linemate:refreshToken');
  if (!refreshToken) return null;
  try {
    const r = await fetchWithTimeout(
      'https://securetoken.googleapis.com/v1/token?key=AIzaSyB2FTPvlAWRSI71W7GlE5KzKmCpNoSnV-c',
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': 'https://linemate.io/' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}` },
      8000
    );
    const d = await r.json();
    if (!d.id_token) return null;
    // Store rotated refresh token
    if (d.refresh_token) await env.LINE_MONITOR_KV.put('linemate:refreshToken', d.refresh_token);
    return d.id_token;
  } catch(e) { return null; }
}

// Linemate market name → propKey mapping (matches stat fetch functions)
const LM_MARKET_MAP = {
  // NBA
  'Points':                    { sport: 'NBA',    propKey: 'points' },
  'Rebounds':                  { sport: 'NBA',    propKey: 'rebounds' },
  'Assists':                   { sport: 'NBA',    propKey: 'assists' },
  'Threes':                    { sport: 'NBA',    propKey: 'threes' },
  '3-Pointers Made':           { sport: 'NBA',    propKey: 'threes' },
  'Blocks':                    { sport: 'NBA',    propKey: 'blocks' },
  'Steals':                    { sport: 'NBA',    propKey: 'steals' },
  'Pts+Reb+Ast':               { sport: 'NBA',    propKey: 'pra' },
  'Pts+Reb':                   { sport: 'NBA',    propKey: 'pr' },
  'Pts+Ast':                   { sport: 'NBA',    propKey: 'pa' },
  // NHL
  'Points':                    { sport: 'NHL',    propKey: 'points' },
  'Goals':                     { sport: 'NHL',    propKey: 'goals' },
  'Assists':                   { sport: 'NHL',    propKey: 'assists' },
  'Shots on Goal':             { sport: 'NHL',    propKey: 'shotsOnGoal' },
  'Shots On Goal':             { sport: 'NHL',    propKey: 'shotsOnGoal' },
  'Blocked Shots':             { sport: 'NHL',    propKey: 'blockedShots' },
  // MLB
  'Hits':                      { sport: 'MLB',    propKey: 'hits' },
  'Total Bases':               { sport: 'MLB',    propKey: 'totalBases' },
  'Home Runs':                 { sport: 'MLB',    propKey: 'homeRuns' },
  'RBIs':                      { sport: 'MLB',    propKey: 'rbi' },
  'Runs Scored':               { sport: 'MLB',    propKey: 'runs' },
  'Strikeouts':                { sport: 'MLB',    propKey: 'strikeOuts' },
};

// ── MYSPARIEDGE +EV OPTIMIZER ──
async function fetchMSEPlays(env) {
  try {
    const cookie = await env.LINE_MONITOR_KV.get('mse_cookie');
    if (!cookie) return [];

    // Full market list — TD props excluded (ATD/first TD/rush-rec TDs removed)
    const markets = [
      'player_field_goals',
      'player_pass_interceptions','player_passing_points','player_pass_longest_completion',
      'player_pass_reception','player_pass_rush_yds','player_pass_attempts',
      'player_completions','player_pass_tds','player_pass_yds',
      'player_reception_yds','player_rush_reception_yds','player_receptions',
      'player_rush_attempts','player_rush_yds',
      'player_points','player_assists','player_rebounds','player_threes',
      'player_blocks','player_steals','player_pts_rebs_asts',
      'player_shots_on_goal','player_goals','player_power_play_points',
    ].join(',');

    const bookmakers = 'draftkings,fanduel,pinnacle,betmgm,novig,fliff,courtside,rebet,prophetx,underdog,prizepicks,pick6,espnbet,betonlineag,betrivers,caesars';

    const url = `https://api.myspariedge.com/api/v1/odds/positive-ev?bookmakers=${bookmakers}&markets=${markets}&limit=50`;

    const res = await fetchWithTimeout(url, {
      headers: {
        'Cookie': cookie,
        'Origin': 'https://www.myspariedge.com',
        'Referer': 'https://www.myspariedge.com/',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      }
    }, 10000);

    if (!res.ok) {
      console.error(`MSE API ${res.status}`);
      return [];
    }

    const data = await res.json();
    const plays = [];

    for (const play of (data.plays || [])) {
      const playerName = play.player?.name || play.display?.name || 'Unknown';
      const marketName = play.market?.name || play.market?.key || '';
      const rawLabel = play.label || '';
      // label may be "Over 3.5" or just "Over"; point may be separate
      const point = play.point ?? play.line ?? play.handicap ?? play.value ?? null;
      // Build label: if point not already in label string, append it
      const label = (point != null && !String(rawLabel).includes(String(point)))
        ? `${rawLabel} ${point}` : rawLabel;
      const sportKey = play.event?.sport_key || '';
      const eventTitle = play.event?.sport_title || '';

      // Best book = primary_odd
      const bestBook = play.primary_odd?.bookmaker_name || '';
      const bestPriceDecimal = play.primary_odd?.price_decimal || null;
      const bestPriceAmerican = bestPriceDecimal
        ? (bestPriceDecimal >= 2
            ? Math.round((bestPriceDecimal - 1) * 100)
            : Math.round(-100 / (bestPriceDecimal - 1)))
        : null;

      // Fair odds
      const fairProb = play.fair_odds?.fair_probability || null;
      const fairAmerican = play.fair_odds?.fair_odds_american || null;

      // EV% = best price EV vs fair — find it from bookmaker_odds for best book
      const bestBookOdds = (play.bookmaker_odds || []).find(b => b.bookmaker_key === play.primary_odd?.bookmaker_key);
      const evPct = bestBookOdds?.ev_percentage != null
        ? Math.round(bestBookOdds.ev_percentage * 100)
        : (fairProb && bestPriceDecimal ? Math.round((bestPriceDecimal * fairProb - 1) * 100) : null);

      if (evPct == null || evPct < 5) continue; // only 5%+ EV plays

      plays.push({
        player: playerName,
        market: marketName,
        label,
        sport: eventTitle || sportKey,
        bestBook,
        bestOdds: bestPriceAmerican,
        fairOdds: fairAmerican != null ? Math.round(fairAmerican) : null,
        fairProb: fairProb != null ? Math.round(fairProb * 100) : null,
        evPct,
      });
    }

    // Sort by EV% descending
    plays.sort((a, b) => b.evPct - a.evPct);
    console.log(`MSE: ${plays.length} +EV plays found`);
    return plays;
  } catch(e) {
    console.error('MSE fetch error:', e.message);
    return [];
  }
}

async function runAutoProps(env) {
  const etOffset = -4;
  const etNow = new Date(Date.now() + etOffset * 3600000);
  const todayET = etNow.toISOString().split('T')[0];

  const MIN_RATE = 60;
  const MIN_EDGE = 1.0;
  const MIN_GAMES = 8;
  const edgePlays = [];

  // Get Linemate access token
  const lmToken = await getLmAccessToken(env);
  if (!lmToken) return { skipped: true, reason: 'no linemate token — store refresh token first' };

  const dayOfWeekET = etNow.getDay(); // 0=Sun, 1=Mon ... 6=Sat

  // ── Scan each Linemate sport ──
  for (const sport of PROP_SPORTS) {
    const sportLabel = sport.label; // 'NBA', 'NHL', 'MLB', 'WNBA'

    // Skip NFL on Sundays — by 6pm ET most games are over, alert is useless
    if (sportLabel === 'NFL' && dayOfWeekET === 0) continue;

    // Fetch prop lines from Linemate
    let items = [];
    try {
      const res = await fetchWithTimeout(sport.lmUrl, {
        headers: {
          'Authorization': `Bearer ${lmToken}`,
          'Origin': 'https://linemate.io',
          'Referer': 'https://linemate.io/',
          'linemate-client-country': 'US',
          'linemate-client-locale': 'en',
          'linemate-client-platform': 'web',
        }
      }, 10000);
      if (res.status === 401) {
        await sendAlert({ title: '🔑 Linemate Token Expired', body: 'Refresh token may have expired. Check /linemate/token endpoint.', tags: 'key,warning', priority: 'high' });
        return { skipped: true, reason: 'linemate 401' };
      }
      if (!res.ok) continue;
      items = await res.json();
    } catch(e) { continue; }

    if (!items.length) continue;

    // Build propMap from Linemate items
    const propMap = {};
    for (const item of items) {
      const playerName = item.player?.fullName;
      if (!playerName) continue;
      const marketName = item.market?.name || '';
      const books = item.market?.books || {};
      let line = null;
      for (const bk of Object.keys(books)) {
        const v = books[bk]?.over?.current?.value;
        if (v != null) { line = parseFloat(v); break; }
      }
      if (!line) continue;

      // Map market name to propKey — check sport-specific first
      let propKey = null;
      // Try exact match for this sport
      for (const [mName, mapping] of Object.entries(LM_MARKET_MAP)) {
        if (mName === marketName && mapping.sport === sportLabel) { propKey = mapping.propKey; break; }
      }
      // Fallback: any match by name
      if (!propKey && LM_MARKET_MAP[marketName]) propKey = LM_MARKET_MAP[marketName].propKey;
      if (!propKey) continue;

      const mapKey = playerName + '|' + propKey;
      if (!propMap[mapKey]) propMap[mapKey] = {
        player: playerName, propKey, line,
        sport: sportLabel,
        team: item.team?.code || '',
      };
    }

    const propEntries = Object.values(propMap);
    if (!propEntries.length) continue;

    // Fetch game logs and compute hit rates
    const BATCH = sportLabel === 'NBA' ? 5 : 3;

    for (let i = 0; i < propEntries.length; i += BATCH) {
      const batch = propEntries.slice(i, i + BATCH);
      await Promise.all(batch.map(async pm => {
        try {
          let vals = null;

          if (pm.sport === 'NBA') {
            const games = await fetchNBAPlayerGameLog(pm.player, env);
            if (!games || games.length === 0) return;
            vals = getNBAStatVals(games, pm.propKey);
            if (!vals) return;

          } else if (pm.sport === 'NHL') {
            const logData = await fetchNHLPlayerLog(pm.player);
            if (!logData) return;
            vals = getNHLStatVals(logData.rows, pm.propKey);

          } else if (pm.sport === 'MLB') {
            const logData = await fetchMLBPlayerLog(pm.player);
            if (!logData) return;
            vals = getMLBStatVals(logData.splits, pm.propKey);
          }

          if (!vals || vals.length < MIN_GAMES) return;

          for (const direction of ['OVER', 'UNDER']) {
            const stats = calcHitRate(vals, pm.line, direction, 20);
            // NBA threshold raised to 65% — 60-69% bucket hitting only 35% in calibration data
            const sportMinRate = pm.sport === 'NBA' ? 65 : MIN_RATE;
            if (!stats || stats.rate < sportMinRate || stats.edge < MIN_EDGE || stats.games < MIN_GAMES) continue;
            edgePlays.push({
              player: pm.player, sport: pm.sport,
              prop: `${pm.propKey} ${direction === 'OVER' ? 'O' : 'U'}${pm.line}`,
              direction, line: pm.line, rate: stats.rate,
              avg: stats.avg, edge: stats.edge,
              games: stats.games, streak: stats.streak,
              odds: -110,
              team: pm.team,
            });
          }
        } catch(e) { /* skip */ }
      }));
      await new Promise(r => setTimeout(r, 100));
    }
  } // end sport loop

  // Fetch MSE plays early so we can send alert even if edgePlays is empty
  const msePlaysRaw = await fetchMSEPlays(env);
  // Filter out longshot TD props — keep plays with reasonable odds and fair probability
  const msePlays = msePlaysRaw.filter(p =>
    (p.bestOdds == null || p.bestOdds <= 500) &&
    (p.fairProb == null || p.fairProb >= 10)
  );
  const DFS_BOOKS = ['underdog', 'prizepicks', 'betr', 'pick6'];
  const dfsPlays = msePlays.filter(p => DFS_BOOKS.includes((p.bestBook || '').toLowerCase()));

  if (!edgePlays.length && !msePlays.length) return { plays: 0, reason: `no plays cleared ${MIN_RATE}%+ rate + ${MIN_EDGE}+ edge` };

  // Sort by rate desc, then edge desc
  edgePlays.sort((a, b) => b.rate - a.rate || b.edge - a.edge);

  const SPORT_EMOJI = { NBA: '🏀', NHL: '🏒', MLB: '⚾', NCAAFB: '🏈', NFL: '🏈' };
  const highPriority = (edgePlays.length + msePlays.length) >= 5 ? 'high' : 'default';

  // ── Alert 1: Linemate edges ──
  if (edgePlays.length) {
    const byGroup = {};
    for (const p of edgePlays) {
      if (!byGroup[p.sport]) byGroup[p.sport] = [];
      byGroup[p.sport].push(p);
    }
    const msgLines = [`${edgePlays.length} plays cleared ${MIN_RATE}%+ / ${MIN_EDGE}+ edge`];
    for (const [sport, plays] of Object.entries(byGroup)) {
      const emoji = SPORT_EMOJI[sport] || '🎯';
      msgLines.push(`${emoji} ${sport} (${plays.length})`);
      for (const p of plays) {
        const t = p.gameTime ? new Date(p.gameTime).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : '';
        const streakNote = p.streak >= 3 ? ` 🔥${p.streak}` : '';
        msgLines.push(`${p.player} — ${p.prop}`);
        msgLines.push(`  ${p.rate}% (avg ${p.avg}, +${p.edge} edge)${streakNote} ${t}`);
      }
    }
    await sendAlert({
      title: `🎯 Linemate Edges (${edgePlays.length}) — ${todayET}`,
      body: msgLines.join('\n'),
      priority: highPriority,
    });
  }

  // ── Alert 2: MSE +EV plays — one message per sport ──
  if (msePlays.length) {
    const mseByGroup = {};
    for (const p of msePlays) {
      const s = p.sport || 'Other';
      if (!mseByGroup[s]) mseByGroup[s] = [];
      mseByGroup[s].push(p);
    }
    // Summary header
    await sendAlert({
      title: `💹 MSE +EV (${msePlays.length}) — ${todayET}`,
      body: Object.entries(mseByGroup).map(([s, ps]) => `${SPORT_EMOJI[s] || '🎯'} ${s}: ${ps.length}`).join('\n'),
      priority: highPriority,
    });
    // One message per sport
    for (const [sport, plays] of Object.entries(mseByGroup)) {
      const emoji = SPORT_EMOJI[sport] || '🎯';
      const msgLines = [];
      for (const p of plays) {
        const oddsStr = p.bestOdds != null ? (p.bestOdds > 0 ? `+${p.bestOdds}` : `${p.bestOdds}`) : '';
        const fairStr = p.fairOdds != null ? (p.fairOdds > 0 ? `+${p.fairOdds}` : `${p.fairOdds}`) : '';
        const chanceStr = p.fairProb != null ? ` ${p.fairProb}%` : '';
        msgLines.push(`${p.player} — ${p.market} ${p.label}`);
        msgLines.push(`  ${p.evPct}% EV · ${p.bestBook} ${oddsStr} · Fair ${fairStr}${chanceStr}`);
      }
      await sendAlert({
        title: `💹 MSE +EV ${emoji} ${sport} (${plays.length}) — ${todayET}`,
        body: msgLines.join('\n'),
        priority: highPriority,
      });
    }
  }

  // ── Alert 3: DFS picks ──
  if (dfsPlays.length) {
    const dfsByBook = {};
    for (const p of dfsPlays) {
      const book = p.bestBook || 'Other';
      if (!dfsByBook[book]) dfsByBook[book] = [];
      dfsByBook[book].push(p);
    }
    const msgLines = [];
    for (const [book, plays] of Object.entries(dfsByBook)) {
      const bookEmoji = { prizepicks: '🟣', underdog: '🐶', betr: '🔵', pick6: '6️⃣' }[book.toLowerCase()] || '🎯';
      msgLines.push(`${bookEmoji} ${book}`);
      for (const p of plays) {
        const oddsStr = p.bestOdds != null ? (p.bestOdds > 0 ? `+${p.bestOdds}` : `${p.bestOdds}`) : '';
        const chanceStr = p.fairProb != null ? ` ${p.fairProb}%` : '';
        msgLines.push(`${p.player} — ${p.market} ${p.label}${chanceStr}`);
        msgLines.push(`  ${p.evPct}% EV · ${oddsStr}`);
      }
    }
    await sendAlert({
      title: `🏆 DFS Picks (${dfsPlays.length}) — ${todayET}`,
      body: msgLines.join('\n'),
      priority: highPriority,
    });
  }

  return { plays: edgePlays.length, msePlays: msePlays.length, dfsPlays: dfsPlays.length, topPlay: edgePlays[0]?.player };
}

// ── AUTO GRADE: grade yesterday's predictions and send ntfy results digest ──
async function runAutoGrade(env) {
  const now = new Date();
  // Grade yesterday's date (cron runs at midnight, grade the day just finished)
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const today = now.toISOString().split('T')[0];

  const results = [];
  for (const dateStr of [yesterday, today]) {
    const kvKey = `sim:${dateStr}`;
    const raw = await env.LINE_MONITOR_KV.get(kvKey);
    if (!raw) continue;
    const data = JSON.parse(raw);

    let graded = 0;
    const updated = await Promise.all(data.predictions.map(async p => {
      if (p.result !== null && p.result !== undefined) return p;
      try {
        const sportPath = { nfl:'football/nfl', ncaafb:'football/college-football', ncaaf:'football/college-football', nba:'basketball/nba', wnba:'basketball/wnba', mlb:'baseball/mlb', nhl:'hockey/nhl' }[(p.sport||'').toLowerCase()] || 'football/nfl';
        const res = await fetchWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/${sportPath}/summary?event=${p.gameId}`, {}, 5000);
        if (!res.ok) return p;
        const d = await res.json();
        const status = d.header?.competitions?.[0]?.status?.type?.name || '';
        if (!status.toLowerCase().includes('final')) return p;
        const comp = d.header?.competitions?.[0];
        const home = comp?.competitors?.find(c => c.homeAway === 'home');
        const away = comp?.competitors?.find(c => c.homeAway === 'away');
        if (!home || !away) return p;
        const homeScore = parseFloat(home.score) || 0;
        const awayScore = parseFloat(away.score) || 0;
        const finalTotal = homeScore + awayScore;
        let result = null;
        if (p.betType === 'total') {
          if (finalTotal === p.line) result = 'P';
          else result = (p.simOverPct > 50) === (finalTotal > p.line) ? 'W' : 'L';
        } else if (p.betType === 'spread') {
          let homeSpread = p.homeSpread != null ? p.homeSpread : null;
          if (homeSpread == null) {
            let homeFav = null;
            if (p.ml_home != null && p.ml_away != null && Math.abs(p.ml_home) <= 800 && Math.abs(p.ml_away) <= 800) homeFav = p.ml_home < p.ml_away;
            else homeFav = p.spread < 0;
            homeSpread = homeFav ? -Math.abs(p.spread) : Math.abs(p.spread);
          }
          const homeCoverMargin = homeScore - awayScore + homeSpread;
          if (homeCoverMargin === 0) result = 'P';
          else {
            const simFavoredAway = p.simAwayPct > 50;
            const homeCovered = homeCoverMargin > 0;
            result = simFavoredAway === !homeCovered ? 'W' : 'L';
          }
        } else if (p.betType === 'ml') {
          if (homeScore === awayScore) result = 'P';
          else result = (p.simAwayPct > 50) === (awayScore > homeScore) ? 'W' : 'L';
        }
        if (result) graded++;
        return { ...p, result, homeScore, awayScore, finalTotal, gradedAt: Date.now() };
      } catch(e) { return p; }
    }));

    if (graded > 0) {
      data.predictions = updated;
      data.updatedAt = Date.now();
      await env.LINE_MONITOR_KV.put(kvKey, JSON.stringify(data), { expirationTtl: 1209600 });
    }
    results.push({ date: dateStr, graded, predictions: updated });
  }

  // Build results digest for yesterday — all buckets
  const yesterdayData = results.find(r => r.date === yesterday);
  if (!yesterdayData) return { graded: 0 };

  const all = yesterdayData.predictions.filter(p => p.result !== null && p.result !== undefined);
  const scoreStr = p => (p.awayScore != null && p.homeScore != null) ? ` (${p.awayScore}-${p.homeScore})` : '';
  const sideStr = p => p.betType === 'spread'
    ? (p.simAwayPct > 50 ? `${p.away} ATS` : `${p.home} ATS`)
    : (p.simOverPct > 50 ? `OVER ${p.line}` : `UNDER ${p.line}`);

  const buckets = [
    { label: '70%+',   preds: all.filter(p => p.confidence >= 70) },
    { label: '63-69%', preds: all.filter(p => p.confidence >= 63 && p.confidence <= 69) },
  ];

  let totalW = 0, totalL = 0;
  const bucketResults = [];
  for (const { label, preds } of buckets) {
    if (!preds.length) continue;
    const w = preds.filter(p => p.result === 'W').length;
    const l = preds.filter(p => p.result === 'L').length;
    const push = preds.filter(p => p.result === 'P').length;
    const pct = (w + l) > 0 ? Math.round(w / (w + l) * 100) : 0;
    const emoji = pct >= 60 ? '✅' : pct >= 50 ? '⚠️' : '❌';
    totalW += w; totalL += l;
    const lines = [];
    lines.push(`${emoji} ${label}: ${w}-${l}${push ? `-${push}` : ''} (${pct}%)`);
    for (const p of preds.filter(p => p.result === 'W'))
      lines.push(`✅ ${p.away}@${p.home}${scoreStr(p)} → ${sideStr(p)}`);
    for (const p of preds.filter(p => p.result === 'L'))
      lines.push(`❌ ${p.away}@${p.home}${scoreStr(p)} → ${sideStr(p)}`);
    bucketResults.push({ label, w, l, pct, preds });
  }

  if (bucketResults.length) {
    const overallPct = (totalW + totalL) > 0 ? Math.round(totalW / (totalW + totalL) * 100) : 0;
    // Send one alert per bucket per sport to stay under Pushover 1024-char limit
    for (const { label, w, l, pct, preds } of bucketResults) {
      const bySport = {};
      for (const p of preds) {
        if (!bySport[p.sport]) bySport[p.sport] = [];
        bySport[p.sport].push(p);
      }
      // Header message for this bucket
      await sendAlert({
        title: `📊 ${yesterday} ${label} — ${w}-${l} (${pct}%) [${totalW}-${totalL} overall]`,
        body: Object.entries(bySport).map(([s, ps]) => {
          const sw = ps.filter(p => p.result === 'W').length;
          const sl = ps.filter(p => p.result === 'L').length;
          return `${s}: ${sw}-${sl}`;
        }).join('\n'),
        priority: overallPct >= 60 ? 'high' : 'default',
      });
      // Detail message per sport
      for (const [sport, ps] of Object.entries(bySport)) {
        const lines = [];
        for (const p of ps.filter(p => p.result === 'W'))
          lines.push(`✅ ${p.away}@${p.home}${scoreStr(p)} → ${sideStr(p)}`);
        for (const p of ps.filter(p => p.result === 'L'))
          lines.push(`❌ ${p.away}@${p.home}${scoreStr(p)} → ${sideStr(p)}`);
        if (lines.length) {
          await sendAlert({
            title: `📊 ${yesterday} ${sport} ${label}`,
            body: lines.join('\n'),
            priority: overallPct >= 60 ? 'high' : 'default',
          });
        }
      }
    }
  }

  return { graded: results.reduce((a, r) => a + r.graded, 0), yesterday: { total: all.length, wins: totalW, losses: totalL } };
}

// ── MAIN MONITOR ──
async function runMonitor(env) {
  await loadSettings(env);
  const allAlerts = [];
  const { alerts: gameAlerts, sportsMeta } = await monitorGameLines(env);
  allAlerts.push(...gameAlerts);
  const { alerts: propAlerts, propsMeta, tokenExpired, tokenMissing } = await monitorProps(env);
  allAlerts.push(...propAlerts);

  const rlmAlerts = allAlerts.filter(a => a.type === 'rlm');
  const steamAlerts = allAlerts.filter(a => a.type === 'steam');

  await env.LINE_MONITOR_KV.put('meta:last_run', JSON.stringify({
    ts: Date.now(), sportsMeta, propsMeta,
    alertCount: allAlerts.length,
    rlmCount: rlmAlerts.length,
    steamCount: steamAlerts.length,
    tokenExpired: !!tokenExpired,
    tokenMissing: !!tokenMissing,
  }), { expirationTtl: 3600 });

  if (allAlerts.length > 0) {
    const logRaw = await env.LINE_MONITOR_KV.get('meta:alert_log');
    const log = logRaw ? JSON.parse(logRaw) : [];
    const newLog = [...allAlerts.map(a => ({ ...a, ts: Date.now() })), ...log].slice(0, 50);
    await env.LINE_MONITOR_KV.put('meta:alert_log', JSON.stringify(newLog), { expirationTtl: 604800 });
    for (const alert of allAlerts) await sendAlert(alert);
  }

  console.log(`Monitor v4: ${allAlerts.length} alerts (${rlmAlerts.length} RLM, ${steamAlerts.length} steam, ${propAlerts.length} prop)`);
  return { total: allAlerts.length, rlm: rlmAlerts.length, steam: steamAlerts.length, game: gameAlerts.length - rlmAlerts.length - steamAlerts.length, prop: propAlerts.length };
}

// ── HTTP HANDLER ──
async function handleRequest(request, env) {
  const url = new URL(request.url);
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  if (request.method === 'OPTIONS') return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, X-MSE-Cookie' } });

  // ── MSE PROXY: forwards props-board request with user's session cookie ──
  const mseMatch = url.pathname.match(/^\/mse\/(nfl|nba|mlb|nhl|ncaab)\/props$/);
  if (mseMatch) {
    const sport = mseMatch[1];
    const cookie = request.headers.get('X-MSE-Cookie') || '';
    if (!cookie) {
      return new Response(JSON.stringify({ ok: false, error: 'Missing X-MSE-Cookie header' }), { status: 400, headers: cors });
    }
    // Extract csrftoken from cookie string
    const csrfMatch = cookie.match(/csrftoken=([^;]+)/);
    const csrf = csrfMatch ? csrfMatch[1] : '';
    try {
      const mseRes = await fetchWithTimeout(
        `https://api.myspariedge.com/${sport}/props-board`,
        {
          headers: {
            'Cookie': cookie,
            'X-CSRFToken': csrf,
            'Referer': `https://www.myspariedge.com/${sport}/props`,
            'Origin': 'https://www.myspariedge.com',
            'Accept': 'application/json',
          }
        },
        10000
      );
      if (!mseRes.ok) {
        return new Response(JSON.stringify({ ok: false, error: `MSE returned ${mseRes.status}` }), { status: mseRes.status, headers: cors });
      }
      const data = await mseRes.json();
      return new Response(JSON.stringify({ ok: true, data }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: cors });
    }
  }

  if (url.pathname === '/monitor/status') {
    const meta  = await env.LINE_MONITOR_KV.get('meta:last_run');
    const log   = await env.LINE_MONITOR_KV.get('meta:alert_log');
    const token = await env.LINE_MONITOR_KV.get('config:lm_token');
    return new Response(JSON.stringify({ lastRun: meta ? JSON.parse(meta) : null, alerts: log ? JSON.parse(log) : [], tokenSet: !!token }), { headers: cors });
  }

  if (url.pathname === '/monitor/token' && request.method === 'POST') {
    const body = await request.json();
    if (body.token) { await env.LINE_MONITOR_KV.put('config:lm_token', body.token.trim(), { expirationTtl: 86400 }); return new Response(JSON.stringify({ ok: true }), { headers: cors }); }
    return new Response(JSON.stringify({ ok: false }), { headers: cors });
  }

  if (url.pathname === '/monitor/run' && request.method === 'POST') {
    const result = await runMonitor(env);
    return new Response(JSON.stringify(result), { headers: cors });
  }

  if (url.pathname === '/monitor/settings') {
    if (request.method === 'GET') {
      const raw = await env.LINE_MONITOR_KV.get('config:settings');
      const settings = raw ? JSON.parse(raw) : {
        thresholds: DEFAULT_THRESHOLDS,
        sportToggles: DEFAULT_SPORT_TOGGLES,
        alertPriorities: DEFAULT_ALERT_PRIORITIES,
      };
      return new Response(JSON.stringify(settings), { headers: cors });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      const existing = await env.LINE_MONITOR_KV.get('config:settings');
      const current = existing ? JSON.parse(existing) : {};
      const merged = {
        thresholds: { ...DEFAULT_THRESHOLDS, ...(current.thresholds||{}), ...(body.thresholds||{}) },
        sportToggles: { ...DEFAULT_SPORT_TOGGLES, ...(current.sportToggles||{}), ...(body.sportToggles||{}) },
        alertPriorities: { ...DEFAULT_ALERT_PRIORITIES, ...(current.alertPriorities||{}), ...(body.alertPriorities||{}) },
      };
      await env.LINE_MONITOR_KV.put('config:settings', JSON.stringify(merged));
      return new Response(JSON.stringify({ ok: true, settings: merged }), { headers: cors });
    }
  }

  // ── BET TRACKER SYNC ──
  if (url.pathname === '/bets/save' && request.method === 'POST') {
    try {
      const body = await request.json();
      const { bets } = body;
      if (!Array.isArray(bets)) return new Response(JSON.stringify({ ok: false, error: 'missing bets array' }), { headers: cors });
      await env.LINE_MONITOR_KV.put('bets:dion', JSON.stringify({ bets, updatedAt: Date.now() }), { expirationTtl: 7776000 });
      return new Response(JSON.stringify({ ok: true, count: bets.length }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  if (url.pathname === '/bets/get') {
    const raw = await env.LINE_MONITOR_KV.get('bets:dion');
    if (!raw) return new Response(JSON.stringify({ found: false, bets: [] }), { headers: cors });
    return new Response(JSON.stringify({ found: true, ...JSON.parse(raw) }), { headers: cors });
  }

  // ── SNAPSHOT SYNC (cross-device) ──
    if (url.pathname === '/snapshot/save' && request.method === 'POST') {
    try {
      const body = await request.json();
      const { date, plays } = body;
      if (!date || !Array.isArray(plays)) return new Response(JSON.stringify({ ok: false, error: 'missing date or plays' }), { headers: cors });
      const key = `snapshot:${date}`;
      const existing = await env.LINE_MONITOR_KV.get(key);
      const cur = existing ? JSON.parse(existing) : { date, plays: [] };
      const seen = new Set(cur.plays.map(p => p.player + '|' + p.prop + '|' + (p.sport||'')));
      plays.forEach(p => {
        const k = p.player + '|' + p.prop + '|' + (p.sport||'');
        if (!seen.has(k)) { cur.plays.push(p); seen.add(k); }
      });
      cur.updatedAt = Date.now();
      await env.LINE_MONITOR_KV.put(key, JSON.stringify(cur), { expirationTtl: 604800 });
      return new Response(JSON.stringify({ ok: true, total: cur.plays.length }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  if (url.pathname === '/snapshot/get') {
    const date = url.searchParams.get('date') || new Date().toISOString().split('T')[0];
    const key = `snapshot:${date}`;
    const raw = await env.LINE_MONITOR_KV.get(key);
    if (!raw) return new Response(JSON.stringify({ found: false, date }), { headers: cors });
    return new Response(JSON.stringify({ found: true, ...JSON.parse(raw) }), { headers: cors });
  }

  if (url.pathname === '/monitor/lines') {
    const keys = await env.LINE_MONITOR_KV.list({ prefix: 'game:' });
    const lines = [];
    for (const key of keys.keys) {
      try {
        const curr = await env.LINE_MONITOR_KV.get(key.name);
        const opener = await env.LINE_MONITOR_KV.get(key.name.replace('game:', 'opener:'));
        const close = await env.LINE_MONITOR_KV.get(key.name.replace('game:', 'clclose:'));
        if (!curr) continue;
        const c = JSON.parse(curr);
        const o = opener ? JSON.parse(opener) : null;
        const cl = close ? JSON.parse(close) : null;
        lines.push({
          id: c.id, sport: c.sport,
          away: c.away, home: c.home,
          commence: c.commence,
          current: { spread: c.spread, total: c.total, ml_home: c.ml_home, ml_away: c.ml_away },
          opener: o ? { spread: o.spread, total: o.total, ml_home: o.ml_home } : null,
          close: cl ? { spread: cl.spread, total: cl.total, ml_home: cl.ml_home, ts: cl.ts } : null,
          spreadMove: o && c.spread != null && o.spread != null ? +(c.spread - o.spread).toFixed(1) : null,
          totalMove: o && c.total != null && o.total != null ? +(c.total - o.total).toFixed(1) : null,
          mlMove: o && c.ml_home != null && o.ml_home != null ? c.ml_home - o.ml_home : null,
          publicPct: c.publicPct || null,
        });
      } catch(e) {}
    }
    lines.sort((a, b) => new Date(a.commence) - new Date(b.commence));
    return new Response(JSON.stringify({ lines, ts: Date.now() }), { headers: cors });
  }

  // ── ODDS API KEY CONFIG ──
  if (url.pathname === '/config/odds-api-key' && request.method === 'POST') {
    try {
      const body = await request.json();
      if (!body.key) return new Response(JSON.stringify({ ok: false, error: 'missing key' }), { headers: cors });
      await env.LINE_MONITOR_KV.put('odds_api_key', body.key);
      return new Response(JSON.stringify({ ok: true, message: 'Odds API key saved' }), { headers: cors });
    } catch(e) { return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors }); }
  }

  // ── GENERIC SETTINGS SYNC (cross-device key/value store) ──
  if (url.pathname === '/settings/save' && request.method === 'POST') {
    try {
      const body = await request.json();
      const { key, value } = body;
      if (!key) return new Response(JSON.stringify({ ok: false, error: 'missing key' }), { headers: cors });
      // Also mirror known keys to their dedicated slots
      if (key === 'oddsApiKey') await env.LINE_MONITOR_KV.put('odds_api_key', value || '');
      if (key === 'lmToken') await env.LINE_MONITOR_KV.put('config:lm_token', value || '', { expirationTtl: 86400 });
      await env.LINE_MONITOR_KV.put(`settings:${key}`, value || '');
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    } catch(e) { return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors }); }
  }

  if (url.pathname === '/settings/load' && request.method === 'GET') {
    try {
      const keys = await env.LINE_MONITOR_KV.list({ prefix: 'settings:' });
      const result = {};
      for (const k of keys.keys) {
        const field = k.name.replace('settings:', '');
        result[field] = await env.LINE_MONITOR_KV.get(k.name) || '';
      }
      // Also expose odds_api_key so NBA page can use it without a separate key entry
      if (!result.oddsApiKey) {
        const ak = await env.LINE_MONITOR_KV.get('odds_api_key');
        if (ak) result.oddsApiKey = ak;
      }
      return new Response(JSON.stringify({ ok: true, settings: result }), { headers: cors });
    } catch(e) { return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors }); }
  }

  // ── SIM PREDICTIONS ──
  if (url.pathname === '/sim/save' && request.method === 'POST') {
    try {
      const body = await request.json();
      const { date, predictions, force } = body;
      if (!date || !Array.isArray(predictions)) return new Response(JSON.stringify({ ok: false, error: 'missing date or predictions' }), { headers: cors });
      const key = `sim:${date}`;
      let existing, added;
      if (force) {
        // Force mode: fully replace predictions for this date
        existing = { date, predictions, updatedAt: Date.now() };
        added = predictions.length;
      } else {
        const existRaw = await env.LINE_MONITOR_KV.get(key);
        existing = existRaw ? JSON.parse(existRaw) : { date, predictions: [] };
        const seen = new Set(existing.predictions.map(p => p.gameId + ':' + p.betType));
        added = 0;
        for (const p of predictions) {
          const k = p.gameId + ':' + p.betType;
          if (!seen.has(k)) { existing.predictions.push({ ...p, savedAt: Date.now(), result: null }); seen.add(k); added++; }
        }
        existing.updatedAt = Date.now();
      }
      await env.LINE_MONITOR_KV.put(key, JSON.stringify(existing), { expirationTtl: 1209600 });
      return new Response(JSON.stringify({ ok: true, total: existing.predictions.length, added }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  if (url.pathname === '/sim/results') {
    const date = url.searchParams.get('date') || new Date().toISOString().split('T')[0];
    const forceRegrade = url.searchParams.get('regrade') === '1';
    const raw = await env.LINE_MONITOR_KV.get(`sim:${date}`);
    if (!raw) return new Response(JSON.stringify({ found: false, date, predictions: [] }), { headers: cors });
    const data = JSON.parse(raw);

    let graded = 0;
    const updated = await Promise.all(data.predictions.map(async p => {
      if (p.result !== null && !forceRegrade) return p;
      try {
        const sportPath = { nfl:'football/nfl', ncaafb:'football/college-football', ncaaf:'football/college-football', nba:'basketball/nba', wnba:'basketball/wnba', mlb:'baseball/mlb', nhl:'hockey/nhl' }[(p.sport||'').toLowerCase()] || 'football/nfl';
        const res = await fetchWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/${sportPath}/summary?event=${p.gameId}`, {}, 5000);
        if (!res.ok) return p;
        const d = await res.json();
        const status = d.header?.competitions?.[0]?.status?.type?.name || '';
        if (!status.toLowerCase().includes('final')) return p;
        const comp = d.header?.competitions?.[0];
        const home = comp?.competitors?.find(c => c.homeAway === 'home');
        const away = comp?.competitors?.find(c => c.homeAway === 'away');
        if (!home || !away) return p;
        const homeScore = parseFloat(home.score) || 0;
        const awayScore = parseFloat(away.score) || 0;
        const finalTotal = homeScore + awayScore;
        const margin = awayScore - homeScore;

        let result = null;
        if (p.betType === 'total') {
          if (finalTotal === p.line) { result = 'P'; }
          else {
            const simFavoredOver = p.simOverPct > 50;
            const wentOver = finalTotal > p.line;
            result = simFavoredOver === wentOver ? 'W' : 'L';
          }
        } else if (p.betType === 'spread') {
          // Use homeSpread (always home-perspective: negative = home fav) when available
          // Fall back to deriving it from ml_home/ml_away or spread sign
          let homeSpread = p.homeSpread != null ? p.homeSpread : null;
          if (homeSpread == null) {
            let homeFav = null;
            if (p.ml_home != null && p.ml_away != null && Math.abs(p.ml_home) <= 800 && Math.abs(p.ml_away) <= 800) homeFav = p.ml_home < p.ml_away;
            else homeFav = p.spread < 0;
            homeSpread = homeFav ? -Math.abs(p.spread) : Math.abs(p.spread);
          }
          // homeCoverMargin > 0 means home covered, < 0 means away covered
          const homeCoverMargin = homeScore - awayScore + homeSpread;
          if (homeCoverMargin === 0) { result = 'P'; }
          else {
            const simFavoredAway = p.simAwayPct > 50;
            const homeCovered = homeCoverMargin > 0;
            result = simFavoredAway === !homeCovered ? 'W' : 'L';
          }
        } else if (p.betType === 'ml') {
          if (homeScore === awayScore) { result = 'P'; }
          else {
            const simFavoredAway = p.simAwayPct > 50;
            const awayWon = awayScore > homeScore;
            result = simFavoredAway === awayWon ? 'W' : 'L';
          }
        }
        if (result) graded++;
        return { ...p, result, homeScore, awayScore, finalTotal, gradedAt: Date.now() };
      } catch(e) { return p; }
    }));

    if (graded > 0) {
      data.predictions = updated;
      data.updatedAt = Date.now();
      await env.LINE_MONITOR_KV.put(`sim:${date}`, JSON.stringify(data), { expirationTtl: 1209600 });
    }

    return new Response(JSON.stringify({ found: true, date, predictions: updated, graded }), { headers: cors });
  }

  if (url.pathname === '/sim/dates') {
    const keys = await env.LINE_MONITOR_KV.list({ prefix: 'sim:' });
    const dates = keys.keys.map(k => k.name.replace('sim:', '')).sort().reverse();
    return new Response(JSON.stringify({ dates }), { headers: cors });
  }

  // ── GAME LINES SNAPSHOT SYNC ──
  if (url.pathname === '/gamelines/save' && request.method === 'POST') {
    try {
      const body = await request.json();
      const { date, games, force } = body;
      if (!date || !Array.isArray(games)) return new Response(JSON.stringify({ ok: false, error: 'missing date or games' }), { headers: cors });
      const key = `glsnapshot:${date}`;
      const existRaw = await env.LINE_MONITOR_KV.get(key);
      let cur = existRaw ? JSON.parse(existRaw) : { date, games: [] };
      let added = 0;
      if (force) {
        // Force mode (re-grade): fully replace all game data — overwrites stale grades
        const existingById = {};
        for (const g of cur.games) existingById[g.id] = g;
        for (const g of games) {
          if (existingById[g.id]) {
            existingById[g.id] = { ...existingById[g.id], ...g };
          } else {
            existingById[g.id] = g; added++;
          }
        }
        cur.games = Object.values(existingById);
      } else {
        // Normal mode: only update grades when result fields are present
        const seen = new Set(cur.games.map(g => g.id));
        for (const g of games) {
          if (!seen.has(g.id)) { cur.games.push(g); seen.add(g.id); added++; }
          else {
            const idx = cur.games.findIndex(x => x.id === g.id);
            if (idx >= 0 && (g.result_spread || g.result_total || g.result_ml_home)) {
              cur.games[idx] = { ...cur.games[idx], ...g };
            }
          }
        }
      }
      cur.updatedAt = Date.now();
      await env.LINE_MONITOR_KV.put(key, JSON.stringify(cur), { expirationTtl: 2592000 });
      return new Response(JSON.stringify({ ok: true, total: cur.games.length, added }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  if (url.pathname === '/gamelines/get') {
    const date = url.searchParams.get('date') || new Date().toISOString().split('T')[0];
    const key = `glsnapshot:${date}`;
    const raw = await env.LINE_MONITOR_KV.get(key);
    if (!raw) return new Response(JSON.stringify({ found: false, date, games: [] }), { headers: cors });
    return new Response(JSON.stringify({ found: true, ...JSON.parse(raw) }), { headers: cors });
  }
  // ── Linemate token store/refresh ──────────────────────────
  // MoneyPuck proxy
if (url.pathname.startsWith('/moneypuck/')) {
  const file = url.pathname.replace('/moneypuck/', '');
  const mpUrl = `https://moneypuck.com/moneypuck/playerData/seasonSummary/2026/regular/${file}`;
  const mpRes = await fetch(mpUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://moneypuck.com/' }
  });
  const csv = await mpRes.text();
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'max-age=3600'
    }
  });
}

  // NHL API proxy (api.nhle.com doesn't send CORS headers)
  if (url.pathname.startsWith('/nhle-web/')) {
    const nhlePathAndQuery = url.pathname.replace('/nhle-web', '') + url.search;
    const nhleUrl = `https://api-web.nhle.com${nhlePathAndQuery}`;
    try {
      const nhleRes = await fetch(nhleUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
      });
      const body = await nhleRes.text();
      return new Response(body, {
        status: nhleRes.status,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'max-age=3600'
        }
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }
  }

  if (url.pathname.startsWith('/nhle/')) {
    const nhlePathAndQuery = url.pathname.replace('/nhle', '') + url.search;
    const nhleUrl = `https://api.nhle.com${nhlePathAndQuery}`;
    try {
      const nhleRes = await fetch(nhleUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
      });
      const body = await nhleRes.text();
      return new Response(body, {
        status: nhleRes.status,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'max-age=3600'
        }
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }
  }

  // nflverse proxy (GitHub releases block direct browser fetch in some envs)
  if (url.pathname.startsWith('/nflverse/')) {
    const file = url.pathname.replace('/nflverse/', '');
    // Extract season from filename like stats_team_week_2025.csv
    const seasonMatch = file.match(/(\d{4})/);
    const season = seasonMatch ? seasonMatch[1] : new Date().getFullYear();
    const nvUrl = `https://github.com/nflverse/nflverse-data/releases/download/stats_team/stats_team_week_${season}.csv`;
    try {
      const nvRes = await fetch(nvUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        redirect: 'follow'
      });
      const csv = await nvRes.text();
      return new Response(csv, {
        headers: {
          'Content-Type': 'text/csv',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'max-age=1800'
        }
      });
    } catch(e) {
      return new Response('fetch failed: ' + e.message, { status: 502, headers: { 'Access-Control-Allow-Origin': '*' } });
    }
  }

  // ── NFL ESPN GAMELOG PROXY ──
  // Uses site.api.espn.com/apis/site/v2 — same host as scoreboard/roster (known to work)
  // Route: /nfl/espn/athletes/{id}/gamelog
  if (url.pathname.startsWith('/nfl/espn/')) {
    const espnPath = url.pathname.replace('/nfl/espn/', '');
    const qstr = url.searchParams.toString();
    // site.api.espn.com public v2 — same host as /nfl/scoreboard and /nfl/roster (works)
    const espnUrl = `https://site.api.espn.com/apis/site/v2/sports/football/nfl/${espnPath}${qstr ? '?'+qstr : ''}`;
    try {
      const espnRes = await fetchWithTimeout(espnUrl, {}, 10000);
      const body = await espnRes.text();
      return new Response(body, {
        status: espnRes.status,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'max-age=1800',
        }
      });
    } catch(e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { ...cors } });
    }
  }

  // ── NFL SCOREBOARD PROXY (site.api.espn.com — different host than above) ──
  if (url.pathname === '/nfl/scoreboard') {
    try {
      const sbRes = await fetchWithTimeout('https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard', {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      }, 8000);
      const body = await sbRes.text();
      return new Response(body, {
        status: sbRes.status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=300' }
      });
    } catch(e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { ...cors } });
    }
  }

  // ── NFL TEAM ROSTER PROXY ──
  if (url.pathname.startsWith('/nfl/roster/')) {
    const teamId = url.pathname.replace('/nfl/roster/', '').replace(/\/$/, '');
    const rosterUrl = `https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/${teamId}/roster`;
    try {
      const rRes = await fetchWithTimeout(rosterUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 8000);
      const body = await rRes.text();
      return new Response(body, {
        status: rRes.status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=3600' }
      });
    } catch(e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { ...cors } });
    }
  }

  // ── NBA STATS PROXY (bypasses CORS on stats.nba.com) ──
  if (url.pathname.startsWith('/nba/stats/')) {
    const statsPath = url.pathname.replace('/nba/stats/', '');
    const statsUrl = `https://stats.nba.com/stats/${statsPath}?${url.searchParams.toString()}`;
    try {
      const nbRes = await fetch(statsUrl, {
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Origin': 'https://www.nba.com',
          'Referer': 'https://www.nba.com/',
          'x-nba-stats-origin': 'stats',
          'x-nba-stats-token': 'true',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      });
      const body = await nbRes.text();
      return new Response(body, {
        status: nbRes.status,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'max-age=1800'
        }
      });
    } catch(e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { ...cors } });
    }
  }

  if (url.pathname === '/linemate/token' && request.method === 'POST') {
    try {
      const body = await request.json();
      if (!body.refreshToken) return new Response(JSON.stringify({ ok: false, error: 'missing refreshToken' }), { headers: cors });
      await env.LINE_MONITOR_KV.put('linemate:refreshToken', body.refreshToken.trim());
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  if (url.pathname === '/linemate/token' && request.method === 'GET') {
    try {
      const refreshToken = await env.LINE_MONITOR_KV.get('linemate:refreshToken');
      if (!refreshToken) return new Response(JSON.stringify({ ok: false, error: 'no refresh token stored' }), { headers: cors });
      const r = await fetch('https://securetoken.googleapis.com/v1/token?key=AIzaSyB2FTPvlAWRSI71W7GlE5KzKmCpNoSnV-c', {
                method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': 'https://linemate.io/' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`
      });
      const d = await r.json();
      if (d.error) return new Response(JSON.stringify({ ok: false, error: d.error.message }), { headers: cors });
      if (d.refresh_token) await env.LINE_MONITOR_KV.put('linemate:refreshToken', d.refresh_token);
      return new Response(JSON.stringify({ ok: true, accessToken: d.id_token }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  if (url.pathname === '/linemate/props' && request.method === 'GET') {
    try {
      const sport = url.searchParams.get('sport') || 'nba';
      const kvCacheKey = `linemate:props:cache:${sport}`;
      const token = await getLmAccessToken(env);
      if (!token) {
        // No token — try cache
        const cached = await env.LINE_MONITOR_KV.get(kvCacheKey);
        if (cached) {
          const c = JSON.parse(cached);
          return new Response(JSON.stringify({ ok: true, data: c.data, cached: true, cachedAt: c.ts }), { headers: cors });
        }
        return new Response(JSON.stringify({ ok: false, error: 'no linemate token' }), { headers: cors });
      }
      // Build gameIds from ESPN scoreboard — Linemate requires this param or returns 500
      const espnSportPath = { nfl: 'football/nfl', nba: 'basketball/nba', nhl: 'hockey/nhl', mlb: 'baseball/mlb', ncaab: 'basketball/mens-college-basketball', ncaaf: 'football/college-football', wnba: 'basketball/wnba' }[sport] || `football/${sport}`;
      let gameIdsParam = '';
      try {
        const sbRes = await fetchWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/${espnSportPath}/scoreboard`, {}, 8000);
        if (sbRes.ok) {
          const sb = await sbRes.json();
          const gameIds = (sb.events || []).map(e => {
            const comps = e.competitions?.[0]?.competitors || [];
            const away = comps.find(c => c.homeAway === 'away')?.team?.abbreviation || '';
            const home = comps.find(c => c.homeAway === 'home')?.team?.abbreviation || '';
            const dateStr = (e.date || '').slice(0, 10).replace(/-/g, '');
            return `${dateStr}-${away}-${home}`;
          }).filter(Boolean);
          if (gameIds.length) gameIdsParam = `&gameIds=${gameIds.join(',')}`;
        }
      } catch(_) { /* fall through without gameIds */ }

      const lmUrl = `https://api.linemate.io/api/${sport}/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200&outcomes=OVER,YES,COVER&sortBySignals=RECENT_FORM${gameIdsParam}`;
      const propsRes = await fetchWithTimeout(lmUrl, { headers: {
        'Authorization': `Bearer ${token}`,
        'Origin': 'https://linemate.io',
        'Referer': 'https://linemate.io/',
        'linemate-client-country': 'US',
        'linemate-client-locale': 'en',
        'linemate-client-platform': 'web',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0',
      } }, 10000);
      if (!propsRes.ok) {
        // Linemate down — try cache fallback
        const cached = await env.LINE_MONITOR_KV.get(kvCacheKey);
        if (cached) {
          const c = JSON.parse(cached);
          return new Response(JSON.stringify({ ok: true, data: c.data, cached: true, cachedAt: c.ts }), { headers: cors });
        }
        return new Response(JSON.stringify({ ok: false, error: `Linemate ${propsRes.status}` }), { headers: cors });
      }
      const props = await propsRes.json();
      // Save to KV cache (48hr TTL)
      await env.LINE_MONITOR_KV.put(kvCacheKey, JSON.stringify({ ts: new Date().toISOString(), data: props }), { expirationTtl: 172800 });
      return new Response(JSON.stringify({ ok: true, data: props, cached: false }), { headers: cors });
    } catch(e) {
      // On exception also try cache
      try {
        const sport = url.searchParams.get('sport') || 'nba';
        const cached = await env.LINE_MONITOR_KV.get(`linemate:props:cache:${sport}`);
        if (cached) {
          const c = JSON.parse(cached);
          return new Response(JSON.stringify({ ok: true, data: c.data, cached: true, cachedAt: c.ts }), { headers: cors });
        }
      } catch(_) {}
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── NORMALIZED PROPS ENDPOINTS (for props pages) ──
  // GET /props/nba, /props/nhl, /props/mlb
  // Returns: { ok, props: [{player, market, line, overOdds, underOdds, game, gameTime}] }
  const propsMatch = url.pathname.match(/^\/props\/(nba|nhl|mlb|wnba|nfl|ncaab|ncaaf)$/);
  if (propsMatch && request.method === 'GET') {
    try {
      const sport = propsMatch[1];
      const token = await getLmAccessToken(env);
      if (!token) return new Response(JSON.stringify({ ok: false, error: 'no linemate token' }), { headers: cors });
      const lmUrl = `https://api.linemate.io/api/${sport}/v1/trends/straights?lineTypes=MAIN&trendTypes=PLAYER&limit=200&outcomes=OVER,YES,COVER&sortBySignals=RECENT_FORM`;
      const propsRes = await fetchWithTimeout(lmUrl, { headers: {
        'Authorization': `Bearer ${token}`,
        'Origin': 'https://linemate.io',
        'Referer': 'https://linemate.io/',
        'linemate-client-country': 'US',
        'linemate-client-locale': 'en',
        'linemate-client-platform': 'web',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0',
      } }, 10000);
      if (!propsRes.ok) return new Response(JSON.stringify({ ok: false, error: `Linemate ${propsRes.status}` }), { headers: cors });
      const raw = await propsRes.json();
      const items = Array.isArray(raw) ? raw : (raw.data || raw.trends || raw.items || []);
      const props = [];
      for (const item of items) {
        const player = item.player?.fullName || item.playerName || '';
        const market = item.market?.name || item.marketName || '';
        const gameInfo = item.game || item.event || {};
        const game = gameInfo.awayTeam && gameInfo.homeTeam
          ? `${gameInfo.awayTeam} @ ${gameInfo.homeTeam}`
          : (gameInfo.name || gameInfo.description || '');
        const gameTime = gameInfo.startTime || gameInfo.gameTime || '';
        const books = item.market?.books || item.books || {};
        // Pick best available book for line/odds
        let line = null, overOdds = null, underOdds = null;
        const bookKeys = Object.keys(books);
        if (bookKeys.length) {
          const bk = books[bookKeys[0]];
          line = bk?.over?.current?.value ?? bk?.line ?? null;
          overOdds = bk?.over?.current?.odds ?? bk?.overOdds ?? null;
          underOdds = bk?.under?.current?.odds ?? bk?.underOdds ?? null;
        }
        // Also check consensus/average line
        if (line === null && item.market?.consensus) {
          line = item.market.consensus.over?.value ?? item.market.consensus.line ?? null;
          overOdds = item.market.consensus.over?.odds ?? null;
          underOdds = item.market.consensus.under?.odds ?? null;
        }
        if (!player || !market || line === null) continue;
        props.push({ player, market, line, overOdds, underOdds, game, gameTime });
      }
      return new Response(JSON.stringify({ ok: true, sport: sport.toUpperCase(), count: props.length, props }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── ODDS API PROPS FALLBACK: /odds/props/nhl|nba|mlb etc ──
  const oddsPropsMatch = url.pathname.match(/^\/odds\/props\/(nhl|nba|mlb|nfl|wnba|ncaaf)$/);
  if (oddsPropsMatch && request.method === 'GET') {
    try {
      const sport = oddsPropsMatch[1];
      const oddsApiKey = await env.LINE_MONITOR_KV.get('odds_api_key') || await env.LINE_MONITOR_KV.get('config:odds_api_key');
      if (!oddsApiKey) return new Response(JSON.stringify({ ok: false, error: 'no odds api key' }), { headers: cors });
      const cfg = SPORT_PROP_CONFIG[sport.toUpperCase()];
      if (!cfg) return new Response(JSON.stringify({ ok: false, error: 'unsupported sport' }), { headers: cors });

      const etOffset = -5;
      const etNow = new Date(Date.now() + etOffset * 3600000);
      const todayET = etNow.toISOString().split('T')[0];

      // Get today's events
      const evRes = await fetchWithTimeout(
        `https://api.the-odds-api.com/v4/sports/${cfg.oddsKey}/events?apiKey=${oddsApiKey}&dateFormat=iso`, {}, 8000);
      if (!evRes.ok) return new Response(JSON.stringify({ ok: false, error: `Odds API events ${evRes.status}` }), { headers: cors });
      const events = await evRes.json();
      // Include games from today ET, plus any that started in last 3 hours (in-progress)
      const todayEvents = events.filter(ev => {
        if (!ev.commence_time) return false;
        const evET = new Date(new Date(ev.commence_time).getTime() + etOffset * 3600000);
        const evDay = evET.toISOString().split('T')[0];
        const ageMs = Date.now() - new Date(ev.commence_time).getTime();
        return evDay === todayET || (ageMs > 0 && ageMs < 4 * 3600000);
      });

      if (!todayEvents.length) return new Response(JSON.stringify({ ok: true, sport: sport.toUpperCase(), count: 0, props: [], debug: { totalEvents: events.length, todayET }, source: 'odds-api' }), { headers: cors });

      // Fetch props for all events in parallel (faster, avoids sequential timeout)
      const props = [];
      const seen = new Set();
      const eventResults = await Promise.all(todayEvents.map(async ev => {
        const game = `${ev.away_team} @ ${ev.home_team}`;
        const gameTime = ev.commence_time || '';
        try {
          const pRes = await fetchWithTimeout(
            `https://api.the-odds-api.com/v4/sports/${cfg.oddsKey}/events/${ev.id}/odds?apiKey=${oddsApiKey}&regions=us&markets=${cfg.markets}&oddsFormat=american&dateFormat=iso`,
            {}, 10000);
          if (!pRes.ok) return null;
          const pData = await pRes.json();
          // Build consensus lines across bookmakers
          const playerMarketMap = {}; // "player|market" → {over:[odds], under:[odds], line}
          for (const bk of pData.bookmakers || []) {
            for (const mkt of bk.markets || []) {
              const marketKey = cfg.marketMap[mkt.key] || mkt.key;
              for (const o of mkt.outcomes || []) {
                const player = o.description || o.name;
                if (!player || o.point == null) continue;
                const k = `${player}|${marketKey}`;
                if (!playerMarketMap[k]) playerMarketMap[k] = { player, market: mkt.key, marketKey, line: o.point, overOdds: [], underOdds: [] };
                if (o.name === 'Over') playerMarketMap[k].overOdds.push(o.price);
                if (o.name === 'Under') playerMarketMap[k].underOdds.push(o.price);
              }
            }
          }
          const avg = arr => arr.length ? Math.round(arr.reduce((a,b)=>a+b,0)/arr.length) : null;
          const evProps = [];
          // Parse team info from game string "Away @ Home"
          const [awayTeam, homeTeam] = game.split(' @ ');
          for (const [k, pm] of Object.entries(playerMarketMap)) {
            const propKey = cfg.marketMap[pm.market] || pm.market;
            evProps.push({
              player: pm.player,
              propKey,
              market: propKey,
              line: pm.line,
              overOdds: avg(pm.overOdds),
              underOdds: avg(pm.underOdds),
              overBookCount: pm.overOdds.length,
              underBookCount: pm.underOdds.length,
              team: '',
              opposingTeam: '',
              game,
              gameTime,
            });
          }
          return evProps;
        } catch(e) { return null; }
      }));
      // Merge parallel results, dedup by player|market
      for (const evProps of eventResults) {
        if (!evProps) continue;
        for (const p of evProps) {
          const k = `${p.player}|${p.market}`;
          if (!seen.has(k)) { seen.add(k); props.push(p); }
        }
      }
      return new Response(JSON.stringify({ ok: true, sport: sport.toUpperCase(), count: props.length, props, source: 'odds-api' }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── NTFY DEBUG: test ntfy send directly ──
  if (url.pathname === '/debug/ntfy' && request.method === 'POST') {
    try {
      const res = await fetchWithTimeout(PUSHOVER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token:   PUSHOVER_TOKEN,
          user:    PUSHOVER_USER,
          title:   'Test Alert',
          message: 'test alert from worker',
          priority: 0,
        }),
      }, 25000);
      const text = await res.text();
      return new Response(JSON.stringify({ ok: res.ok, status: res.status, body: text }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── AUTO SIM TRIGGER (manual test) ──
  if (url.pathname === '/sim/auto-run' && request.method === 'POST') {
    try {
      const result = await runAutoSim(env);
      return new Response(JSON.stringify({ ok: true, ...result }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── PROPS DEBUG: test NBA stats proxy pipeline step by step ──
  if (url.pathname === '/props/debug' && request.method === 'POST') {
    const result = { steps: {}, source: 'balldontlie+pbpstats' };
    try {
      // Step 1: look up player ID via balldontlie
      const testPlayer = 'Jayson Tatum';
      const playerId = await fetchNBAPlayerId(testPlayer, env);
      result.steps.tatumId = playerId || 'not found';
      // Step 2: fetch game log from pbpstats using that ID
      const games = await fetchNBAPlayerGameLog(testPlayer, env);
      result.steps.logRows = games?.length || 0;
      if (games?.length) result.steps.sampleGame = games[0];
      else result.steps.logNote = 'no games found — season too new (pbpstats) or ID mismatch';
    } catch(e) {
      result.error = e.message;
    }
    return new Response(JSON.stringify(result), { headers: cors });
  }

  // ── NHL DEBUG: see raw NHL prop scan results ──
  if (url.pathname === '/props/nhl-debug' && request.method === 'POST') {
    const oddsApiKey = await env.LINE_MONITOR_KV.get('config:odds_api_key');
    const result = { oddsKeyFound: !!oddsApiKey, steps: {} };
    try {
      // Fetch NHL events from odds API
      const evRes = await fetchWithTimeout(
        `https://api.the-odds-api.com/v4/sports/icehockey_nhl/events?apiKey=${oddsApiKey}&dateFormat=iso`, {}, 8000);
      result.steps.eventsStatus = evRes.status;
      const events = evRes.ok ? await evRes.json() : [];
      result.steps.totalEvents = events.length;
      // Filter to today ET
      const etOffset = -4;
      const etNow = new Date(Date.now() + etOffset * 3600000);
      const todayET = etNow.toISOString().split('T')[0];
      const todayEvents = events.filter(ev => {
        if (!ev.commence_time) return false;
        const evET = new Date(new Date(ev.commence_time).getTime() + etOffset * 3600000);
        return evET.toISOString().split('T')[0] === todayET;
      });
      result.steps.todayEvents = todayEvents.length;
      result.steps.sampleEvent = todayEvents[0] ? { id: todayEvents[0].id, home: todayEvents[0].home_team, away: todayEvents[0].away_team } : null;

      // Fetch props for first event
      if (todayEvents.length > 0) {
        const ev = todayEvents[0];
        const cfg = SPORT_PROP_CONFIG.NHL;
        const propRes = await fetchWithTimeout(
          `https://api.the-odds-api.com/v4/sports/icehockey_nhl/events/${ev.id}/odds?apiKey=${oddsApiKey}&regions=us&markets=${cfg.markets}&oddsFormat=american&dateFormat=iso`,
          {}, 8000);
        result.steps.propsStatus = propRes.status;
        if (propRes.ok) {
          const propData = await propRes.json();
          const bookmakers = propData.bookmakers || [];
          result.steps.bookmakers = bookmakers.length;
          // Count unique player props
          const players = new Set();
          for (const bk of bookmakers) {
            for (const mkt of bk.markets || []) {
              for (const o of mkt.outcomes || []) {
                if (o.description) players.add(o.description);
              }
            }
          }
          result.steps.uniquePlayers = players.size;
          result.steps.samplePlayers = [...players].slice(0, 5);
          // Test one player's game log
          const testPlayer = [...players][0];
          if (testPlayer) {
            const logData = await fetchNHLPlayerLog(testPlayer);
            result.steps.testPlayer = testPlayer;
            result.steps.testLogRows = logData?.rows?.length || 0;
            if (logData?.rows?.length) result.steps.sampleLog = logData.rows[0];
          }
        }
      }
    } catch(e) {
      result.error = e.message;
    }
    return new Response(JSON.stringify(result), { headers: cors });
  }

  // ── AUTO PROPS TRIGGER (manual test) ──
  if (url.pathname === '/props/auto-run' && request.method === 'POST') {
    try {
      const result = await runAutoProps(env);
      return new Response(JSON.stringify({ ok: true, ...result }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── CONFIG: store Odds API key ──
  if (url.pathname === '/config/odds-api-key' && request.method === 'POST') {
    try {
      const body = await request.json();
      if (!body.key) return new Response(JSON.stringify({ ok: false, error: 'missing key' }), { status: 400, headers: cors });
      await env.LINE_MONITOR_KV.put('config:odds_api_key', body.key);
      return new Response(JSON.stringify({ ok: true, saved: true }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── CONFIG: store balldontlie API key ──
  if (url.pathname === '/config/bdl-key' && request.method === 'POST') {
    try {
      const body = await request.json();
      if (!body.key) return new Response(JSON.stringify({ ok: false, error: 'missing key' }), { status: 400, headers: cors });
      await env.LINE_MONITOR_KV.put('config:bdl_key', body.key);
      _bdlKey = body.key;
      return new Response(JSON.stringify({ ok: true, saved: true }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  // ── AUTO GRADE TRIGGER (manual test) ──
  if (url.pathname === '/sim/auto-grade' && request.method === 'POST') {
    try {
      const result = await runAutoGrade(env);
      return new Response(JSON.stringify({ ok: true, ...result }), { headers: cors });
    } catch(e) {
      return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors });
    }
  }

  return new Response(JSON.stringify({ status: 'Line Monitor Worker v4 active — sharp money, props, bets, sim' }), { headers: cors });
}

export default {
  async fetch(request, env, ctx) { return handleRequest(request, env); },
  async scheduled(event, env, ctx) {
    const cron = event.cron || '';
    // 0 14 * * *  = 9am ET (UTC-5 in winter, UTC-4 in summer — use 13-14)
    // 0 5  * * *  = midnight ET
    if (cron === '0 14 * * *' || cron === '0 13 * * *' || cron === '0 17 * * *' || cron === '0 17 * * 2-6' || cron === '0 15 * * 1' || cron === '0 23 * * *') {
      // Run sim + props in parallel — 10 AM ET + 1 PM ET Mon-Sat + 11 AM ET Sunday + 6 PM ET daily
      ctx.waitUntil(Promise.all([runAutoSim(env), runAutoProps(env)]));
    } else if (cron === '0 5 * * *' || cron === '0 7 * * *') {
      // Grade at midnight ET (0 5) AND 2 AM ET (0 7) to catch late NFL/NBA finishes
      ctx.waitUntil(runAutoGrade(env));
    } else {
      // Default: line monitor
      ctx.waitUntil(runMonitor(env));
    }
  },
};