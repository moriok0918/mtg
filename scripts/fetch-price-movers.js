'use strict';

/**
 * Prebuild script: fetches JustTCG price mover data and writes to
 * src/generated/price-movers.json before `next build` runs.
 *
 * Usage: node scripts/fetch-price-movers.js
 * (automatically invoked via npm's `prebuild` lifecycle hook)
 *
 * Fixture mode (no network, for development):
 *   PRICE_MOVERS_FIXTURE_DIR=tmp/fixtures/price-movers node scripts/fetch-price-movers.js
 *   Reads <dir>/sets.json and <dir>/cards/<setId>.json instead of calling JustTCG.
 *
 * Fixture capture (1 live call, saves raw responses):
 *   SAVE_FIXTURE_DIR=tmp/fixtures/price-movers node scripts/fetch-price-movers.js
 */

const { existsSync } = require('node:fs');
const { mkdir, writeFile, readFile, readdir } = require('node:fs/promises');
const path = require('node:path');

const { EXCLUDED_SET_CODES, isExcludedSet, SCRYFALL_HEADERS } = require('./shared');

const API_BASE = 'https://api.justtcg.com/v1';
const API_KEY = process.env.JUSTTCG_API_KEY || '';
const FIXTURE_DIR = process.env.PRICE_MOVERS_FIXTURE_DIR || '';
const SAVE_FIXTURE_DIR = process.env.SAVE_FIXTURE_DIR || '';

const PERIODS = ['24h', '7d', '30d', '90d'];
const TOP_SETS_PER_PERIOD = 8;
const TOP_CARDS_PER_PERIOD = 50;

// NOTE: JustTCG has no 24h set-level metric, so 24h set selection reuses the
// 7d set metric (see getSetChangePct). Per-period card ranking is done on the
// already-fetched pool with no extra API calls.

// ---- Helpers ----

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getSetChangePct(set, period) {
  switch (period) {
    case '24h':
    case '7d':  return set.set_value_change_7d_pct ?? 0;
    case '30d': return set.set_value_change_30d_pct ?? 0;
    case '90d': return set.set_value_change_90d_pct ?? 0;
  }
  return 0;
}

function getPriceChange(card, period) {
  switch (period) {
    case '24h': return card.priceChange24hr;
    case '7d':  return card.priceChange7d;
    case '30d': return card.priceChange30d;
    case '90d': return card.priceChange90d;
  }
  return null;
}

/**
 * Strictly select the Near Mint variant for one printing.
 * Returns null when that printing's Near Mint does not exist.
 * Unconditional fallbacks (e.g. variants[0]) are forbidden.
 */
function pickVariantForPrinting(variants, printing) {
  const list = (variants ?? []).filter((v) => v.printing === printing);
  if (list.length === 0) return null;
  return list.find((v) => v.condition === 'Near Mint') || null;
}

function scryfallImageUrl(id) {
  return `https://cards.scryfall.io/normal/front/${id.charAt(0)}/${id.charAt(1)}/${id}.jpg`;
}

// ---- API calls ----

async function jtcgFetch(pathSuffix, params) {
  const url = new URL(`${API_BASE}${pathSuffix}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const displayUrl = url.toString().replace(API_KEY, '***');
  console.log(`[fetch-price-movers] GET ${displayUrl}`);
  let res;
  try {
    res = await fetch(url.toString(), { headers: { 'x-api-key': API_KEY } });
  } catch (err) {
    console.warn(`[fetch-price-movers] JustTCG ${pathSuffix} network error: ${err.message}`);
    return null;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '(unreadable)');
    console.warn(`[fetch-price-movers] JustTCG ${pathSuffix} failed: HTTP ${res.status} — ${body}`);
    return null;
  }
  return res.json();
}

async function fetchAllSets() {
  if (FIXTURE_DIR) {
    const raw = await readFile(path.join(FIXTURE_DIR, 'sets.json'), 'utf-8');
    return JSON.parse(raw)?.data ?? JSON.parse(raw) ?? [];
  }
  const data = await jtcgFetch('/sets', {
    game: 'magic-the-gathering',
    orderBy: 'release_date',
    order: 'desc',
    limit: '500',
  });
  if (SAVE_FIXTURE_DIR && data) {
    await mkdir(SAVE_FIXTURE_DIR, { recursive: true });
    await writeFile(path.join(SAVE_FIXTURE_DIR, 'sets.json'), JSON.stringify(data));
  }
  return data?.data ?? [];
}

async function fetchCardsForSet(setId) {
  if (FIXTURE_DIR) {
    try {
      const raw = await readFile(path.join(FIXTURE_DIR, 'cards', `${setId}.json`), 'utf-8');
      const data = JSON.parse(raw);
      return data?.data ?? data ?? [];
    } catch {
      return [];
    }
  }
  const data = await jtcgFetch('/cards', {
    set: setId,
    orderBy: '90d',
    order: 'desc',
    limit: '20',
    min_price: '1.00',
  });
  if (SAVE_FIXTURE_DIR && data) {
    await mkdir(path.join(SAVE_FIXTURE_DIR, 'cards'), { recursive: true });
    await writeFile(path.join(SAVE_FIXTURE_DIR, 'cards', `${setId}.json`), JSON.stringify(data));
  }
  return data?.data ?? [];
}

async function fetchScryfallByName(name) {
  if (FIXTURE_DIR) {
    try {
      const files = await readdir(path.join(FIXTURE_DIR, 'scryfall'));
      const safe = `${encodeURIComponent(name)}.json`;
      if (!files.includes(safe)) return null;
      const raw = await readFile(path.join(FIXTURE_DIR, 'scryfall', safe), 'utf-8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  try {
    const url = `https://api.scryfall.com/cards/named?exact=${encodeURIComponent(name)}`;
    const res = await fetch(url, { headers: SCRYFALL_HEADERS });
    if (!res.ok) return null;
    const data = await res.json();
    if (SAVE_FIXTURE_DIR && data?.id) {
      await mkdir(path.join(SAVE_FIXTURE_DIR, 'scryfall'), { recursive: true });
      await writeFile(
        path.join(SAVE_FIXTURE_DIR, 'scryfall', `${encodeURIComponent(name)}.json`),
        JSON.stringify(data),
      );
    }
    return data;
  } catch {
    return null;
  }
}

