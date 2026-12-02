// Prints the error history from D1. Usage: npm run errors [-- days]   (default 7)
import { execFileSync } from 'node:child_process';

const days = Math.max(1, Number(process.argv[2]) || 7);
const since = Date.now() - days * 86_400_000;

function q(sql: string): any[] {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'howlongisthissong', '--remote', '--json', '--command', `"${sql}"`],
    { cwd: 'worker', encoding: 'utf8', shell: true, env: (() => { const e = { ...process.env }; delete e.CLOUDFLARE_API_TOKEN; return e; })() });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results ?? [];
}

try {
  console.log(`\nErrors in the last ${days} day(s)\n`);
  console.table(q(`SELECT kind, route, COALESCE(path,'') AS path, SUM(count) AS errors FROM error_log WHERE ts >= ${since} GROUP BY 1,2,3 ORDER BY errors DESC`));
  console.log('\nBy hour (UTC):');
  console.table(q(`SELECT strftime('%Y-%m-%d %H:00', ts/1000, 'unixepoch') AS hour, SUM(count) AS errors FROM error_log WHERE ts >= ${since} GROUP BY 1 ORDER BY 1 DESC LIMIT 48`));
  console.log('\nMost recent 25:');
  console.table(q(`SELECT datetime(ts/1000,'unixepoch') AS utc, kind, route, path, ms, substr(query,1,80) AS query FROM error_log WHERE ts >= ${since} ORDER BY ts DESC LIMIT 25`));
} catch (e) {
  console.error('Could not read the error log (is the error_log table created yet?)\n', String((e as Error).message).slice(0, 300));
  process.exit(1);
}
