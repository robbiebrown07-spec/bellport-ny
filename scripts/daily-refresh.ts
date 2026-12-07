import fs from 'node:fs';
import path from 'node:path';
import type { FloodZone, Listing, VillageParcel, VillageParcelsBundle } from '../src/types.ts';
import { syncBellportFromRealtyApi } from '../server/realtyapi.ts';
import { mergeSyncedListings, readRealtyApiKey } from '../server/store.ts';

const ROOT = process.cwd();
const SEED_PATH = path.join(ROOT, 'public/data/seed-listings.json');
const PARCELS_PATH = path.join(ROOT, 'public/data/bellport-parcels.json');
const STATUS_PATH = path.join(ROOT, 'public/data/sync-status.json');

function canonAddr(raw: string): string {
  return (raw || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/,\s*(bellport|east patchogue|brookhaven|patchogue|ny|us).*$/i, '')
    .replace(/\bbellport\s+village(?:\s+south|\s+north)?.*$/i, '')
    .replace(/\./g, ' ')
    .replace(/\bfirst\b/g, '1st')
    .replace(/\bsecond\b/g, '2nd')
    .replace(/\bthird\b/g, '3rd')
    .replace(/\botis\s+(?:lane|ln)\b/g, 'otis ave')
    .replace(/\broad\b/g, 'rd')
    .replace(/\blane\b/g, 'ln')
    .replace(/\bstreet\b/g, 'st')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/\bdrive\b/g, 'dr')
    .replace(/\bcourt\b/g, 'ct')
    .replace(/\bplace\b/g, 'pl')
    .replace(/\bpoint\b/g, 'pt')
    .replace(/\bsouth\b/g, 's')
    .replace(/\bnorth\b/g, 'n')
    .replace(/\bgeneral\b/g, 'gen')
    .replace(/\bmcclean\b/g, 'mclean')
    .replace(/\bpeat\s+hole\b/g, 'peathole')
    .replace(/\bthorn\s+hedge\b/g, 'thornhedge')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractFeatureKeywords(prose: string, floodZone: FloodZone): string[] {
  const tags = new Set<string>();
  if (/gunite\s+pool|heated\s+(?:in-ground\s+)?pool|saltwater\s+pool/i.test(prose)) {
    tags.add('heated gunite pool');
  } else if (/\bpool\b/i.test(prose)) {
    tags.add('pool');
  }
  if (/screened\s+porch/i.test(prose)) tags.add('screened porch');
  else if (/covered\s+porch|wrap[-\s]?around\s+porch/i.test(prose)) tags.add('porch');
  if (/fireplace/i.test(prose)) tags.add('fireplace');
  if (/waterfront|bayfront|bulkhead/i.test(prose)) tags.add('waterfront');
  else if (/views\s+of\s+the\s+(?:great\s+south\s+)?bay|water\s+views|bay\s+views/i.test(prose)) {
    tags.add('bay views');
  }
  if (/outdoor\s+shower/i.test(prose)) tags.add('outdoor shower');
  if (/guest\s+(?:cottage|house|suite)|carriage\s+house/i.test(prose)) tags.add('guest cottage');
  if (/renovated|rebuilt|redesigned/i.test(prose)) tags.add('renovated');
  if (floodZone === 'AE' || floodZone === 'VE') tags.add(`Flood Zone ${floodZone}`);
  return Array.from(tags);
}

interface OldPurchaseCandidate {
  listings: Listing[];
  checkedUrls: number;
}