// ---- Main ----

async function main() {
  const emptyResult = { '24h': [], '7d': [], '30d': [], '90d': [] };

  if (!API_KEY && !FIXTURE_DIR) {
    if (existsSync('src/generated/price-movers.json')) {
      console.log('[fetch-price-movers] JUSTTCG_API_KEY not set — keeping existing cache');
    } else {
      console.log('[fetch-price-movers] JUSTTCG_API_KEY not set — writing empty data');
      await mkdir('src/generated', { recursive: true });
      await writeFile('src/generated/price-movers.json', JSON.stringify(emptyResult));
    }
    return;
  }

  // 1. Fetch all MTG sets (1 API call)
  console.log('[fetch-price-movers] Fetching MTG sets...');
  const allSets = await fetchAllSets();
  console.log(`[fetch-price-movers] fetchAllSets returned ${allSets.length} sets`);
  if (allSets.length === 0) {
    if (existsSync('src/generated/price-movers.json')) {
      console.warn('[fetch-price-movers] No sets returned — keeping existing cache');
    } else {
      console.warn('[fetch-price-movers] No sets returned — writing empty data');
      await mkdir('src/generated', { recursive: true });
      await writeFile('src/generated/price-movers.json', JSON.stringify(emptyResult));
    }
    return;
  }
  const eligibleSets = allSets.filter((s) => !isExcludedSet(s.name));
  console.log(`[fetch-price-movers] ${eligibleSets.length} eligible sets`);

  // setId -> releaseYear のマップを作成
  const setYearMap = {};
  for (const s of allSets) {
    if (s.id && s.release_date) {
      setYearMap[s.id] = new Date(s.release_date).getFullYear();
    }
  }

  // 2. Find top sets per period, collect unique set IDs
  const topSetsByPeriod = {};
  const uniqueSetIds = new Set();

  for (const period of PERIODS) {
    const sorted = [...eligibleSets].sort(
      (a, b) => getSetChangePct(b, period) - getSetChangePct(a, period),
    );
    topSetsByPeriod[period] = sorted.slice(0, TOP_SETS_PER_PERIOD);
    for (const s of topSetsByPeriod[period]) uniqueSetIds.add(s.id);
  }

  console.log(`[fetch-price-movers] Fetching cards from ${uniqueSetIds.size} unique sets...`);

  // 3. Fetch cards for each unique set (rate-limited; skipped in fixture mode)
  const cardsBySetId = {};
  let callCount = 0;

  for (const setId of uniqueSetIds) {
    if (!FIXTURE_DIR && callCount > 0) await delay(7000);
    const cards = await fetchCardsForSet(setId);
    cardsBySetId[setId] = cards;
    callCount++;
    process.stdout.write(`\r[fetch-price-movers] Sets fetched: ${callCount}/${uniqueSetIds.size}`);
  }
  process.stdout.write('\n');

  // 4. Build unified pool: up to 2 entries (Normal/Foil) per card, then
  //    re-sort per period and take top 50. No extra API calls.
  const pool = [];
  const seenKeys = new Set();
  const scryfallCache = {};

  const allFetchedCards = Object.values(cardsBySetId).flat();
  console.log(`[fetch-price-movers] Pool source: ${allFetchedCards.length} raw cards`);

  for (const card of allFetchedCards) {
    const rarity = card.rarity?.toLowerCase();
    if (rarity !== 'common' && rarity !== 'uncommon') continue;
    if (EXCLUDED_SET_CODES.has(card.set?.toLowerCase())) continue;
    if (isExcludedSet(card.set_name)) continue;

    for (const printing of ['Normal', 'Foil']) {
      const variant = pickVariantForPrinting(card.variants ?? [], printing);
      if (!variant || !(variant.price > 0)) continue;

      const minPrice = rarity === 'common' ? 1.00 : 2.00;
      if (variant.price < minPrice) continue;

      const key = `${card.name}|||${printing}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      pool.push({
        card,
        rarity,
        printing,
        variant,
        condition: variant.condition,
      });
    }
  }

  // 5. Scryfall guard: drop entries whose JustTCG price exceeds 3x Scryfall.
  //    Scryfall null price = not comparable, keep entry.
  const guarded = [];
  for (const entry of pool) {
    const { card, printing, variant } = entry;
    if (!scryfallCache[card.name]) {
      if (!FIXTURE_DIR && Object.keys(scryfallCache).length > 0) await delay(120);
      scryfallCache[card.name] = await fetchScryfallByName(card.name);
    }
    const sc = scryfallCache[card.name];
    if (sc && sc.prices) {
      const refRaw = printing === 'Foil' ? sc.prices.usd_foil : sc.prices.usd;
      const ref = refRaw != null ? Number(refRaw) : null;
      if (ref != null && ref > 0 && variant.price > ref * 3) {
        console.warn(
          `[fetch-price-movers] guard-drop: ${card.name} [${printing}] justtcg=${variant.price} scryfall=${ref}`,
        );
        continue;
      }
    }
    guarded.push(entry);
  }
  console.log(`[fetch-price-movers] Pool after guard: ${guarded.length}/${pool.length}`);

  // 6. Per-period ranking from the guarded pool
  const rawByPeriod = {};
  for (const period of PERIODS) {
    const cards = [];
    for (const entry of guarded) {
      const change = getPriceChange(entry.variant, period);
      if (change === null || change <= 0) continue;
      cards.push({
        name: entry.card.name,
        rarity: entry.rarity,
        setId: entry.card.set,
        setName: entry.card.set_name,
        releaseYear: setYearMap[entry.card.set] ?? null,
        imageUrl: entry.card.scryfallId ? scryfallImageUrl(entry.card.scryfallId) : null,
        printing: entry.printing,
        condition: entry.condition,
        price: entry.variant.price,
        priceChange24hr: entry.variant.priceChange24hr ?? null,
        priceChange7d: entry.variant.priceChange7d ?? null,
        priceChange30d: entry.variant.priceChange30d ?? null,
        priceChange90d: entry.variant.priceChange90d ?? null,
      });
    }
    cards.sort((a, b) => {
      const ca = getPriceChange(a, period) ?? -Infinity;
      const cb = getPriceChange(b, period) ?? -Infinity;
      return cb - ca;
    });
    rawByPeriod[period] = cards.slice(0, TOP_CARDS_PER_PERIOD);
    console.log(`[fetch-price-movers]   ${period}: ${rawByPeriod[period].length} cards`);
  }

  // 7. Collect card names missing images across all periods
  const missingImageNames = new Set();
  for (const cards of Object.values(rawByPeriod)) {
    for (const card of cards) {
      if (!card.imageUrl) missingImageNames.add(card.name);
    }
  }

  // 8. Resolve missing images via Scryfall named lookup (cache reused)
  console.log(`[fetch-price-movers] Resolving ${missingImageNames.size} images via Scryfall...`);
  const nameToImage = {};
  let imgCount = 0;

  for (const name of missingImageNames) {
    if (scryfallCache[name]?.id) {
      nameToImage[name] = scryfallImageUrl(scryfallCache[name].id);
    } else {
      if (!FIXTURE_DIR && imgCount > 0) await delay(120);
      const sc = scryfallCache[name] ?? await fetchScryfallByName(name);
      scryfallCache[name] = sc;
      nameToImage[name] = sc?.id ? scryfallImageUrl(sc.id) : null;
    }
    imgCount++;
    process.stdout.write(`\r[fetch-price-movers] Images resolved: ${imgCount}/${missingImageNames.size}`);
  }
  process.stdout.write('\n');

  for (const cards of Object.values(rawByPeriod)) {
    for (const card of cards) {
      if (!card.imageUrl && nameToImage[card.name]) {
        card.imageUrl = nameToImage[card.name];
      }
    }
  }

  // 9. Write JSON
  await mkdir('src/generated', { recursive: true });
  await writeFile('src/generated/price-movers.json', JSON.stringify(rawByPeriod));
  console.log('[fetch-price-movers] Written to src/generated/price-movers.json');
}

main().catch((err) => {
  console.error('[fetch-price-movers] Failed:', err.message);
  process.exit(1);
});
