import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, '..', 'assets');
const USERNAME = process.env.GITHUB_USER || 'prima7p';
const TOKEN = process.env.GITHUB_TOKEN || '';

const MONTHS_ID = ['JAN', 'FEB', 'MAR', 'APR', 'MEI', 'JUN', 'JUL', 'AGU', 'SEP', 'OKT', 'NOV', 'DES'];

function formatDateID(date = new Date()) {
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = MONTHS_ID[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  return `${day} ${month} ${year}`;
}

function formatNumber(n) {
  return new Intl.NumberFormat('id-ID').format(Math.max(0, Math.round(n)));
}

function computeStreak(days) {
  if (!days.length) return 0;
  // Sort ascending by YYYY-MM-DD
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  let idx = sorted.length - 1;
  // If today has 0 contributions so far, check from yesterday
  if (sorted[idx].count === 0 && idx > 0) {
    idx -= 1;
  }
  let streak = 0;
  while (idx >= 0 && sorted[idx].count > 0) {
    streak += 1;
    idx -= 1;
  }
  return streak;
}

async function fetchViaGraphQL() {
  const query = `
    query($login: String!) {
      user(login: $login) {
        followers { totalCount }
        repositories(first: 100, ownerAffiliations: OWNER, privacy: PUBLIC) {
          totalCount
          nodes { stargazerCount }
        }
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }
  `;

  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'prima7p-profile-stats',
    },
    body: JSON.stringify({ query, variables: { login: USERNAME } }),
  });

  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL error: ${JSON.stringify(json.errors)}`);
  }

  const user = json.data.user;
  const calendar = user.contributionsCollection.contributionCalendar;
  const days = calendar.weeks.flatMap((w) =>
    w.contributionDays.map((d) => ({ date: d.date, count: d.contributionCount }))
  );
  const stars = user.repositories.nodes.reduce((sum, r) => sum + (r.stargazerCount || 0), 0);

  return {
    totalContributions: calendar.totalContributions,
    days,
    streak: computeStreak(days),
    repos: user.repositories.totalCount,
    stars,
    followers: user.followers.totalCount,
  };
}

async function fetchViaPublicFallback() {
  const headers = { 'User-Agent': 'prima7p-profile-stats' };
  const [userRes, reposRes, contribRes] = await Promise.all([
    fetch(`https://api.github.com/users/${USERNAME}`, { headers }),
    fetch(`https://api.github.com/users/${USERNAME}/repos?per_page=100`, { headers }),
    fetch(`https://github.com/users/${USERNAME}/contributions`, { headers }),
  ]);

  if (!userRes.ok) throw new Error(`User API HTTP ${userRes.status}`);
  if (!reposRes.ok) throw new Error(`Repos API HTTP ${reposRes.status}`);
  if (!contribRes.ok) throw new Error(`Contrib HTML HTTP ${contribRes.status}`);

  const user = await userRes.json();
  const repos = await reposRes.json();
  const html = await contribRes.text();

  // Map td id -> date & level
  const idToDay = new Map();
  const tdRegex = /<td[^>]*id="([^"]+)"[^>]*data-date="(\d{4}-\d{2}-\d{2})"[^>]*data-level="(\d)"[^>]*>/g;
  for (const m of html.matchAll(tdRegex)) {
    idToDay.set(m[1], { date: m[2], level: Number(m[3]), count: 0 });
  }
  // Also match attribute order variations if any
  if (idToDay.size === 0) {
    const altRegex = /data-date="(\d{4}-\d{2}-\d{2})"[^>]*id="([^"]+)"[^>]*data-level="(\d)"/g;
    for (const m of html.matchAll(altRegex)) {
      idToDay.set(m[2], { date: m[1], level: Number(m[3]), count: 0 });
    }
  }

  // Parse <tool-tip for="contribution-day-component-...">N contributions on ...
  const tipRegex = /<tool-tip[^>]*for="([^"]+)"[^>]*>([^<]+)<\/tool-tip>/g;
  for (const m of html.matchAll(tipRegex)) {
    const entry = idToDay.get(m[1]);
    if (!entry) continue;
    const numMatch = m[2].trim().match(/^(\d[\d,]*)\s+contribution/i);
    entry.count = numMatch ? Number(numMatch[1].replace(/,/g, '')) : 0;
  }

  const days = [...idToDay.values()]
    .map(({ date, count, level }) => ({ date, count: count || (level > 0 ? level : 0) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const totalMatch = html.match(/([\d,]+)\s+contributions?\s+in the last year/i);
  const sumDays = days.reduce((s, d) => s + d.count, 0);
  const totalContributions = totalMatch
    ? Number(totalMatch[1].replace(/,/g, ''))
    : sumDays;

  const stars = Array.isArray(repos)
    ? repos.reduce((sum, r) => sum + (r.stargazers_count || 0), 0)
    : 0;

  return {
    totalContributions,
    days,
    streak: computeStreak(days),
    repos: user.public_repos ?? repos.length ?? 0,
    stars,
    followers: user.followers ?? 0,
  };
}

function renderContribSVG({ totalContributions, days }, updatedStr) {
  const W = 900;
  const H = 258;
  const padL = 34;
  const padR = 34;
  const padT = 76;
  const padB = 42;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

  const safeDays = days.length ? days : [{ date: '2026-01-01', count: 0 }];
  const maxVal = Math.max(4, ...safeDays.map((d) => d.count));

  const pts = safeDays.map((d, i) => {
    const x = padL + (safeDays.length > 1 ? (i / (safeDays.length - 1)) * plotW : 0);
    const y = baseY - (d.count / maxVal) * (plotH - 8);
    return { x, y, ...d };
  });

  const linePath = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${baseY.toFixed(1)} L${pts[0].x.toFixed(1)},${baseY.toFixed(1)} Z`;

  // Find peak day for subtle highlight dot
  let peak = pts[0];
  for (const p of pts) {
    if (p.count > peak.count) peak = p;
  }

  // Month labels positioned at first occurrence of each month
  const seenMonths = new Set();
  const monthLabels = [];
  for (const p of pts) {
    const ym = p.date.slice(0, 7);
    if (!seenMonths.has(ym)) {
      seenMonths.add(ym);
      const mIdx = Number(p.date.slice(5, 7)) - 1;
      if (p.x >= padL + 8 && p.x <= W - padR - 20) {
        // Avoid crowded overlapping labels at edges
        const last = monthLabels[monthLabels.length - 1];
        if (!last || p.x - last.x > 46) {
          monthLabels.push({ x: p.x, label: MONTHS_ID[mIdx] || '' });
        }
      }
    }
  }

  const gridYs = [0.25, 0.5, 0.75, 1].map((frac) => (baseY - frac * (plotH - 8)).toFixed(1));

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" fill="none">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#050505"/>
      <stop offset="100%" stop-color="#0c0c0c"/>
    </linearGradient>
    <linearGradient id="areaGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#e5e5e5" stop-opacity="0.28"/>
      <stop offset="65%" stop-color="#737373" stop-opacity="0.09"/>
      <stop offset="100%" stop-color="#050505" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="bottomRule" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#404040"/>
      <stop offset="50%" stop-color="#d4d4d4"/>
      <stop offset="100%" stop-color="#404040"/>
    </linearGradient>
  </defs>

  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="3" fill="url(#bgGrad)" stroke="#242424" stroke-width="1"/>
  <rect x="0" y="${H - 2.5}" width="${W}" height="2.5" fill="url(#bottomRule)"/>

  <!-- Header labels -->
  <text x="${padL}" y="32" fill="#a3a3a3" fill-opacity="0.88" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="10" letter-spacing="3.4">AKTIVITAS KONTRIBUSI</text>
  <text x="${W - padR}" y="32" text-anchor="end" fill="#f5f5f5" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="10.5" letter-spacing="2.2">${formatNumber(totalContributions)} DALAM SETAHUN TERAKHIR</text>
  <text x="${W - padR}" y="49" text-anchor="end" fill="#737373" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="9" letter-spacing="2">DIPERBARUI ${updatedStr}</text>

  <!-- Gridlines -->
  ${gridYs
    .map(
      (y) =>
        `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#1f1f1f" stroke-width="1" stroke-dasharray="3 5"/>`
    )
    .join('\n  ')}
  <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="#2e2e2e" stroke-width="1"/>

  <!-- Area & Line -->
  <path d="${areaPath}" fill="url(#areaGrad)"/>
  <path d="${linePath}" stroke="#e5e5e5" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round"/>

  ${
    peak.count > 0
      ? `<circle cx="${peak.x.toFixed(1)}" cy="${peak.y.toFixed(1)}" r="6" fill="#ffffff" fill-opacity="0.16"/>
  <circle cx="${peak.x.toFixed(1)}" cy="${peak.y.toFixed(1)}" r="2.6" fill="#fafafa"/>`
      : ''
  }

  <!-- Month labels -->
  ${monthLabels
    .map(
      (m) =>
        `<text x="${m.x.toFixed(1)}" y="${H - 18}" fill="#7a7a7a" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="9" letter-spacing="1.8">${m.label}</text>`
    )
    .join('\n  ')}
</svg>
`;
}

function renderStatsSVG({ totalContributions, streak, repos, stars, followers }, updatedStr) {
  const W = 900;
  const H = 158;
  const cols = [
    { label: 'KONTRIBUSI', value: formatNumber(totalContributions) },
    { label: 'STREAK HARI', value: formatNumber(streak) },
    { label: 'REPOSITORI', value: formatNumber(repos) },
    { label: 'BINTANG', value: formatNumber(stars) },
    { label: 'PENGIKUT', value: formatNumber(followers) },
  ];
  const colW = W / cols.length;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" fill="none">
  <defs>
    <linearGradient id="statsBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#050505"/>
      <stop offset="100%" stop-color="#0c0c0c"/>
    </linearGradient>
    <linearGradient id="statsRule" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#404040"/>
      <stop offset="50%" stop-color="#d4d4d4"/>
      <stop offset="100%" stop-color="#404040"/>
    </linearGradient>
  </defs>

  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="3" fill="url(#statsBg)" stroke="#242424" stroke-width="1"/>
  <rect x="0" y="${H - 2.5}" width="${W}" height="2.5" fill="url(#statsRule)"/>

  ${cols
    .map((c, idx) => {
      const cx = colW * idx + colW / 2;
      const divider =
        idx > 0
          ? `<line x1="${(colW * idx).toFixed(1)}" y1="24" x2="${(colW * idx).toFixed(1)}" y2="${H - 34}" stroke="#1f1f1f" stroke-width="1"/>`
          : '';
      return `${divider}
  <text x="${cx.toFixed(1)}" y="46" text-anchor="middle" fill="#a3a3a3" fill-opacity="0.82" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="9.5" letter-spacing="3">${c.label}</text>
  <text x="${cx.toFixed(1)}" y="96" text-anchor="middle" fill="#f5f5f5" font-family="Georgia, 'Times New Roman', serif" font-size="34" font-weight="400" letter-spacing="0.5">${c.value}</text>`;
    })
    .join('\n  ')}

  <text x="28" y="${H - 15}" fill="#666666" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="8.5" letter-spacing="2">DIPERBARUI ${updatedStr}</text>
</svg>
`;
}

async function main() {
  const stats = TOKEN ? await fetchViaGraphQL() : await fetchViaPublicFallback();
  const updatedStr = formatDateID(new Date());

  writeFileSync(join(ASSETS_DIR, 'contrib.svg'), renderContribSVG(stats, updatedStr), 'utf8');
  writeFileSync(join(ASSETS_DIR, 'stats.svg'), renderStatsSVG(stats, updatedStr), 'utf8');

  console.log('Generated assets/contrib.svg and assets/stats.svg:', {
    user: USERNAME,
    mode: TOKEN ? 'graphql' : 'public-fallback',
    totalContributions: stats.totalContributions,
    streak: stats.streak,
    repos: stats.repos,
    stars: stats.stars,
    followers: stats.followers,
    daysCount: stats.days.length,
    updated: updatedStr,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