async function harvestOldPurchaseExclusives(
  parcelByAddr: Map<string, VillageParcel>
): Promise<OldPurchaseCandidate> {
  const candidateUrls = new Set<string>();

  try {
    const homeRes = await fetch('https://oldpurchase.com/', {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BellportWatchDailySync/2.0)' },
    });
    if (homeRes.ok) {
      const homeHtml = await homeRes.text();
      for (const m of homeHtml.matchAll(
        /(?:https?:\/\/(?:www\.)?oldpurchase\.com)?\/properties\/([a-zA-Z0-9-]+)/g
      )) {
        const slug = m[1];
        if (!/^(?:sale|portfolio|seasonal-rentals)$/i.test(slug) && !/^seasonal-/i.test(slug)) {
          candidateUrls.add(`https://oldpurchase.com/properties/${slug}`);
        }
      }
    }
  } catch {
    // Non-fatal if homepage unreachable
  }

  try {
    const smRes = await fetch('https://oldpurchase.com/sitemap-properties-dpages--0.xml', {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BellportWatchDailySync/2.0)' },
    });
    if (smRes.ok) {
      const xml = await smRes.text();
      const entries = Array.from(
        xml.matchAll(
          /<url>\s*<loc>(https:\/\/oldpurchase\.com\/properties\/[^<]+)<\/loc>(?:\s*<lastmod>([^<]+)<\/lastmod>)?[\s\S]*?<\/url>/g
        )
      )
        .map((m) => ({ url: m[1], lastmod: m[2] ?? '' }))
        .filter((e) => !/\/seasonal-/i.test(e.url));
      entries.sort((a, b) => b.lastmod.localeCompare(a.lastmod));
      for (const e of entries.slice(0, 18)) {
        candidateUrls.add(e.url);
      }
    }
  } catch {
    // Non-fatal if sitemap unreachable
  }

  const out: Listing[] = [];
  const urls = Array.from(candidateUrls).slice(0, 26);

  for (const u of urls) {
    try {
      const res = await fetch(u, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BellportWatchDailySync/2.0)' },
      });
      if (!res.ok) continue;
      const html = await res.text();

      // Check visible status tokens right after "SEE ALL PHOTOS"
      const visibleTokens = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, '\n')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const seeIdx = visibleTokens.findIndex((t) => /^see all photos$/i.test(t));
      const headerWindow =
        seeIdx >= 0 ? visibleTokens.slice(seeIdx, seeIdx + 12).join(' | ') : visibleTokens.slice(0, 45).join(' | ');

      // Skip sold, in-contract/pending, and seasonal lease listings
      if (/\b(?:sold|contract\s+signed|in\s+contract|pending|for\s+lease|leased|for\s+rent|rented)\b/i.test(headerWindow)) {
        continue;
      }

      // Parse schema.org RealEstateListing JSON-LD
      let ldGraph: Array<Record<string, unknown>> = [];
      for (const m of html.matchAll(
        /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi
      )) {
        try {
          const parsed = JSON.parse(m[1]) as { '@graph'?: Array<Record<string, unknown>> };
          if (Array.isArray(parsed['@graph'])) {
            ldGraph = parsed['@graph'];
            break;
          }
        } catch {
          // Ignore malformed script
        }
      }

      const reListing = ldGraph.find((x) => x['@type'] === 'RealEstateListing');
      if (!reListing) continue;

      const offers = Array.isArray(reListing.offers)
        ? (reListing.offers as Array<Record<string, unknown>>)
        : [];
      const offer = offers[0] ?? {};
      const availability = String(offer.availability ?? '');
      const businessFn = String(offer.businessFunction ?? '');
      if (availability && !availability.includes('InStock')) continue;
      if (businessFn && businessFn.includes('LeaseOut')) continue;

      const itemOffered = (offer.itemOffered ?? {}) as Record<string, unknown>;
      const addrObj = (itemOffered.address ?? {}) as Record<string, unknown>;
      const streetAddr = String(addrObj.streetAddress ?? '').trim();
      if (!streetAddr) continue;

      const matchParcel = parcelByAddr.get(canonAddr(streetAddr));
      if (!matchParcel) continue;

      const rawPrice = Number(offer.price ?? 0);
      const price = Number.isFinite(rawPrice) && rawPrice >= 200_000 ? rawPrice : (matchParcel.val ?? 0);
      if (price < 200_000) continue;

      // Collect non-property media UUIDs (org logo + seller agent headshots) to exclude from gallery
      const excludedMediaIds = new Set<string>();
      const orgNode = ldGraph.find((x) => x['@type'] === 'RealEstateAgent');
      const logoUrl = String((orgNode?.logo as Record<string, unknown> | undefined)?.url ?? '');
      const logoId = logoUrl.match(/\/media\/([a-z0-9-]+)/i)?.[1];
      if (logoId) excludedMediaIds.add(logoId.toLowerCase());
      const sellers = Array.isArray(offer.seller) ? (offer.seller as Array<Record<string, unknown>>) : [];
      for (const s of sellers) {
        const sid = String(s.image ?? '').match(/\/media\/([a-z0-9-]+)/i)?.[1];
        if (sid) excludedMediaIds.add(sid.toLowerCase());
      }

      const decodedHtml = html.replace(/&#x3D;/g, '=').replace(/&amp;/g, '&');
      const photoSet = new Set<string>();
      const primaryImg = String(reListing.image ?? '').trim();
      if (primaryImg.startsWith('http')) {
        photoSet.add(primaryImg);
      }
      for (const pm of decodedHtml.matchAll(
        /https:\/\/media-production\.lp-cdn\.com\/media\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi
      )) {
        const uuid = pm[1].toLowerCase();
        if (excludedMediaIds.has(uuid)) continue;
        photoSet.add(
          `https://media-production.lp-cdn.com/cdn-cgi/image/format=auto,quality=85,fit=scale-down,width=1280/https://media-production.lp-cdn.com/media/${uuid}`
        );
        if (photoSet.size >= 24) break;
      }
      const photos = Array.from(photoSet);

      const description = String(reListing.description ?? itemOffered.description ?? '')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const titleName = String(reListing.name ?? '').trim();

      const bedsNum = Number(itemOffered.numberOfBedrooms ?? 0) || (matchParcel.beds ?? 3);
      const visibleBathsMatch = headerWindow.match(/(\d+(?:\.\d+)?)\s*(?:Baths?|BA)\b/i);
      const bathsNum =
        Number(itemOffered.numberOfBathroomsTotal ?? 0) ||
        (visibleBathsMatch ? Number(visibleBathsMatch[1]) : 0) ||
        (matchParcel.baths ?? 2.5);
      const floorSizeObj = (itemOffered.floorSize ?? {}) as Record<string, unknown>;
      const sqftNum = Number(floorSizeObj.value ?? 0) || (matchParcel.sqft ?? 2400);
      const visibleAcresMatch = headerWindow.match(/(\d+(?:\.\d+)?)\s*Acres?\b/i);
      const lotAcres = visibleAcresMatch ? Number(visibleAcresMatch[1]) : matchParcel.acres;

      const floodZone: FloodZone =
        matchParcel.flood === 'VE' ? 'VE' : matchParcel.flood === 'AE' ? 'AE' : 'X';
      const features = extractFeatureKeywords(description, floodZone);
      if (/private\s+exclusive/i.test(headerWindow)) {
        features.unshift('private exclusive');
      }

      out.push({
        id: `opp-${canonAddr(matchParcel.addr).replace(/\s+/g, '-')}`,
        address: matchParcel.addr,
        area: matchParcel.area,
        inVillage: true,
        latitude: matchParcel.lat,
        longitude: matchParcel.lon,
        marketStatus: 'active',
        userStatus: 'unreviewed',
        isFavorite: false,
        price,
        beds: bedsNum,
        baths: bathsNum,
        sqft: sqftNum,
        lotAcres,
        yearBuilt: matchParcel.yr ?? 1935,
        annualTaxes: matchParcel.taxes ?? Math.round(price * 0.009),
        floodZone,
        daysOnMarket: 1,
        listedDate: new Date().toISOString().slice(0, 10),
        style: matchParcel.style ?? 'Bellport Village Residence',
        archetype: features.includes('waterfront')
          ? 'bayfront'
          : features.some((f) => f.includes('pool'))
            ? 'shingle-pool'
            : 'colonial',
        headline: titleName || description.split(/(?<=[.!?])\s+/)[0]?.slice(0, 135) || '',
        description,
        features,
        brokerage: 'Old Purchase Properties',
        sourceUrl: u,
        photoUrl: photos[0],
        photos,
        personalNotes: '',
        isSample: false,
      });
    } catch {
      // Ignore individual brokerage page parse errors
    }
  }

  return { listings: out, checkedUrls: urls.length };
}

