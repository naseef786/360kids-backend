import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, "../../docs/live-site-extract.json");

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#8211;|&ndash;/g, "–")
    .replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#038;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json() as Promise<T>;
}

const [wpPages, wcProducts, wcCategories] = await Promise.all([
  fetchJson<Array<{ id: number; slug: string; link: string; title: { rendered: string }; content: { rendered: string } }>>(
    "https://360kidsactivity.com/wp-json/wp/v2/pages?per_page=50",
  ),
  fetchJson<Array<{
    id: number;
    name: string;
    slug: string;
    permalink: string;
    short_description: string;
    description: string;
    prices: { price: string; regular_price: string; price_range: { min_amount: string; max_amount: string } | null; currency_code: string };
    categories: Array<{ id: number; name: string; slug: string }>;
    images: Array<{ src: string; alt: string }>;
  }>>("https://360kidsactivity.com/wp-json/wc/store/v1/products?per_page=100"),
  fetchJson<Array<{ id: number; name: string; slug: string; count: number }>>(
    "https://360kidsactivity.com/wp-json/wc/store/v1/products/categories?per_page=100",
  ),
]);

const extract = {
  extractedAt: new Date().toISOString(),
  source: "https://360kidsactivity.com",
  note: "Read-only extract for draft review. Live-site variable/zero prices and schedules are NOT verified bookable sessions.",
  pages: wpPages.map((p) => ({
    id: p.id,
    slug: p.slug,
    link: p.link,
    title: stripHtml(p.title.rendered),
    text: stripHtml(p.content.rendered),
  })),
  categories: wcCategories.map((c) => ({
    id: c.id,
    name: stripHtml(c.name),
    slug: c.slug,
    count: c.count,
  })),
  courses: wcProducts.map((c) => ({
    id: c.id,
    slug: c.slug,
    permalink: c.permalink,
    title: stripHtml(c.name),
    shortDescription: stripHtml(c.short_description),
    description: stripHtml(c.description),
    priceFils: Number(c.prices.price || 0),
    priceRangeFils: c.prices.price_range
      ? { min: Number(c.prices.price_range.min_amount), max: Number(c.prices.price_range.max_amount) }
      : null,
    currency: c.prices.currency_code,
    categories: c.categories.map((cat) => stripHtml(cat.name)),
    images: c.images.map((img) => ({ src: img.src, alt: img.alt })),
  })),
};

await writeFile(outPath, JSON.stringify(extract, null, 2) + "\n", "utf8");
console.log(`Extracted ${extract.pages.length} pages, ${extract.categories.length} categories, ${extract.courses.length} courses -> ${outPath}`);
