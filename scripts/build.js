#!/usr/bin/env node
/**
 * Bitcoin Đà Nẵng static-site build script.
 *
 * Responsibilities:
 *   1. Wipe /dist and copy /src and /public into it (preserving structure).
 *   2. Read /content/posts/*.md, parse frontmatter, write
 *      /dist/data/posts.json (consumed by /scripts/blog.js at runtime).
 *   3. For every `published: true` post, render /dist/pages/blog/<slug>.html
 *      from /src/pages/blog-post.html by replacing {{title}}, {{date}},
 *      {{author}}, {{excerpt}}, {{body}} placeholders. Body markdown is
 *      converted to HTML with a minimal renderer (paragraphs, headings,
 *      bold, italic, links, lists) - enough for editorial blog content.
 *   4. Copy /admin (produced by `tinacms build`) into /dist/admin if present.
 *
 * Zero runtime dependencies - uses only the Node standard library so the
 * GitHub Actions deploy job stays fast and reproducible.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");
const PUBLIC_DIR = path.join(ROOT, "public");
const CONTENT_POSTS = path.join(ROOT, "content", "posts");
const ADMIN_BUILD = path.join(ROOT, "admin");
const DIST = path.join(ROOT, "dist");

// ---------------------------------------------------------------------------
// fs helpers

function rimraf(target) {
  if (!fs.existsSync(target)) return;
  fs.rmSync(target, { recursive: true, force: true });
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function writeFile(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
}

// ---------------------------------------------------------------------------
// frontmatter parser (YAML-subset: scalar, list, ISO datetime - no nesting)

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: raw };
  const yaml = match[1];
  const body = match[2];
  const data = {};
  const lines = yaml.split(/\r?\n/);
  let currentListKey = null;
  let blockKey = null;        // key currently accumulating a |/|- block scalar
  let blockMode = null;       // "|" preserves newlines, ">" folds them
  let blockChomp = null;      // "-" strips trailing newline, default keeps
  let blockBuf = [];

  const flushBlock = () => {
    if (blockKey == null) return;
    let value;
    if (blockMode === ">") {
      value = blockBuf.join(" ").replace(/\s+/g, " ").trim();
    } else {
      value = blockBuf.join("\n");
      if (blockChomp !== "-") value = value.replace(/\n+$/, "") + "\n";
      else value = value.replace(/\n+$/, "");
    }
    data[blockKey] = value;
    blockKey = null; blockMode = null; blockChomp = null; blockBuf = [];
  };

  for (const line of lines) {
    if (blockKey != null) {
      const indented = line.match(/^(\s+)(.*)$/);
      if (indented && (line.trim() !== "" || blockBuf.length)) {
        blockBuf.push(indented[2]);
        continue;
      }
      if (line.trim() === "") { blockBuf.push(""); continue; }
      flushBlock();
    }
    if (!line.trim()) {
      currentListKey = null;
      continue;
    }
    const listItem = line.match(/^\s+-\s+(.+)$/);
    if (listItem && currentListKey) {
      data[currentListKey].push(stripQuotes(listItem[1].trim()));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const value = kv[2].trim();
    // YAML block scalar?  |  |-  >  >-
    const block = value.match(/^([|>])([+-]?)\s*$/);
    if (block) {
      blockKey = key;
      blockMode = block[1];
      blockChomp = block[2] || null;
      blockBuf = [];
      currentListKey = null;
      continue;
    }
    if (value === "") {
      data[key] = [];
      currentListKey = key;
      continue;
    }
    currentListKey = null;
    if (value === "true") data[key] = true;
    else if (value === "false") data[key] = false;
    else data[key] = stripQuotes(value);
  }
  flushBlock();
  return { data, body };
}


// ---------------------------------------------------------------------------
// House style: no em-dashes anywhere. (User preference, 2026-05-11.)
function lintNoEmDash() {
  const FORBIDDEN = "\u2014"; // —
  const targets = [SRC, path.join(ROOT, "content")];
  const offenders = [];
  // Skip vendor / generated trees - we only police our own copy.
  const SKIP_DIRS = new Set(["admin", "node_modules", "__generated__", ".tina"]);
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      // Only police text-y content we author; skip .min.js, .map, etc.
      if (!/\.(html?|css|md|json)$/i.test(entry.name)) {
        // For JS we only police src/scripts and scripts (our authored JS),
        // not anything that landed via a build tool.
        if (!/\.(js|mjs|cjs)$/i.test(entry.name)) continue;
        const rel = path.relative(SRC, path.join(dir, entry.name));
        const inAuthoredJs = rel.startsWith("scripts" + path.sep);
        const inBuildScripts = path.join(dir, entry.name).startsWith(path.join(ROOT, "scripts") + path.sep);
        if (!inAuthoredJs && !inBuildScripts) continue;
      }
      const p = path.join(dir, entry.name);
      const txt = fs.readFileSync(p, "utf8");
      if (txt.includes(FORBIDDEN)) offenders.push(p);
    }
  };
  walk(targets[0]); walk(targets[1]);
  if (offenders.length) {
    console.error("[build] em-dash (\u2014) found in:");
    offenders.forEach(p => console.error("  " + p));
    console.error("[build] Replace with a hyphen, colon, or rephrase. House style is to avoid em-dashes.");
    process.exit(1);
  }
}

function stripQuotes(s) {
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

// ---------------------------------------------------------------------------
// tiny markdown -> html (paragraphs, headings, bold, italic, inline code, links, lists)

function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderInline(s) {
  let out = escapeHtml(s);
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    '<a href="$2" rel="noopener">$1</a>',
  );
  return out;
}

function renderMarkdown(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let paragraph = [];
  let list = null; // { type: 'ul'|'ol', items: [] }

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${renderInline(paragraph.join(" ").trim())}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      const tag = list.type;
      out.push(
        `<${tag}>${list.items
          .map((i) => `<li>${renderInline(i)}</li>`)
          .join("")}</${tag}>`,
      );
      list = null;
    }
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }
    const ul = line.match(/^[-*]\s+(.*)$/);
    if (ul) {
      flushParagraph();
      if (!list || list.type !== "ul") {
        flushList();
        list = { type: "ul", items: [] };
      }
      list.items.push(ul[1]);
      continue;
    }
    const ol = line.match(/^\d+\.\s+(.*)$/);
    if (ol) {
      flushParagraph();
      if (!list || list.type !== "ol") {
        flushList();
        list = { type: "ol", items: [] };
      }
      list.items.push(ol[1]);
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  flushParagraph();
  flushList();
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// posts pipeline

function slugify(name) {
  return name
    .replace(/\.md$/i, "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function loadPosts() {
  if (!fs.existsSync(CONTENT_POSTS)) return [];
  const posts = [];
  for (const file of fs.readdirSync(CONTENT_POSTS)) {
    if (!file.endsWith(".md")) continue;
    const raw = fs.readFileSync(path.join(CONTENT_POSTS, file), "utf8");
    const { data, body } = parseFrontmatter(raw);
    posts.push({
      slug: slugify(file),
      title: data.title || file,
      date: data.date || "",
      author: data.author || "",
      tags: Array.isArray(data.tags) ? data.tags : [],
      excerpt: data.excerpt || "",
      published: data.published === true,
      bodyMarkdown: body,
    });
  }
  posts.sort((a, b) => new Date(b.date) - new Date(a.date));
  return posts;
}

function writePostsJson(posts) {
  const serialisable = posts.map(
    ({ bodyMarkdown: _omit, ...rest }) => rest,
  );
  writeFile(
    path.join(DIST, "data", "posts.json"),
    JSON.stringify(serialisable, null, 2),
  );
}

function formatPostDate(iso) {
  const months = ["tháng 1", "tháng 2", "tháng 3", "tháng 4", "tháng 5", "tháng 6", "tháng 7", "tháng 8", "tháng 9", "tháng 10", "tháng 11", "tháng 12"];
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}, ${d.getUTCFullYear()}`;
}
function renderPostPages(posts) {
  const tplPath = path.join(SRC, "pages", "blog-post.html");
  if (!fs.existsSync(tplPath)) return;
  const tpl = fs.readFileSync(tplPath, "utf8");
  for (const post of posts) {
    if (!post.published) continue;
    const bodyHtml = renderMarkdown(post.bodyMarkdown);
    const html = tpl
      .replace(/\{\{title\}\}/g, escapeHtml(post.title))
      .replace(/\{\{date\}\}/g, escapeHtml(formatPostDate(post.date)))
      .replace(/\{\{author\}\}/g, escapeHtml(post.author))
      .replace(/\{\{excerpt\}\}/g, escapeHtml(post.excerpt))
      .replace(/\{\{body\}\}/g, bodyHtml);
    writeFile(path.join(DIST, "pages", "blog", `${post.slug}.html`), html);
  }
}

// ---------------------------------------------------------------------------
// English (/en) page variants
//
// The visible body is localised at runtime by /scripts/i18n.js (it reads the
// /en/ path prefix). But link-preview scrapers (Telegram, etc.) do NOT run JS,
// so they only ever see the static Vietnamese <title>/og:* tags. To get an
// English preview we emit a copy of each page under /pages/en/ with the head
// metadata swapped to English, served at /en/<slug> via _redirects.

const EN_META = {
  "index": { title: "Bitcoin Da Nang - Your Bitcoin community in Da Nang", description: "Your Bitcoin community in Da Nang. Monthly meetups, newcomer-friendly. No crypto, no shitcoins - just Bitcoin.", ogTitle: "Bitcoin Da Nang", ogDescription: "Your Bitcoin community in Da Nang." },
  "events": { title: "Meetups - Bitcoin Da Nang", description: "Archive of Bitcoin Da Nang community meetups - past and upcoming gatherings.", ogTitle: "Meetups - Bitcoin Da Nang", ogDescription: "Archive of Bitcoin Da Nang community meetups." },
  "movie-night-october-2026": { title: "Movie Night Bitcoin Da Nang - 18 October 2026 at BitCoffee", description: "A Bitcoin Da Nang community movie night at BitCoffee, Son Tra. Sunday 18 October 2026 from 5:00 PM. The first of our rainy-season film nights and workshops. All Bitcoiners welcome.", ogTitle: "Movie Night Bitcoin Da Nang - BitCoffee · 18/10/2026", ogDescription: "Moving indoors for the rainy season. A movie night hosted by BitCoffee in Son Tra - Sunday 18/10 from 5pm, all Bitcoiners welcome." },
  "movie-night-november-2026": { title: "Movie Night Bitcoin Da Nang - 15 November 2026 at My Casa", description: "Bitcoin Da Nang's second community movie night at My Casa, An Hai. Sunday 15 November 2026 from 5:00 PM. Screening 'Cypherpunks Write Code', a 45-minute documentary on the roots of Bitcoin, with Mediterranean food and cocktails upstairs. All Bitcoiners welcome.", ogTitle: "Movie Night Bitcoin Da Nang - My Casa · 15/11/2026", ogDescription: "The rain is here, so we are back indoors. Our second movie night at My Casa in An Hai - Sunday 15/11 from 5pm, screening 'Cypherpunks Write Code' with Mediterranean food upstairs. All Bitcoiners welcome." },
  "christmas-dinner-2026": { title: "Christmas Dinner Bitcoin Da Nang - 6 December 2026 at Westwood", description: "Bitcoin Da Nang's December Christmas dinner at Westwood Wood Fired Kitchen, where it all began. Sunday 6 December 2026, 5 to 10 PM. A custom six-course set menu plus a pop-up Christmas market next door. RSVP by 27 November with a 100,000 VND deposit.", ogTitle: "Ho Ho HODL - Christmas Dinner · Westwood · 6/12/2026", ogDescription: "Our December Christmas dinner at Westwood with a custom six-course set menu, plus a pop-up Christmas market. Sunday 6/12, 5 to 10 PM. RSVP by 27 Nov with a 100k deposit." },
  "meetup-january-2027": { title: "Bitcoin Da Nang January Meetup - Level 3 Grand Opening at BitCoffee · 10 January 2027", description: "Bitcoin Da Nang's January meetup: the grand opening of BitCoffee's new Level 3 co-working space, overlooking the new Suoi Da Park due July 2027. Sunday 10 January 2027, 5 to 9 PM. 300K set menu with a drink, papaya salad, Pad Kra Pao or Panang Curry, and cake. Please register on Telegram.", ogTitle: "Level 3 Grand Opening at ₿itCoffee · Bitcoin Da Nang · 10/1/2027", ogDescription: "Our January meetup: the grand opening of BitCoffee's new third-floor co-working space overlooking the future Suoi Da Park. Sunday 10/1, 5 to 9 PM. 300K set menu. Register with @BitCoffee21 or @BitcoinDaNang on Telegram." },
  "meetup-october-2026": { title: "Bitcoin Da Nang Meetup - 4 October 2026 at Draft Beer Danang Downtown", description: "Bitcoin Da Nang's monthly meetup at Draft Beer Danang Downtown, by the Han River. Sunday 4 October 2026 from 4:00 PM. All Bitcoiners welcome, stay for dinner.", ogTitle: "Bitcoin Da Nang Meetup - Draft Beer Danang Downtown · 4/10/2026", ogDescription: "Back to the Han River in central Da Nang. A riverside meetup at Draft Beer on Bach Dang - from 4pm, all Bitcoiners welcome." },
  "meetup-november-2026": { title: "Bitcoin Da Nang Meetup - 1 November 2026 at Malibu Beach Club", description: "Bitcoin Da Nang's monthly meetup at Malibu Beach Club, right on the beach on Vo Nguyen Giap. Sunday 1 November 2026 from 4:00 PM. All Bitcoiners welcome.", ogTitle: "Bitcoin Da Nang Meetup - Malibu Beach Club · 1/11/2026", ogDescription: "October has been mild and the weather is holding, so we are making the most of the beach. A beachside meetup at Malibu Beach Club on Vo Nguyen Giap - from 4pm, all Bitcoiners welcome." },
  "meetup-september-2026": { title: "Bitcoin Da Nang Family Beach Picnic - 6 September 2026 at Simple Beach Tien Sa", description: "A Bitcoin Da Nang family beach picnic at Simple Beach Tien Sa, Son Tra. Sunday 6 September 2026 from 4:00 PM. Bring the family, swimwear and drinks.", ogTitle: "Bitcoin Da Nang Family Beach Picnic - Simple Beach Tien Sa · 6/9/2026", ogDescription: "An end-of-summer family beach picnic at a quiet beach in Son Tra. Bring the family for a relaxed afternoon talking Bitcoin." },
  "meetup-august-2026": { title: "Bitcoin Da Nang Meetup - 1 August 2026 at The West Bar", description: "A Bitcoin Da Nang rooftop meetup at The West Bar (Fivitel Da Nang Hotel). Drinks, dinner and a free Ledger hardware wallet workshop.", ogTitle: "Bitcoin Da Nang Meetup - The West Bar · 1/8/2026", ogDescription: "A rooftop meetup at The West Bar, Fivitel Da Nang - drinks, dinner and a free Ledger hardware wallet workshop." },
  "meetup-june-2026": { title: "Bitcoin Da Nang Meetup - 27 June 2026 at BitCoffee", description: "A family-friendly Bitcoin Da Nang meetup at BitCoffee, at the foot of Son Tra mountain.", ogTitle: "Bitcoin Da Nang Meetup - BitCoffee · 27/6/2026", ogDescription: "A family-friendly gathering at BitCoffee, at the foot of Son Tra mountain - a Thai cafe run by a community member." },
};

function escAttr(s) { return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;"); }

// ---------------------------------------------------------------------------
// hreflang alternates
//
// Every page exists in two language variants: Vietnamese at the default URL
// and English at /en/<slug> (see genEnglishPages below). Both variants must
// emit the SAME reciprocal alternate set: vi -> default URL, en -> /en URL,
// x-default -> default (Vietnamese) URL. The VI URL is derived from the
// page's canonical tag, so this works for any page that has one.

const ORIGIN = "https://bitcoindanang.com";

function injectHreflang(html) {
  if (html.includes('hreflang="x-default"')) return html; // already injected
  const m = html.match(/<link rel="canonical" href="https:\/\/bitcoindanang\.com(\/[^"]*)" \/>/);
  if (!m) return html; // no canonical -> no alternates
  const pagePath = m[1];
  if (pagePath === "/en" || pagePath.startsWith("/en/")) return html;
  const viUrl = ORIGIN + pagePath;
  const enUrl = ORIGIN + "/en" + (pagePath === "/" ? "/" : pagePath);
  const tags =
    `  <link rel="alternate" hreflang="vi" href="${viUrl}" />\n` +
    `  <link rel="alternate" hreflang="en" href="${enUrl}" />\n` +
    `  <link rel="alternate" hreflang="x-default" href="${viUrl}" />`;
  return html.replace(m[0], `${m[0]}\n${tags}`);
}

// Walk dist/pages/*.html (top level - blog + en variants are handled
// elsewhere) and inject hreflang alternates into each Vietnamese page.
function addHreflangToDistPages() {
  const pagesDir = path.join(DIST, "pages");
  if (!fs.existsSync(pagesDir)) return;
  let n = 0;
  for (const entry of fs.readdirSync(pagesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
    const p = path.join(pagesDir, entry.name);
    const html = fs.readFileSync(p, "utf8");
    const out = injectHreflang(html);
    if (out !== html) {
      fs.writeFileSync(p, out, "utf8");
      n++;
    }
  }
  console.log(`[build] injected hreflang alternates into ${n} page(s)`);
}

function genEnglishPages() {
  const pagesDir = path.join(SRC, "pages");
  if (!fs.existsSync(pagesDir)) return;
  const skip = new Set(["blog-post.html", "admin.html"]);
  let n = 0;
  for (const file of fs.readdirSync(pagesDir)) {
    if (!file.endsWith(".html") || skip.has(file)) continue;
    const slug = file.replace(/\.html$/, "");
    let html = fs.readFileSync(path.join(pagesDir, file), "utf8");
    html = html.replace('<html lang="vi">', '<html lang="en">');
    const m = EN_META[slug];
    if (m) {
      if (m.title) html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(m.title)}</title>`);
      if (m.description) html = html.replace(/(<meta name="description" content=")[^"]*(")/, `$1${escAttr(m.description)}$2`);
      if (m.ogTitle) html = html.replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${escAttr(m.ogTitle)}$2`);
      if (m.ogDescription) html = html.replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${escAttr(m.ogDescription)}$2`);
    }
    // Reciprocal hreflang alternates (same set as the VI copy), derived from
    // the still-Vietnamese canonical - must run BEFORE the canonical rewrite.
    html = injectHreflang(html);
    // Point canonical + og:url at the /en/ URL.
    html = html.replace(/(<meta property="og:url" content="https:\/\/bitcoindanang\.com)([^"]*)(")/, (x, a, b, c) => `${a}/en${b || "/"}${c}`);
    html = html.replace(/(<link rel="canonical" href="https:\/\/bitcoindanang\.com)([^"]*)(")/, (x, a, b, c) => `${a}/en${b || "/"}${c}`);
    writeFile(path.join(DIST, "pages", "en", file), html);
    n++;
  }
  console.log(`[build] generated ${n} English (/en) page variant(s)`);
}

// ---------------------------------------------------------------------------
// main

function main() {
  console.log("[build] cleaning dist/");
  lintNoEmDash();
  rimraf(DIST);

  console.log("[build] copying src/ -> dist/");
  copyDir(SRC, DIST);

  console.log("[build] copying public/ -> dist/");
  copyDir(PUBLIC_DIR, DIST);

  if (fs.existsSync(ADMIN_BUILD)) {
    console.log("[build] copying admin/ (tinacms build output) -> dist/admin");
    copyDir(ADMIN_BUILD, path.join(DIST, "admin"));
  } else {
    console.log("[build] no admin/ build found (run `tinacms build` first) - skipping");
  }

  addHreflangToDistPages();

  // Index page: surface the processed /dist/pages/index.html at /
  const indexDist = path.join(DIST, "pages", "index.html");
  if (fs.existsSync(indexDist)) {
    fs.copyFileSync(indexDist, path.join(DIST, "index.html"));
  }

  genEnglishPages();

  const posts = loadPosts();
  console.log(
    `[build] found ${posts.length} post(s), ${posts.filter((p) => p.published).length} published`,
  );
  writePostsJson(posts);
  renderPostPages(posts);

  console.log("[build] done - output in /dist");
}

main();
