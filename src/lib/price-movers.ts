export interface PriceMoverCard {
  name: string;
  rarity: string;
  setId: string;
  setName: string;
  releaseYear: number | null;
  imageUrl: string | null;
  printing: 'Normal' | 'Foil';
  condition: string;
  price: number;
  priceChange24hr: number | null;
  priceChange7d: number | null;
  priceChange30d: number | null;
  priceChange90d: number | null;
}

export type PriceMoverPeriod = '24h' | '7d' | '30d' | '90d';

export type PriceMoverData = Record<PriceMoverPeriod, PriceMoverCard[]>;

export const PERIOD_KEYS: PriceMoverPeriod[] = ['24h', '7d', '30d', '90d'];

export function getPriceChange(card: PriceMoverCard, period: PriceMoverPeriod): number | null {
  switch (period) {
    case '24h': return card.priceChange24hr;
    case '7d':  return card.priceChange7d;
    case '30d': return card.priceChange30d;
    case '90d': return card.priceChange90d;
    default:    return null;
  }
}

export function isPriceMoverPeriod(value: string): value is PriceMoverPeriod {
  return PERIOD_KEYS.includes(value as PriceMoverPeriod);
}

/** 旧 JSON（printing なし）の移行期フォールバック：printing がなければ Normal とみなす */
export function normalizePriceMoverCard(raw: Record<string, unknown>): PriceMoverCard {
  const c = raw as unknown as PriceMoverCard;
  return {
    ...c,
    printing: c.printing === 'Foil' ? 'Foil' : 'Normal',
    condition: typeof c.condition === 'string' ? c.condition : 'Near Mint',
    releaseYear: typeof (c as { releaseYear?: unknown }).releaseYear === 'number'
      ? (c as { releaseYear: number }).releaseYear
      : null,
  };
}

export function normalizePriceMoverData(raw: Record<string, unknown[]>): PriceMoverData {
  const out = {} as PriceMoverData;
  for (const p of PERIOD_KEYS) {
    const arr = raw[p];
    out[p] = Array.isArray(arr) ? arr.map((c) => normalizePriceMoverCard(c as Record<string, unknown>)) : [];
  }
  return out;
}
