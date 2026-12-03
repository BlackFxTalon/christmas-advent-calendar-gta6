// Generates one-time access codes/deep links for "12 дней до полуночи".
// Only SHA-256 hashes are written to public.bot_access_passes; raw tokens are
// printed to stdout or saved to a local --out CSV file (never commit CSVs).
//
// Usage:
//   pnpm run codes:generate -- --count 50 --tier standard --bot my_bot --out codes.csv
//   pnpm run codes:generate -- --count 5 --dry-run --bot my_bot
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDeepLink, generateAccessToken, hashAccessToken } from "../access.mjs";

const ALLOWED_TIERS = new Set(["standard", "archive"]);
const MAX_BATCH_SIZE = 10_000;

export function parseArgs(argv) {
  const options = {
    count: 10,
    tier: "standard",
    bot: process.env.TELEGRAM_BOT_USERNAME || "",
    out: "",
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--count") {
      options.count = Number(argv[++i]);
    } else if (arg === "--tier") {
      options.tier = String(argv[++i] ?? "").trim();
    } else if (arg === "--bot") {
      options.bot = String(argv[++i] ?? "").trim();
    } else if (arg === "--out") {
      options.out = String(argv[++i] ?? "").trim();
    } else if (arg === "--") {
      continue;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(options.count) || options.count < 1 || options.count > MAX_BATCH_SIZE) {
    throw new Error(`--count must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
  }
  if (!ALLOWED_TIERS.has(options.tier)) {
    throw new Error(`--tier must be one of: ${[...ALLOWED_TIERS].join(", ")}.`);
  }
  return options;
}

export function buildCodeBatch({ count, tier, bot }) {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const code = generateAccessToken();
    items.push({
      code,
      hash: hashAccessToken(code),
      tier,
      link: bot ? buildDeepLink(bot, code) : "",
    });
  }
  return items;
}

export function formatCsv(items) {
  const lines = ["code,link,tier"];
  for (const item of items) {
    lines.push(`${item.code},${item.link},${item.tier}`);
  }
  return `${lines.join("\n")}\n`;
}

async function persistBatch(items, connectionString) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5_000,
  });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.bot_access_passes (token_hash, tier, status)
         SELECT hash, tier, 'issued'
         FROM UNNEST($1::text[], $2::text[]) AS t(hash, tier)`,
        [items.map((item) => item.hash), items.map((item) => item.tier)],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log([
      "Generate one-time access tokens for public.bot_access_passes.",
      "",
      "Options:",
      "  --count N           Number of codes to generate (1–10000, default: 10)",
      "  --tier NAME         standard | archive (default: standard)",
      "  --bot USERNAME      Bot username without @ for t.me deep links (or TELEGRAM_BOT_USERNAME)",
      "  --out FILE.csv      Save CSV to a local file instead of printing to stdout",
      "  --dry-run           Generate preview CSV without writing to PostgreSQL",
      "",
      "Database:",
      "  Uses DATABASE_URL_ADMIN or DATABASE_URL (requires INSERT on public.bot_access_passes;",
      "  do not use the restricted bot_app role).",
    ].join("\n"));
    return;
  }

  const batch = buildCodeBatch(options);
  if (!options.dryRun) {
    const connectionString = process.env.DATABASE_URL_ADMIN || process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("Set DATABASE_URL_ADMIN (or DATABASE_URL with INSERT rights), or pass --dry-run.");
    }
    await persistBatch(batch, connectionString);
  }

  const csv = formatCsv(batch);
  if (options.out) {
    const targetPath = resolve(options.out);
    await writeFile(targetPath, csv, { encoding: "utf8", mode: 0o600 });
    console.error(
      `${options.dryRun ? "[dry-run] " : ""}Generated ${batch.length} ${options.tier} access code(s) -> ${targetPath}`,
    );
  } else {
    process.stdout.write(csv);
    console.error(`${options.dryRun ? "[dry-run] " : ""}Generated ${batch.length} ${options.tier} access code(s).`);
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(`Access code generation failed: ${error?.message ?? "unknown error"}`);
    process.exitCode = 1;
  });
}