async function main(): Promise<void> {
  const existingListings = JSON.parse(fs.readFileSync(SEED_PATH, 'utf-8')) as Listing[];
  const parcelsBundle = JSON.parse(fs.readFileSync(PARCELS_PATH, 'utf-8')) as VillageParcelsBundle;

  const parcelByAddr = new Map<string, VillageParcel>();
  for (const p of parcelsBundle.parcels) {
    if (!p.res) continue;
    parcelByAddr.set(canonAddr(p.addr), p);
  }

  const incoming: Listing[] = [];
  const sourcesChecked: string[] = [];
  let liveMlsActiveAddrs: Set<string> | null = null;

  const apiKey = readRealtyApiKey();
  if (apiKey) {
    try {
      // Uses ~2 credits/day (~60/month out of 250 free monthly tier)
      const mlsRun = await syncBellportFromRealtyApi(apiKey, 2);
      const villageOnly = mlsRun.listings.filter((l) => parcelByAddr.has(canonAddr(l.address)));
      liveMlsActiveAddrs = new Set(
        villageOnly
          .filter((l) => l.marketStatus === 'active')
          .map((l) => canonAddr(l.address))
      );
      incoming.push(...villageOnly);
      sourcesChecked.push(`OneKey MLS (${villageOnly.length} Village records)`);
    } catch (err) {
      console.warn('RealtyAPI sync skipped or failed:', err instanceof Error ? err.message : err);
    }
  }

  const oppRun = await harvestOldPurchaseExclusives(parcelByAddr);
  const liveOppAddrs = new Set(oppRun.listings.map((l) => canonAddr(l.address)));
  if (oppRun.listings.length > 0) {
    // Only add Old Purchase exclusives that aren't already represented as active in OneKey MLS
    for (const opp of oppRun.listings) {
      if (!liveMlsActiveAddrs?.has(canonAddr(opp.address))) {
        incoming.push(opp);
      }
    }
    sourcesChecked.push(`Old Purchase Properties (${oppRun.listings.length} Village exclusives)`);
  } else if (oppRun.checkedUrls > 0) {
    sourcesChecked.push('Old Purchase Properties');
  }

  const { merged: rawMerged, addedCount, updatedCount } = mergeSyncedListings(
    existingListings,
    incoming
  );

  // Transition any previously active listing that disappeared from both OneKey MLS For_Sale
  // and Old Purchase active exclusives to `off-market` so sold/withdrawn homes never stay stale
  const merged = rawMerged.map((l) => {
    if (l.marketStatus !== 'active') return l;
    const key = canonAddr(l.address);
    if (l.id.startsWith('opp-')) {
      if (oppRun.checkedUrls > 0 && !liveOppAddrs.has(key) && !liveMlsActiveAddrs?.has(key)) {
        return { ...l, marketStatus: 'off-market' as const };
      }
      return l;
    }
    if (liveMlsActiveAddrs && !liveMlsActiveAddrs.has(key) && !liveOppAddrs.has(key)) {
      return { ...l, marketStatus: 'off-market' as const };
    }
    return l;
  });

  fs.writeFileSync(SEED_PATH, JSON.stringify(merged, null, 2) + '\n', 'utf-8');

  // Synchronize parcel active listing links cleanly in both directions
  const activeByAddr = new Map<string, Listing>();
  for (const l of merged) {
    if (l.marketStatus === 'active') {
      activeByAddr.set(canonAddr(l.address), l);
    }
  }
  let activeParcelCount = 0;
  for (const p of parcelsBundle.parcels) {
    if (!p.res) continue;
    const activeMatch = activeByAddr.get(canonAddr(p.addr));
    if (activeMatch) {
      p.listingId = activeMatch.id;
      p.cat = 'for_sale';
      activeParcelCount += 1;
    } else if (p.cat === 'for_sale') {
      delete p.listingId;
      p.cat = p.soldDate ? 'sold_3yr' : 'never_sold';
    }
  }
  parcelsBundle.counts.for_sale = activeParcelCount;
  fs.writeFileSync(PARCELS_PATH, JSON.stringify(parcelsBundle) + '\n', 'utf-8');

  const nowIso = new Date().toISOString();
  const summary =
    incoming.length > 0
      ? `Checked ${sourcesChecked.join(' + ')} · ${activeParcelCount} active Village homes (${addedCount} new, ${updatedCount} refreshed).`
      : `Checked ${sourcesChecked.join(' + ')} · ${activeParcelCount} active Village homes.`;

  fs.writeFileSync(
    STATUS_PATH,
    JSON.stringify(
      {
        lastSyncAt: nowIso,
        lastSyncSummary: summary,
        schedule: 'Daily at 7:00 AM ET',
      },
      null,
      2
    ) + '\n',
    'utf-8'
  );

  console.log(`[daily-refresh] ${summary}`);
}

main().catch((err) => {
  console.error('[daily-refresh] Fatal error:', err);
  process.exit(1);
});
